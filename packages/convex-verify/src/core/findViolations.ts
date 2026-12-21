import type {
	DataModelFromSchemaDefinition,
	GenericDatabaseReader,
	GenericSchema,
	PaginationOptions,
	PaginationResult,
	SchemaDefinition,
	TableNamesInDataModel,
} from 'convex/server';
import { convexToJson, type GenericId, type Value } from 'convex/values';

import { getTableIndexes, readFieldPath } from '../utils/helpers';
import {
	normalizeIndexConfigEntry,
	type UniqueRowConfigOptions,
	type UserIndexName,
} from './types';

/** A row that has the same index values as an older row. */
export type UniqueViolation<TN extends string = string> = {
	/** The newer row: a duplicate of `existingId`. */
	id: GenericId<TN>;
	/** The oldest row with these values: the first one in index order. */
	existingId: GenericId<TN>;
	/** The index's fields and the values the rows share. A missing field is left out. */
	values: Record<string, Value>;
};

/**
 * Convex's own pagination options, so `paginationOpts` can be passed as it is.
 * `numItems` is how many rows to check, not how many violations to return.
 */
export type FindViolationsOptions = PaginationOptions & {
	/**
	 * Compare missing (`undefined`) and `null` values like any other value.
	 * Defaults to the index's `uniqueRow` entry in the config, or `false`, so
	 * the audit matches the rule.
	 */
	queryExistingWithNullish?: boolean;
};

/**
 * Convex's own pagination result, with the violations as its `page`. A page can
 * be empty before `isDone`: its rows were checked and none was a duplicate.
 */
export type FindViolationsResult<TN extends string = string> = PaginationResult<
	UniqueViolation<TN>
>;

export type FindViolationsFn<S extends SchemaDefinition<GenericSchema, boolean>> = <
	TN extends TableNamesInDataModel<DataModelFromSchemaDefinition<S>>,
>(
	ctx: { db: GenericDatabaseReader<DataModelFromSchemaDefinition<S>> },
	tableName: TN,
	index: UserIndexName<DataModelFromSchemaDefinition<S>, TN>,
	options: FindViolationsOptions,
) => Promise<FindViolationsResult<TN>>;

/**
 * Index values as a string that is equal for equal Convex values. Missing and
 * `null` stay different, as they are in the index.
 */
const groupKeyOf = (values: unknown[]) =>
	JSON.stringify(
		values.map((value) =>
			value === undefined ? { $undefined: true } : convexToJson(value as Value),
		),
	);

export const buildFindViolations = <S extends SchemaDefinition<GenericSchema, boolean>>(
	schema: S,
	uniqueRowConfig: Record<string, readonly unknown[] | undefined> | undefined,
): FindViolationsFn<S> =>
	(async (
		ctx: { db: GenericDatabaseReader<any> },
		tableName: string,
		index: string,
		{ queryExistingWithNullish, ...paginationOpts }: FindViolationsOptions,
	): Promise<FindViolationsResult> => {
		const fields = getTableIndexes(schema, tableName as any).find(
			(i) => i.indexDescriptor === index,
		)?.fields;

		if (!fields) {
			throw new Error(`findViolations: table [${tableName}] has no index [${index}] in the schema.`);
		}

		const configured = (uniqueRowConfig?.[tableName] ?? [])
			.map((entry) => normalizeIndexConfigEntry<UniqueRowConfigOptions>(entry as any))
			.find((entry) => entry.index === index);
		const compareNullish =
			queryExistingWithNullish ?? configured?.queryExistingWithNullish ?? false;

		const result = await ctx.db.query(tableName).withIndex(index).paginate(paginationOpts);

		// Rows with equal values sit next to each other in the index, so each row
		// only needs comparing with the group before it.
		let groupKey: string | undefined;
		let oldestId: string | undefined;
		const violations: UniqueViolation[] = [];

		for (const doc of result.page) {
			const values = fields.map((field) => readFieldPath(doc, field));

			// Missing and null values never conflict by default, like the rule.
			// Skipping them doesn't split a group: equal values stay adjacent.
			if (!compareNullish && values.some((value) => value === undefined || value === null)) {
				continue;
			}

			const key = groupKeyOf(values);
			if (key !== groupKey) {
				// A later page can start in the middle of a group, so its first group's
				// oldest row is looked up. That keeps the cursor Convex's own, so
				// reactive clients can split and re-run a page on its own.
				const oldest =
					groupKey === undefined && paginationOpts.cursor !== null
						? await ctx.db
								.query(tableName)
								.withIndex(index, (q: any) =>
									fields.reduce((range, field, i) => range.eq(field, values[i]), q),
								)
								.first()
						: doc;
				groupKey = key;
				oldestId = (oldest ?? doc)._id as string;
			}

			if (doc._id !== oldestId) {
				violations.push({
					id: doc._id as GenericId<string>,
					existingId: oldestId as GenericId<string>,
					values: Object.fromEntries(
						fields.flatMap((field, i) => (values[i] === undefined ? [] : [[field, values[i]]])),
					) as Record<string, Value>,
				});
			}
		}

		// splitCursor and pageStatus go through too: "SplitRequired" means the
		// page may be incomplete, and the caller has to know.
		return { ...result, page: violations };
	}) as FindViolationsFn<S>;
