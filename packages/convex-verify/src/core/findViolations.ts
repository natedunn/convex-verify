import {
	DataModelFromSchemaDefinition,
	GenericDatabaseReader,
	GenericSchema,
	SchemaDefinition,
	TableNamesInDataModel,
} from 'convex/server';
import { convexToJson, GenericId, Value } from 'convex/values';

import { getTableIndexes, readFieldPath } from '../utils/helpers';
import { normalizeIndexConfigEntry, UniqueRowConfigOptions, UserIndexName } from './types';

/** A row that has the same index values as an older row. */
export type UniqueViolation<TN extends string = string> = {
	/** The newer row: a duplicate of `existingId`. */
	id: GenericId<TN>;
	/** The oldest row with these values: the first one in index order. */
	existingId: GenericId<TN>;
	/** The index's fields and the values the rows share. A missing field is left out. */
	values: Record<string, Value>;
};

export type FindViolationsOptions = {
	/** `null` for the first page, then the `continueCursor` of the previous call. */
	cursor: string | null;
	/** How many rows of the index to read in this call. */
	numItems: number;
	/**
	 * Compare missing (`undefined`) and `null` values like any other value.
	 * Defaults to the index's `uniqueRow` entry in the config, or `false`, so
	 * the audit matches the rule.
	 */
	queryExistingWithNullish?: boolean;
};

export type FindViolationsResult<TN extends string = string> = {
	violations: UniqueViolation<TN>[];
	/** `true` once the whole index has been read. */
	isDone: boolean;
	/** Pass this as `cursor` to read the next page. */
	continueCursor: string;
};

export type FindViolationsFn<S extends SchemaDefinition<GenericSchema, boolean>> = <
	TN extends TableNamesInDataModel<DataModelFromSchemaDefinition<S>>,
>(
	ctx: { db: GenericDatabaseReader<DataModelFromSchemaDefinition<S>> },
	tableName: TN,
	index: UserIndexName<DataModelFromSchemaDefinition<S>, TN>,
	options: FindViolationsOptions,
) => Promise<FindViolationsResult<TN>>;

/**
 * What the cursor carries between pages: Convex's own cursor, plus the values
 * and id of the group the last page ended in, so a group of duplicates split
 * across two pages is still compared with its oldest row.
 */
type CursorState = { convexCursor: string | null; groupKey?: string; groupFirstId?: string };

const encodeCursor = (state: CursorState) => JSON.stringify(state);

const decodeCursor = (cursor: string | null): CursorState => {
	if (cursor === null) {
		return { convexCursor: null };
	}
	try {
		const state = JSON.parse(cursor);
		if (state && typeof state === 'object' && 'convexCursor' in state) {
			return state as CursorState;
		}
	} catch {}
	throw new Error(
		'findViolations: this cursor did not come from findViolations. Pass null for the first page, then the continueCursor it returned.',
	);
};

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
		options: FindViolationsOptions,
	) => {
		const fields = (getTableIndexes(schema, tableName as any) as { indexDescriptor: string; fields: string[] }[])
			.find((i) => i.indexDescriptor === index)?.fields;

		if (!fields) {
			throw new Error(`findViolations: table [${tableName}] has no index [${index}] in the schema.`);
		}

		const configured = (uniqueRowConfig?.[tableName] ?? [])
			.map((entry) => normalizeIndexConfigEntry<UniqueRowConfigOptions>(entry as any))
			.find((entry) => entry.index === index);
		const compareNullish =
			options.queryExistingWithNullish ?? configured?.queryExistingWithNullish ?? false;

		const state = decodeCursor(options.cursor);
		const result = await ctx.db
			.query(tableName)
			.withIndex(index)
			.paginate({ cursor: state.convexCursor, numItems: options.numItems });

		// Rows with equal values sit next to each other in the index, so each row
		// only needs comparing with the group before it.
		let { groupKey, groupFirstId } = state;
		const violations: UniqueViolation[] = [];

		for (const doc of result.page) {
			const values = fields.map((field) => readFieldPath(doc, field));

			// Missing and null values never conflict by default, like the rule.
			// Skipping them doesn't split a group: equal values stay adjacent.
			if (!compareNullish && values.some((value) => value === undefined || value === null)) {
				continue;
			}

			const key = groupKeyOf(values);
			if (key === groupKey && groupFirstId !== undefined) {
				violations.push({
					id: doc._id as GenericId<string>,
					existingId: groupFirstId as GenericId<string>,
					values: Object.fromEntries(
						fields.flatMap((field, i) => (values[i] === undefined ? [] : [[field, values[i]]])),
					) as Record<string, Value>,
				});
			} else {
				groupKey = key;
				groupFirstId = doc._id as string;
			}
		}

		return {
			violations,
			isDone: result.isDone,
			continueCursor: encodeCursor({
				convexCursor: result.continueCursor,
				groupKey,
				groupFirstId,
			}),
		};
	}) as FindViolationsFn<S>;
