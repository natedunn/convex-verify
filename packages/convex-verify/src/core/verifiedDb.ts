/**
 * Runtime pieces of the verified db (`wrapDb`): the table-name check and the
 * `ctx.dangerously*` escape hatches.
 *
 * The escape hatches write through `this.db`, the outermost `ctx.db`, so db
 * wrappers around convex-verify (convex-helpers Triggers) still see the write.
 * They pass a copy of the value, marked in a private WeakMap with the rules it
 * skips; the verified db reads the mark. `{ skip: [...] }` skips those rules
 * for that one write. `{ skipAllRules: true }` writes the value straight
 * through. Nothing else can add a mark. A wrapper that copies the value drops
 * the mark, and the write then goes through every rule instead of skipping.
 */

import type { RuleName } from './types';

/** The rules a marked value skips: a set of names, or every rule. */
export type SkipMark = ReadonlySet<RuleName> | 'all';

const marks = new WeakMap<object, SkipMark>();

const RULE_NAMES: readonly RuleName[] = [
	'protectFromCaller',
	'lockAfterInsert',
	'extensions',
	'links',
	'uniqueRow',
	'uniqueColumn',
];

/** Reads `{ skip }` / `{ skipAllRules }`, refusing anything else, so a typo can't skip nothing silently. */
export const parseSkip = (method: string, options: unknown, required: boolean): SkipMark => {
	if (options === undefined && !required) return new Set();
	const opts = options as { skip?: unknown; skipAllRules?: unknown } | undefined;
	if (opts?.skipAllRules === true && opts.skip === undefined) return 'all';
	if (Array.isArray(opts?.skip) && opts.skipAllRules === undefined) {
		for (const name of opts.skip) {
			if (!RULE_NAMES.includes(name)) {
				throw new Error(`convex-verify: ${method}: "${name}" isn't a rule. Rules: ${RULE_NAMES.join(', ')}.`);
			}
		}
		return new Set(opts.skip as RuleName[]);
	}
	throw new Error(
		`convex-verify: ${method} needs { skip: [...] } with the rules to skip (${RULE_NAMES.join(', ')}), or { skipAllRules: true }.`,
	);
};

const markedCopy = (value: unknown, mark: SkipMark): Record<string, unknown> => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new TypeError('convex-verify: the value to write must be an object.');
	}
	const copy = { ...(value as Record<string, unknown>) };
	marks.set(copy, mark);
	return copy;
};

const NO_SKIP: SkipMark = new Set();

/** The rules a value written through the verified db skips: none unless an escape hatch marked it. */
export const skipMarkOf = (value: unknown): SkipMark =>
	(typeof value === 'object' && value !== null && marks.get(value)) || NO_SKIP;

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
 * Added to the ctx `wrapDb` returns. Each writes what you pass through
 * `ctx.db`, skipping the rules its options name: `{ skip: [...] }`, or
 * `{ skipAllRules: true }` to skip convex-verify entirely. The options are
 * required, so every escape hatch says what it skips.
 */
export const escapeHatches = {
	async dangerouslyInsert(this: unknown, tableName: string, value: unknown, options: unknown) {
		const mark = parseSkip('ctx.dangerouslyInsert()', options, true);
		return await dbOf(this, 'dangerouslyInsert').insert(tableName, markedCopy(value, mark));
	},
	async dangerouslyPatch(this: unknown, tableName: string, id: unknown, value: unknown, options: unknown) {
		const mark = parseSkip('ctx.dangerouslyPatch()', options, true);
		return await dbOf(this, 'dangerouslyPatch').patch(tableName, id, markedCopy(value, mark));
	},
	async dangerouslyReplace(this: unknown, tableName: string, id: unknown, value: unknown, options: unknown) {
		const mark = parseSkip('ctx.dangerouslyReplace()', options, true);
		return await dbOf(this, 'dangerouslyReplace').replace(tableName, id, markedCopy(value, mark));
	},
};
