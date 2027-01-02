/**
 * The audit for `links`: `verify.findBrokenLinks`. Links refuse bad writes
 * that go through the verified db. This finds what other writes (the
 * dashboard, imports, `skipAllRules`, rows from before the link) left.
 */
import type {
	GenericDatabaseReader,
	GenericSchema,
	PaginationOptions,
	PaginationResult,
	SchemaDefinition,
} from 'convex/server';
import type { GenericId } from 'convex/values';

import { targetExists, type LinksRuntime } from './links';
import type { LinkedTables } from './linkTypes';
import type { DataModelForSchema } from './types';

/** A row whose link column points at a row that doesn't exist. */
export type BrokenLink<TN extends string = string> = {
	id: GenericId<TN>;
	linkColumn: string;
	/** The table the link points at, and the id that isn't there. */
	from: string;
	missingId: string;
};

/** Lists rows whose link column points at a row that doesn't exist. */
export type FindBrokenLinksFn<S extends SchemaDefinition<GenericSchema, boolean>, VC> = <
	TN extends LinkedTables<VC> & keyof DataModelForSchema<S> & string,
>(
	ctx: { db: GenericDatabaseReader<DataModelForSchema<S>> },
	tableName: TN,
	paginationOpts: PaginationOptions,
) => Promise<PaginationResult<BrokenLink<TN>>>;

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

	/** Reads each source once per page: many rows usually share one. Keyed by table too, since an id may be in the wrong one. */
	const sourceReader = (ctx: AnyCtx) => {
		const sources = new Map<string, Promise<boolean>>();
		return (link: Link, id: unknown) => {
			const key = `${link.from}:${String(id)}`;
			let exists = sources.get(key);
			if (!exists) {
				exists = targetExists(ctx.db, link.from, id);
				sources.set(key, exists);
			}
			return exists;
		};
	};

	const isEmpty = (id: unknown) => id === undefined || id === null;

	return {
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
	};
};
