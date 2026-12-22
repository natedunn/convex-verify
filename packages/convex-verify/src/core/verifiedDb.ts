/**
 * Runtime pieces of the verified db (`wrapDb`): the table-name check and the
 * `ctx.dangerously*` escape hatches.
 *
 * The escape hatches write through `this.db`, the outermost `ctx.db`, so db
 * wrappers around convex-verify (convex-helpers Triggers) still see the write.
 * They pass a copy of the value, marked in a private WeakSet; the verified db
 * reads the mark. By default the mark lifts `managedByConfigOnly` and `frozen`
 * for that one write. With `{ skipAllRules: true }` it writes the value
 * straight through, with no rules, extensions or uniqueness checks. Nothing
 * else can add a mark. A wrapper that copies the value drops the mark, and
 * the write then goes through the rules instead of skipping them.
 */

import type { DangerousWriteOptions } from './types';

const dangerousValues = new WeakSet<object>();
const skipAllRulesValues = new WeakSet<object>();
const copyWriteValues = new WeakSet<object>();

const markedCopy = (value: unknown, marks: WeakSet<object>): Record<string, unknown> => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new TypeError('convex-verify: the value to write must be an object.');
	}
	const marked = { ...(value as Record<string, unknown>) };
	marks.add(marked);
	return marked;
};

export const isMarkedDangerous = (value: unknown): boolean =>
	typeof value === 'object' && value !== null && dangerousValues.has(value);

export const isMarkedSkipAllRules = (value: unknown): boolean =>
	typeof value === 'object' && value !== null && skipAllRulesValues.has(value);

/**
 * A write a link makes to its `to` rows (synced copies, or a cleared link).
 * It goes through `ctx.db` so Triggers see it, and the verified db writes it
 * as it is: the row wasn't edited, so its rules don't run. Never exported to
 * users.
 */
export const markedCopyWrite = (value: Record<string, unknown>) => markedCopy(value, copyWriteValues);

export const isMarkedCopyWrite = (value: unknown): boolean =>
	typeof value === 'object' && value !== null && copyWriteValues.has(value);

const marked = (value: unknown, options: unknown) =>
	markedCopy(
		value,
		(options as Partial<DangerousWriteOptions> | undefined)?.skipAllRules === true
			? skipAllRulesValues
			: dangerousValues,
	);

const examples = {
	insert: 'ctx.db.insert("posts", value)',
	patch: 'ctx.db.patch("posts", id, value)',
	replace: 'ctx.db.replace("posts", id, value)',
	delete: 'ctx.db.delete("posts", id)',
} as const;

/**
 * Checks a verified-db call uses the table-name form and returns its
 * arguments. Convex's old id-only forms (`ctx.db.patch(id, value)`) are
 * refused: the rules are looked up by table name.
 */
export const tableFormArgs = (
	method: keyof typeof examples,
	args: unknown[],
	expected: number,
): [string, ...unknown[]] => {
	const [tableName] = args;
	if (args.length !== expected || typeof tableName !== 'string') {
		throw new Error(
			`convex-verify: ctx.db.${method}() needs the table name first, e.g. ${examples[method]}. The id-only form isn't supported.`,
		);
	}
	return args as [string, ...unknown[]];
};

type CtxWithDb = {
	db: {
		insert(tableName: string, value: unknown): Promise<unknown>;
		patch(tableName: string, id: unknown, value: unknown): Promise<void>;
		replace(tableName: string, id: unknown, value: unknown): Promise<void>;
	};
};

const dbOf = (self: unknown, method: string): CtxWithDb['db'] => {
	const db = (self as Partial<CtxWithDb> | undefined)?.db;
	if (!db) {
		throw new Error(
			`convex-verify: call ctx.${method}(...) as a method of ctx, not detached from it (for example after destructuring). It writes through ctx.db, so wrappers such as Triggers still run.`,
		);
	}
	return db;
};

/**
 * Added to the ctx `wrapDb` returns. Each writes exactly what you pass,
 * through `ctx.db`. By default `managedByConfigOnly` and `frozen` are lifted
 * for that write, and extensions and uniqueness checks still run. With
 * `{ skipAllRules: true }`, convex-verify is skipped entirely.
 */
export const escapeHatches = {
	dangerouslyInsert(this: unknown, tableName: string, value: unknown, options?: unknown) {
		return dbOf(this, 'dangerouslyInsert').insert(tableName, marked(value, options));
	},
	dangerouslyPatch(this: unknown, tableName: string, id: unknown, value: unknown, options?: unknown) {
		return dbOf(this, 'dangerouslyPatch').patch(tableName, id, marked(value, options));
	},
	dangerouslyReplace(
		this: unknown,
		tableName: string,
		id: unknown,
		value: unknown,
		options?: unknown,
	) {
		return dbOf(this, 'dangerouslyReplace').replace(tableName, id, marked(value, options));
	},
};
