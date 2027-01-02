/**
 * `links`: references between tables, checked on every write.
 *
 * A link only checks; it never writes other rows. A write whose link column
 * points at a row that doesn't exist is refused (`LINK_TARGET_MISSING`), and
 * deleting a row that rows still point at is refused (`LINK_DELETE_BLOCKED`).
 * Cleaning up the rows that point at a row is the mutation's job, before the
 * delete; the link checks it was done.
 */
import type { GenericSchema, SchemaDefinition } from 'convex/server';

import { getTableIndexes } from '../utils/helpers';

type Row = Record<string, any> & { _id: string };
type Data = Record<string, unknown>;

/** The parts of a db the link checks read with. */
type LinkReader = {
	get(table: string, id: string): Promise<Row | null>;
	query(table: string): any;
	normalizeId(table: string, id: string): unknown;
};

/** Whether `target` is an id of `table` for a row that exists. An id from another table, or not an id, is missing. */
export const targetExists = async (db: LinkReader, table: string, target: unknown) =>
	typeof target === 'string' && db.normalizeId(table, target) !== null && !!(await db.get(table, target));

type LinkConfig = {
	from: string;
	to: string;
	linkColumn: string;
};

type Link = LinkConfig & {
	/** An index on `to` that starts with `linkColumn`. */
	index: string;
};

export type LinkErrorCode = 'LINK_TARGET_MISSING' | 'LINK_DELETE_BLOCKED';

/** The `data` of the `ConvexError` a link throws. `column` or `link` is there when it applies. */
export type LinkErrorData = {
	code: LinkErrorCode;
	message: string;
	tableName: string;
	column?: string;
	link?: { from: string; to: string; linkColumn: string };
};

/** Enough to say "more than 100" without reading thousands of rows only to count them. */
const BLOCK_COUNT_LIMIT = 100;

const nameOf = ({ from, to, linkColumn }: Link) => ({ from, to, linkColumn });

const isEmpty = (id: unknown): id is undefined | null => id === undefined || id === null;

// ─── Config checks ───────────────────────────────────────────────────────────

const configError = (message: string): never => {
	throw new Error(`convex-verify: LINK_CONFIG_ERROR: ${message}`);
};

const compileLinks = (
	schema: SchemaDefinition<GenericSchema, boolean>,
	configs: readonly LinkConfig[],
): Link[] => {
	const links = configs.map((config): Link => {
		const { from, to, linkColumn } = config;
		if ('onDelete' in config) {
			configError(
				`the link on ${to}.${linkColumn} has an onDelete, which was removed in 3.0: every link refuses a delete while rows point at the row. Remove it, and delete or relink the rows in your mutation first.`,
			);
		}
		for (const key of Object.keys(config)) {
			if (!['from', 'to', 'linkColumn'].includes(key)) {
				configError(`"${key}" isn't an option of a link (on ${to}.${linkColumn}).`);
			}
		}
		for (const table of [from, to]) {
			if (!Object.keys(schema.tables).includes(table)) {
				configError(`"${table}" isn't a table in the schema.`);
			}
		}
		const index = getTableIndexes(schema, to as any).find((i) => i.fields[0] === linkColumn);
		if (!index) {
			return configError(
				`"${linkColumn}" needs an index on "${to}" that starts with it, e.g. .index("by_${linkColumn}", ["${linkColumn}"]).`,
			);
		}
		return { from, to, linkColumn, index: index.indexDescriptor };
	});

	const linkColumns = new Set<string>();
	for (const { to, linkColumn } of links) {
		if (linkColumns.has(`${to}.${linkColumn}`)) {
			configError(`two links use ${to}.${linkColumn}. Merge them into one link.`);
		}
		linkColumns.add(`${to}.${linkColumn}`);
	}
	return links;
};

// ─── Runtime ─────────────────────────────────────────────────────────────────

export type LinksRuntime = ReturnType<typeof buildLinks>;

export const buildLinks = (
	schema: SchemaDefinition<GenericSchema, boolean>,
	configs: readonly LinkConfig[],
) => {
	const links = compileLinks(schema, configs);
	const group = (key: 'from' | 'to') => {
		const byTable = new Map<string, Link[]>();
		for (const link of links) byTable.set(link[key], [...(byTable.get(link[key]) ?? []), link]);
		return (table: string) => byTable.get(table) ?? [];
	};
	const linksFrom = group('from');
	const linksTo = group('to');

	/**
	 * The link columns of a write that point at a row that doesn't exist. A
	 * patch is checked only for the link columns it sets.
	 */
	const checkTargets = async (
		db: LinkReader,
		tableName: string,
		data: Data,
		write: { operation: 'insert' } | { operation: 'patch' | 'replace'; id: string },
	): Promise<LinkErrorData[]> => {
		const errors: LinkErrorData[] = [];
		for (const link of linksTo(tableName)) {
			if (write.operation === 'patch' && !(link.linkColumn in data)) continue;
			const target = data[link.linkColumn];
			if (isEmpty(target)) continue;
			// A row that links to itself, in a link from its own table.
			if (write.operation !== 'insert' && link.from === tableName && target === write.id) continue;
			if (!(await targetExists(db, link.from, target))) {
				errors.push({
					code: 'LINK_TARGET_MISSING',
					message: `${tableName}.${link.linkColumn} points at a row in ${link.from} that doesn't exist (${target}).`,
					tableName,
					column: link.linkColumn,
					link: nameOf(link),
				});
			}
		}
		return errors;
	};

	/** Why deleting `id` would leave rows pointing at nothing: one error per link that still has rows. Reads only. */
	const checkDelete = async (db: LinkReader, tableName: string, id: string): Promise<LinkErrorData[]> => {
		const errors: LinkErrorData[] = [];
		for (const link of linksFrom(tableName)) {
			const rows: Row[] = (
				await db
					.query(link.to)
					.withIndex(link.index, (q: any) => q.eq(link.linkColumn, id))
					.take(BLOCK_COUNT_LIMIT + 2)
			).filter((row: Row) => row._id !== id);
			if (rows.length === 0) continue;
			const count = rows.length > BLOCK_COUNT_LIMIT ? `more than ${BLOCK_COUNT_LIMIT}` : rows.length;
			errors.push({
				code: 'LINK_DELETE_BLOCKED',
				message: `Can't delete ${tableName} ${id}: ${count} ${rows.length === 1 ? 'row' : 'rows'} in ${link.to} still point at it (via ${link.linkColumn}). Delete or relink them first. Nothing was deleted.`,
				tableName,
				link: nameOf(link),
			});
		}
		return errors;
	};

	return { linksTo, checkTargets, checkDelete };
};
