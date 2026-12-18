/**
 * Runtime pieces of the verified db (`wrapDb`): the table-name check and the
 * `ctx.dangerously*` escape hatches.
 *
 * The escape hatches write through `this.db`, the outermost `ctx.db`, so db
 * wrappers around convex-verify (convex-helpers Triggers) still see the write.
 * They mark the value they pass in a private WeakSet; the verified db reads
 * the mark and lifts `managedByConfigOnly` and `frozen` for that one write.
 * Nothing else can add a mark. A wrapper that copies the value drops the mark,
 * and the write then fails with COLUMN_RULE_ERROR instead of skipping a rule.
 */

const dangerousValues = new WeakSet<object>();

const markDangerous = (value: unknown): Record<string, unknown> => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new TypeError('convex-verify: the value to write must be an object.');
	}
	const marked = { ...(value as Record<string, unknown>) };
	dangerousValues.add(marked);
	return marked;
};

export const isMarkedDangerous = (value: unknown): boolean =>
	typeof value === 'object' && value !== null && dangerousValues.has(value);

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
 * through `ctx.db`, with `managedByConfigOnly` and `frozen` lifted for that
 * write. Extensions and uniqueness checks still run.
 */
export const escapeHatches = {
	dangerouslyInsert(this: unknown, tableName: string, value: unknown) {
		return dbOf(this, 'dangerouslyInsert').insert(tableName, markDangerous(value));
	},
	dangerouslyPatch(this: unknown, tableName: string, id: unknown, value: unknown) {
		return dbOf(this, 'dangerouslyPatch').patch(tableName, id, markDangerous(value));
	},
	dangerouslyReplace(this: unknown, tableName: string, id: unknown, value: unknown) {
		return dbOf(this, 'dangerouslyReplace').replace(tableName, id, markDangerous(value));
	},
};
