/**
 * `links`: synced copies and delete rules between tables.
 *
 * Every change to linked rows is planned before anything is written: the plan
 * reads the dependents (bounded, so an oversized change costs no more than the
 * limit), checks `"block"` links and the size limit, and only then does the
 * write go through. `applyPlan` writes the dependents after the source row.
 *
 * Copy writes change only the copy columns and skip the `to` table's rules:
 * the row wasn't edited, it shows newer source data.
 */
import type { GenericSchema, SchemaDefinition } from 'convex/server';
import { ConvexError } from 'convex/values';

import { getTableIndexes, topLevelField } from '../utils/helpers';
import { sameConvexValue, type WriteOperation } from './builtins';
import { normalizeIndexConfigEntry } from './types';
import { markedCopyWrite } from './verifiedDb';

type Row = Record<string, any> & { _id: string };
type Data = Record<string, unknown>;

/** The parts of a db the link code uses. Both Convex's db and Triggers' fit it. */
type LinkReader = {
	get(table: string, id: string): Promise<Row | null>;
	query(table: string): any;
};
export type LinkWriter = LinkReader & {
	patch(table: string, id: string, value: Data): Promise<void>;
	delete(table: string, id: string): Promise<void>;
};

type LinkConfig = {
	from: string;
	to: string;
	linkColumn: string;
	copy?: Record<string, string | undefined>;
	onDelete: 'cascade' | 'block' | { set: Data };
	maxDependents?: number;
};

type Link = Omit<LinkConfig, 'copy'> & {
	/** `[source column on from, copy column on to]` */
	copy: [source: string, destination: string][];
	/** An index on `to` that starts with `linkColumn`. */
	index: string;
};

/** The `to` rows of one link that point at one `from` row. */
type Dependents = { link: Link; sourceId: string; rows: Row[]; limit: number };

/**
 * The writes to linked rows that follow a write to `from`. `source` is what
 * the `from` row holds after its own write.
 */
export type LinkPlan = {
	copies: (Dependents & { source: Data })[];
	clears: Dependents[];
	deletes: Dependents[];
	/** Rows the plan deletes, so clears and copies skip them. */
	deleting: Set<string>;
};

/** How many linked rows this mutation can still change, from Convex's own counters. */
type Budget = { rows: number; queries: number };

export type LinkErrorCode =
	| 'LINK_COPY_COLUMN'
	| 'LINK_TARGET_MISSING'
	| 'LINK_DELETE_BLOCKED'
	| 'LINK_LIMIT_EXCEEDED';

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

const fail = (data: LinkErrorData): never => {
	throw new ConvexError(data);
};

const nameOf = ({ from, to, linkColumn }: Link) => ({ from, to, linkColumn });

const isEmpty = (id: unknown): id is undefined | null => id === undefined || id === null;

// ─── Config checks ───────────────────────────────────────────────────────────

const configError = (message: string): never => {
	throw new Error(`convex-verify: LINK_CONFIG_ERROR: ${message}`);
};

const compileLinks = (
	schema: SchemaDefinition<GenericSchema, boolean>,
	configs: {
		links: readonly LinkConfig[];
		columns?: Record<string, Data | undefined>;
		uniqueRow?: Record<string, readonly unknown[] | undefined>;
		uniqueColumn?: Record<string, readonly unknown[] | undefined>;
	},
): Link[] => {
	const links = configs.links.map((config): Link => {
		const { from, to, linkColumn, onDelete, maxDependents } = config;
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
		if (maxDependents !== undefined && !(Number.isInteger(maxDependents) && maxDependents > 0)) {
			configError(`maxDependents on ${to}.${linkColumn} must be a whole number above 0.`);
		}
		const copy = Object.entries(config.copy ?? {}).filter(
			(entry): entry is [string, string] => entry[1] !== undefined,
		);
		if (typeof onDelete === 'object' && onDelete !== null) {
			for (const column of Object.keys(onDelete.set)) {
				if (!copy.some(([, destination]) => destination === column)) {
					configError(`onDelete "set" on ${to}.${linkColumn} can only set its own copy columns, and "${column}" isn't one.`);
				}
			}
			for (const [, destination] of copy) {
				if (!(destination in onDelete.set)) {
					configError(
						`onDelete "set" on ${to}.${linkColumn} must list every copy. Say what "${destination}" holds after the delete: a value, or undefined to empty it.`,
					);
				}
			}
		} else if (onDelete !== 'cascade' && onDelete !== 'block') {
			configError(`the link on ${to}.${linkColumn} needs an onDelete: "cascade", "block" or { set: { ... } }.`);
		}
		return { from, to, linkColumn, copy, onDelete, maxDependents, index: index.indexDescriptor };
	});

	const linkColumns = new Set<string>();
	for (const { to, linkColumn } of links) {
		if (linkColumns.has(`${to}.${linkColumn}`)) {
			configError(`two links use ${to}.${linkColumn}. Merge them into one link.`);
		}
		linkColumns.add(`${to}.${linkColumn}`);
	}

	const copies = new Map<string, string>();
	for (const link of links) {
		for (const [, destination] of link.copy) {
			const name = `${link.to}.${destination}`;
			if (copies.has(name)) {
				configError(`${name} is the copy of two columns. Give each copy its own column.`);
			}
			copies.set(name, `${link.from} (via ${link.linkColumn})`);
			if (linkColumns.has(name)) {
				configError(`${name} is a link column, so it can't also be a copy.`);
			}
			if (configs.columns?.[link.to]?.[destination]) {
				configError(`${name} is a copy, so it can't have a rule in "columns": its value always comes from ${link.from}.`);
			}
			for (const rule of ['uniqueRow', 'uniqueColumn'] as const) {
				for (const entry of configs[rule]?.[link.to] ?? []) {
					const { index } = normalizeIndexConfigEntry(entry as string);
					const fields = getTableIndexes(schema, link.to as any).find(
						(i) => i.indexDescriptor === index,
					)?.fields;
					if (fields?.some((field) => topLevelField(field) === destination)) {
						configError(
							`${name} is a copy, so it can't be part of a uniqueness rule ("${index}"). Use the link column "${link.linkColumn}" in the index instead.`,
						);
					}
				}
			}
		}
	}
	for (const link of links) {
		for (const [source] of link.copy) {
			if (copies.has(`${link.from}.${source}`)) {
				configError(
					`${link.from}.${source} is itself a copy, so ${link.to} can't copy it. Copy it from its original table instead.`,
				);
			}
		}
	}

	rejectCascadeLoops(links);
	return links;
};

/**
 * A loop across tables where every link cascades would let one delete spread
 * back to the table it started in. Self-links (replies to replies) are fine:
 * a delete handles each row once, so it always ends.
 */
const rejectCascadeLoops = (links: Link[]) => {
	const next = new Map<string, string[]>();
	for (const { from, to, onDelete } of links) {
		if (onDelete === 'cascade' && from !== to) {
			next.set(from, [...(next.get(from) ?? []), to]);
		}
	}
	const done = new Set<string>();
	const visit = (table: string, path: string[]) => {
		const start = path.indexOf(table);
		if (start !== -1) {
			configError(
				`deleting can loop: ${[...path.slice(start), table].join(' → ')}, and every link in it is "cascade". Make one of these links "block" or { set: { ... } }.`,
			);
		}
		if (done.has(table)) return;
		for (const to of next.get(table) ?? []) visit(to, [...path, table]);
		done.add(table);
	};
	for (const table of next.keys()) visit(table, []);
};

// ─── Runtime ─────────────────────────────────────────────────────────────────

export type LinksRuntime = ReturnType<typeof buildLinks>;

export const buildLinks = (
	schema: SchemaDefinition<GenericSchema, boolean>,
	configs: Parameters<typeof compileLinks>[1],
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
	 * Copy columns can't be passed in, not even by `dangerously*`: they'd be
	 * wrong the moment the source changes. On patch any key counts; insert and
	 * replace treat `undefined` as "not given".
	 */
	const assertNoCopyColumns = (
		tableName: string,
		data: Data,
		operation: WriteOperation,
		by: 'caller' | 'extension',
	) => {
		for (const link of linksTo(tableName)) {
			for (const [source, column] of link.copy) {
				if (!(column in data) || (operation !== 'patch' && data[column] === undefined)) continue;
				fail({
					code: 'LINK_COPY_COLUMN',
					message:
						`"${column}" is a copy of ${link.from}.${source} (via ${link.linkColumn}), so ${by === 'caller' ? 'the caller' : 'an extension'} can't set it. ` +
						`To change it, change ${link.from}.${source}. For a value that shouldn't follow ${link.from}, use a column that isn't a copy.`,
					tableName,
					column,
					link: nameOf(link),
				});
			}
		}
	};

	/**
	 * Checks that every link the write sets points at a row that exists, and
	 * fills the copies from it. An empty link column empties its copies.
	 */
	const fillCopies = async (
		db: LinkReader,
		tableName: string,
		data: Data,
		write: { operation: 'insert' } | { operation: 'patch' | 'replace'; id: string },
	): Promise<Data> => {
		const isPatch = write.operation === 'patch';
		const touched = linksTo(tableName).filter((link) => !isPatch || link.linkColumn in data);
		if (touched.length === 0) return data;

		const result = { ...data };
		for (const link of touched) {
			const sourceId = data[link.linkColumn];
			let source: Data = {};
			if (!isEmpty(sourceId)) {
				const stored = await db.get(link.from, sourceId as string);
				if (!stored) {
					return fail({
						code: 'LINK_TARGET_MISSING',
						message: `${tableName}.${link.linkColumn} points at a row in ${link.from} that doesn't exist (${sourceId}).`,
						tableName,
						column: link.linkColumn,
						link: nameOf(link),
					});
				}
				source = stored;
				if (write.operation !== 'insert' && sourceId === write.id) {
					// The row links to itself: copy what it will hold after this write.
					source = isPatch ? { ...stored, ...data } : data;
				}
			}
			for (const [from, column] of link.copy) {
				// A patch has to say `undefined` to empty a column.
				if (isPatch || source[from] !== undefined) result[column] = source[from];
				else delete result[column];
			}
		}
		return result;
	};

	const readBudget = async (ctx: any, readsPerRow: number): Promise<Budget> => {
		// ctx.meta is there since Convex 1.36. Without it, use Convex's limits as
		// they are; if other work used some up, Convex's own error is the backstop.
		const metrics = await ctx.meta?.getTransactionMetrics?.();
		const writes = metrics?.documentsWritten.remaining ?? 16_000;
		const reads = metrics?.documentsRead.remaining ?? 32_000;
		const queries = metrics?.databaseQueries.remaining ?? 4_096;
		// The source row's own read and write come out of the same budget.
		return { rows: Math.min(writes, Math.floor(reads / readsPerRow)) - 1, queries: queries - 1 };
	};

	const readDependents = (
		db: LinkReader,
		link: Link,
		sourceId: string,
		count: number,
	): Promise<Row[]> =>
		db
			.query(link.to)
			.withIndex(link.index, (q: any) => q.eq(link.linkColumn, sourceId))
			.take(count);

	/** Reads the rows a link reaches, and throws when they don't fit the limit. */
	const planDependents = async (
		db: LinkReader,
		budget: Budget,
		link: Link,
		sourceId: string,
		tableName: string,
		action: string,
	): Promise<Dependents> => {
		if (budget.queries <= 0) {
			fail({
				code: 'LINK_LIMIT_EXCEEDED',
				message: `${action} would look up more links than this mutation has database queries left for (Convex allows 4,096 per mutation). It stopped at ${link.to} (via ${link.linkColumn}). Nothing was written.`,
				tableName,
				link: nameOf(link),
			});
		}
		budget.queries -= 1;
		const left = Math.max(budget.rows, 0);
		const limit = Math.min(link.maxDependents ?? left, left);
		const rows = await readDependents(db, link, sourceId, limit + 1);
		if (rows.length > limit) {
			fail({
				code: 'LINK_LIMIT_EXCEEDED',
				message:
					`${action} would change more than ${limit} rows in ${link.to} (via ${link.linkColumn}). ` +
					(limit === link.maxDependents
						? `This link sets maxDependents: ${limit}.`
						: `That's all this mutation has left of Convex's limits (16,000 writes and 32,000 reads per mutation).`) +
					` Nothing was written.`,
				tableName,
				link: nameOf(link),
			});
		}
		budget.rows -= rows.length;
		return { link, sourceId, rows, limit };
	};

	/** The copies to rewrite when a row goes from `before` to `after`. */
	const planCopies = async (
		db: LinkReader,
		budget: Budget,
		tableName: string,
		id: string,
		before: Data,
		after: Data,
	): Promise<LinkPlan['copies']> => {
		const copies: LinkPlan['copies'] = [];
		for (const link of linksFrom(tableName)) {
			const changed = link.copy
				.map(([source]) => source)
				.filter((source) => !sameConvexValue(before[source], after[source]));
			if (changed.length === 0) continue;
			const dependents = await planDependents(
				db,
				budget,
				link,
				id,
				tableName,
				`Changing ${tableName}.${changed.join(` and ${tableName}.`)}`,
			);
			if (dependents.rows.length > 0) copies.push({ ...dependents, source: after });
		}
		return copies;
	};

	/** True when `data` sets a column some link copies, so the stored row has to be compared. */
	const setsCopiedColumn = (tableName: string, data: Data) =>
		linksFrom(tableName).some((link) => link.copy.some(([source]) => source in data));

	/** Plans what follows a patch or replace of `id`. Reads only; throws before anything is written. */
	const planChange = async (
		ctx: any,
		db: LinkReader,
		tableName: string,
		id: string,
		write: { operation: 'patch' | 'replace'; data: Data; current?: Data },
		readsPerRow: number,
	): Promise<LinkPlan | null> => {
		const isPatch = write.operation === 'patch';
		if (isPatch && !setsCopiedColumn(tableName, write.data)) return null;
		if (!linksFrom(tableName).some((link) => link.copy.length > 0)) return null;
		const before = write.current ?? (await db.get(tableName, id));
		if (!before) return null; // The write itself fails with Convex's own error.
		const after = isPatch ? { ...before, ...write.data } : write.data;
		const budget = await readBudget(ctx, readsPerRow);
		const copies = await planCopies(db, budget, tableName, id, before, after);
		return copies.length > 0 ? { copies, clears: [], deletes: [], deleting: new Set() } : null;
	};

	/** Plans a whole delete, following cascades. Reads only; throws before anything is written. */
	const planDelete = async (
		ctx: any,
		db: LinkReader,
		tableName: string,
		id: string,
		readsPerRow: number,
	): Promise<LinkPlan | null> => {
		if (linksFrom(tableName).length === 0) return null;
		const budget = await readBudget(ctx, readsPerRow);
		const action = `Deleting ${tableName} ${id}`;
		const plan: LinkPlan = { copies: [], clears: [], deletes: [], deleting: new Set([id]) };
		/** What each kept row holds once its links are cleared. */
		const cleared = new Map<string, { before: Row; after: Data }>();

		const queue: { tableName: string; id: string }[] = [{ tableName, id }];
		for (let next = queue.shift(); next; next = queue.shift()) {
			for (const link of linksFrom(next.tableName)) {
				if (link.onDelete === 'block') {
					budget.queries -= 1;
					const rows = (
						await readDependents(db, link, next.id, BLOCK_COUNT_LIMIT + 2)
					).filter((row) => row._id !== next.id);
					if (rows.length === 0) continue;
					const count = rows.length > BLOCK_COUNT_LIMIT ? `more than ${BLOCK_COUNT_LIMIT}` : rows.length;
					fail({
						code: 'LINK_DELETE_BLOCKED',
						message: `Can't delete ${next.tableName} ${next.id}: ${count} ${rows.length === 1 ? 'row' : 'rows'} in ${link.to} still point at it (via ${link.linkColumn}), and that link's onDelete is "block". Nothing was deleted.`,
						tableName: next.tableName,
						link: nameOf(link),
					});
				}
				const dependents = await planDependents(db, budget, link, next.id, tableName, action);
				if (dependents.rows.length === 0) continue;
				if (link.onDelete === 'cascade') {
					// Handling each row once is what makes a delete end, even when
					// two rows are each other's parent.
					const rows = dependents.rows.filter((row) => !plan.deleting.has(row._id));
					for (const row of rows) {
						plan.deleting.add(row._id);
						queue.push({ tableName: link.to, id: row._id });
					}
					plan.deletes.push({ ...dependents, rows });
				} else {
					for (const row of dependents.rows) {
						const { after } = cleared.get(row._id) ?? { after: { ...row } };
						cleared.set(row._id, { before: row, after: { ...after, ...clearedValues(link) } });
					}
					plan.clears.push(dependents);
				}
			}
		}

		// Clearing a link column changes that row, and another link may copy the
		// column. Nothing else a delete changes can be copied.
		for (const link of new Set(plan.clears.map((clear) => clear.link))) {
			if (!setsCopiedColumn(link.to, { [link.linkColumn]: undefined })) continue;
			for (const { rows } of plan.clears.filter((clear) => clear.link === link)) {
				for (const row of rows) {
					const change = cleared.get(row._id);
					if (!change || plan.deleting.has(row._id)) continue;
					cleared.delete(row._id); // once per row
					plan.copies.push(
						...(await planCopies(db, budget, link.to, row._id, change.before, change.after)),
					);
				}
			}
		}
		return plan;
	};

	/** What a `{ set }` link writes: no link, and the value it lists for each copy (`undefined` empties it). */
	const clearedValues = (link: Link): Data => ({
		[link.linkColumn]: undefined,
		...(typeof link.onDelete === 'object' ? link.onDelete.set : {}),
	});

	/**
	 * Writes a plan through `db`. With Triggers, other handlers can run between
	 * planning and this, so `refresh` reads each group of rows again (one query
	 * per group) and skips the ones that were deleted or relinked meanwhile.
	 */
	const applyPlan = async (
		db: LinkWriter,
		plan: LinkPlan,
		{ refresh, beforeDelete }: { refresh: boolean; beforeDelete?: (id: string) => void },
	) => {
		const currentRows = async ({ link, sourceId, rows, limit }: Dependents) => {
			if (!refresh) return rows;
			const planned = new Set(rows.map((row) => row._id));
			const current = await readDependents(db, link, sourceId, limit + 1);
			return current.filter((row) => planned.has(row._id));
		};

		for (const clear of plan.clears) {
			for (const row of await currentRows(clear)) {
				if (plan.deleting.has(row._id)) continue;
				await db.patch(clear.link.to, row._id, markedCopyWrite(clearedValues(clear.link)));
			}
		}

		for (const copies of plan.copies) {
			const { link, sourceId } = copies;
			const source = refresh ? await db.get(link.from, sourceId) : copies.source;
			if (!source) continue;
			for (const row of await currentRows(copies)) {
				if (plan.deleting.has(row._id)) continue;
				const values = differingCopies(link, row, source);
				if (values) await db.patch(link.to, row._id, markedCopyWrite(values));
			}
		}

		// A row that was kept after all keeps its own dependents too.
		const kept = new Set<string>();
		for (const group of plan.deletes) {
			const rows = kept.has(group.sourceId) ? [] : await currentRows(group);
			if (refresh) {
				const current = new Set(rows.map((row) => row._id));
				for (const { _id } of group.rows) if (!current.has(_id)) kept.add(_id);
			}
			for (const row of rows) {
				beforeDelete?.(row._id);
				await db.delete(group.link.to, row._id);
			}
		}
	};

	const differingCopies = (link: Link, row: Data, source: Data): Data | null => {
		const values = link.copy.filter(([from, column]) => !sameConvexValue(row[column], source[from]));
		return values.length > 0
			? Object.fromEntries(values.map(([from, column]) => [column, source[from]]))
			: null;
	};

	return {
		linksTo,
		tablesWithDependents: [...new Set(links.map((link) => link.from))],
		assertNoCopyColumns,
		fillCopies,
		planChange,
		planDelete,
		applyPlan,
	};
};
