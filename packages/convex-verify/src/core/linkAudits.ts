/**
 * Audits and repair for `links`: `verify.findStale`,
 * `verify.findBrokenLinks` and `verify.repairCopies`. Links keep data right for
 * writes that go through the verified db. These find and fix what other writes
 * (the dashboard, imports, `skipAllRules`, rows from before the link) left.
 */
import type {
	GenericDatabaseReader,
	GenericDatabaseWriter,
	GenericSchema,
	PaginationOptions,
	PaginationResult,
	SchemaDefinition,
} from 'convex/server';
import type { GenericId, Value } from 'convex/values';

import { sameConvexValue } from './builtins';
import type { LinksRuntime } from './links';
import type { DocumentOfTable, LinkedTables } from './linkTypes';
import type { DataModelForSchema } from './types';
import { markedCopyWrite } from './verifiedDb';

/** A copy column that doesn't match its source. */
export type StaleCopy<TN extends string = string> = {
	/** The row that holds the copy. */
	id: GenericId<TN>;
	column: string;
	linkColumn: string;
	/** What the column should hold. Missing when it should be empty. */
	expected?: Value;
	/** What it holds now. Missing when it's empty. */
	actual?: Value;
};

/** A row whose link column points at a row that doesn't exist. */
export type BrokenLink<TN extends string = string> = {
	id: GenericId<TN>;
	linkColumn: string;
	/** The table the link points at, and the id that isn't there. */
	from: string;
	missingId: string;
};

type AuditFn<S extends SchemaDefinition<GenericSchema, boolean>, VC, Item extends 'stale' | 'broken'> = <
	TN extends LinkedTables<VC> & keyof DataModelForSchema<S> & string,
>(
	ctx: { db: GenericDatabaseReader<DataModelForSchema<S>> },
	tableName: TN,
	paginationOpts: PaginationOptions,
) => Promise<PaginationResult<Item extends 'stale' ? StaleCopy<TN> : BrokenLink<TN>>>;

export type FindStaleFn<S extends SchemaDefinition<GenericSchema, boolean>, VC> = AuditFn<
	S,
	VC,
	'stale'
>;
export type FindBrokenLinksFn<S extends SchemaDefinition<GenericSchema, boolean>, VC> = AuditFn<
	S,
	VC,
	'broken'
>;
export type RepairCopiesFn<S extends SchemaDefinition<GenericSchema, boolean>, VC> = <
	TN extends LinkedTables<VC> & keyof DataModelForSchema<S> & string,
>(
	ctx: { db: GenericDatabaseWriter<DataModelForSchema<S>> },
	tableName: TN,
	doc: DocumentOfTable<DataModelForSchema<S>, TN>,
) => Promise<void>;

type AnyCtx = { db: any };
type Doc = Record<string, any>;

export const buildLinkAudits = (links: LinksRuntime) => {
	type Link = ReturnType<LinksRuntime['linksTo']>[number];

	const linksTo = (tableName: string) => {
		const found = links.linksTo(tableName);
		if (found.length === 0) {
			throw new Error(`convex-verify: no link has "${tableName}" as its "to" table, so there is nothing to check.`);
		}
		return found;
	};

	/** Reads each source once per page: many rows usually share one. */
	const sourceReader = (ctx: AnyCtx) => {
		const sources = new Map<string, Promise<Doc | null>>();
		return (link: Link, id: string) => {
			let source = sources.get(id);
			if (!source) {
				source = ctx.db.get(link.from, id) as Promise<Doc | null>;
				sources.set(id, source);
			}
			return source;
		};
	};

	const isEmpty = (id: unknown) => id === undefined || id === null;

	/**
	 * The copies on `doc` that are wrong. On an empty link a copy must be empty,
	 * or the value the link's onDelete `set` writes. A broken link has no source
	 * to compare with: findBrokenLinks reports it.
	 */
	const wrongCopies = async (
		readSource: ReturnType<typeof sourceReader>,
		link: Link,
		doc: Doc,
	): Promise<{ column: string; expected: unknown; actual: unknown }[]> => {
		if (link.copy.length === 0) return [];
		const target = doc[link.linkColumn];
		if (isEmpty(target)) {
			const labels = typeof link.onDelete === 'object' ? link.onDelete.set : {};
			return link.copy
				.filter(
					([, column]) =>
						doc[column] !== undefined &&
						!(column in labels && sameConvexValue(doc[column], labels[column])),
				)
				.map(([, column]) => ({ column, expected: undefined, actual: doc[column] }));
		}
		const source = await readSource(link, target);
		if (!source) return [];
		return link.copy
			.filter(([from, column]) => !sameConvexValue(doc[column], source[from]))
			.map(([from, column]) => ({ column, expected: source[from], actual: doc[column] }));
	};

	return {
		findStale: async (ctx: AnyCtx, tableName: string, paginationOpts: PaginationOptions) => {
			const tableLinks = linksTo(tableName);
			const result = await ctx.db.query(tableName).paginate(paginationOpts);
			const readSource = sourceReader(ctx);
			const page: StaleCopy[] = [];
			for (const doc of result.page as Doc[]) {
				for (const link of tableLinks) {
					for (const { column, expected, actual } of await wrongCopies(readSource, link, doc)) {
						page.push({
							id: doc._id,
							column,
							linkColumn: link.linkColumn,
							...(expected === undefined ? {} : { expected: expected as Value }),
							...(actual === undefined ? {} : { actual: actual as Value }),
						});
					}
				}
			}
			// splitCursor and pageStatus go through too, as in findViolations.
			return { ...result, page };
		},

		findBrokenLinks: async (ctx: AnyCtx, tableName: string, paginationOpts: PaginationOptions) => {
			const tableLinks = linksTo(tableName);
			const result = await ctx.db.query(tableName).paginate(paginationOpts);
			const readSource = sourceReader(ctx);
			const page: BrokenLink[] = [];
			for (const doc of result.page as Doc[]) {
				for (const link of tableLinks) {
					const target = doc[link.linkColumn];
					if (!isEmpty(target) && !(await readSource(link, target))) {
						page.push({ id: doc._id, linkColumn: link.linkColumn, from: link.from, missingId: target });
					}
				}
			}
			return { ...result, page };
		},

		// Returns nothing on purpose: the migrations component patches the row
		// with whatever `migrateOne` returns.
		repairCopies: async (ctx: AnyCtx, tableName: string, doc: Doc): Promise<void> => {
			const readSource = sourceReader(ctx);
			const values: Doc = {};
			for (const link of linksTo(tableName)) {
				for (const { column, expected } of await wrongCopies(readSource, link, doc)) {
					values[column] = expected;
				}
			}
			if (Object.keys(values).length > 0) {
				await ctx.db.patch(tableName, doc._id, markedCopyWrite(values));
			}
		},
	};
};
