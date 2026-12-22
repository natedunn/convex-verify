import {
	Auth,
	DataModelFromSchemaDefinition,
	DocumentByName,
	GenericDatabaseReader,
	GenericMutationCtx,
	GenericSchema,
	Indexes,
	NamedTableInfo,
	SchemaDefinition,
	TableNamesInDataModel,
	WithoutSystemFields,
	GenericDatabaseWriter,
	GenericDataModel,
	WithOptionalSystemFields,
} from 'convex/server';
import { GenericId } from 'convex/values';

import type { FindViolationsFn } from './findViolations';
import type { FindBrokenLinksFn, FindStaleFn, RepairCopiesFn } from './linkAudits';
import type { ConfigError, CopyKeysForTable } from './linkTypes';
import type { ExtensionInput, ExtensionInputForSchema, ExtensionRecord } from './plugin';

// =============================================================================
// Utility Types
// =============================================================================

export type Prettify<T> = { [K in keyof T]: T[K] } & {};

export type MakeOptional<T, K extends PropertyKey> = Prettify<
	Omit<T, K & keyof T> & Partial<Pick<T, K & keyof T>>
>;

export type MaybePromise<T> = T | Promise<T>;

export type Exact<T, Shape> = T extends Shape
	? T extends (...args: any[]) => any
		? T
		: T extends readonly any[]
			? T
			: T extends object
				? {
						[K in keyof T]: K extends keyof NonNullable<Shape>
							? Exact<T[K], NonNullable<Shape>[K]>
							: never;
				  } & {
						[K in Exclude<keyof NonNullable<Shape>, keyof T>]?: NonNullable<Shape>[K];
				  }
				: T
	: never;

// =============================================================================
// Base Types
// =============================================================================

export type BaseConfigReturn = {
	config: Record<string, any>;
};

export type DMGeneric = DataModelFromSchemaDefinition<SchemaDefinition<any, boolean>>;

export type DataModelForSchema<S extends SchemaDefinition<GenericSchema, boolean>> =
	DataModelFromSchemaDefinition<S>;

export type MutationCtxForSchema<S extends SchemaDefinition<GenericSchema, boolean>> = Omit<
	GenericMutationCtx<DataModelForSchema<S>>,
	never
>;

// =============================================================================
// Uniqueness errors
// =============================================================================

/**
 * What a `uniqueColumn` conflict adds to the `ConvexError`'s `data`, next to
 * `code: 'UNIQUE_COLUMN_VERIFICATION_ERROR'` and `message`. `existingId` is
 * the row that already has the value. A config error (an index with more
 * than one field) throws the same code without these fields.
 */
export type UniqueColumnConflict = {
	tableName: string;
	index: string;
	column: string;
	existingId: string;
};

/**
 * What a `uniqueRow` conflict adds to the `ConvexError`'s `data`, next to
 * `code: 'UNIQUE_ROW_VERIFICATION_ERROR'` and `message`. `existingId` is the
 * row that already has the combination.
 */
export type UniqueRowConflict = {
	tableName: string;
	index: string;
	columns: string[];
	existingId: string;
};

/** The `data` of a uniqueness `ConvexError`. The conflict fields are there when a row conflicts. */
export type UniqueColumnErrorData = {
	code: 'UNIQUE_COLUMN_VERIFICATION_ERROR';
	message: string;
} & Partial<UniqueColumnConflict>;

export type UniqueRowErrorData = {
	code: 'UNIQUE_ROW_VERIFICATION_ERROR';
	message: string;
} & Partial<UniqueRowConflict>;

// =============================================================================
// Config Data Types
// =============================================================================

/**
 * What a column `value` function gets: who is signed in, and a database it can
 * only read. A value function can't write anything: what it returns is the
 * value for its own column, written as part of the insert or patch.
 */
// Without a data model (`ColumnValueCtx`), it fits any app's columns: use it for
// value functions that only need `auth`. Pass your DataModel to type `db` reads.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ColumnValueCtx<DM extends DMGeneric = any> = {
	auth: Auth;
	db: GenericDatabaseReader<DM>;
};

/** A column's value: static, or a function of the read-only ctx. */
export type ColumnValue<DM extends DMGeneric, V> =
	| V
	| ((ctx: ColumnValueCtx<DM>) => V | Promise<V>);

/**
 * A static `value` as written in the config. `verifyConfig` reads the config
 * with `const`, which makes array literals readonly, so arrays are accepted
 * readonly at any depth. Without this, an array value would fail the
 * constraint and TypeScript would silently drop every rule from the types.
 */
type StaticValueInput<V> = 0 extends 1 & V
	? unknown // a `v.any()` column: `any` here would widen the literal and fail the const check
	: V extends readonly (infer E)[]
		? readonly StaticValueInput<E>[]
		: V extends object
			? { [K in keyof V]: StaticValueInput<V[K]> }
			: V;

/**
 * The rule for one column.
 *
 * - `value`: the column's value. On insert it's used when the caller leaves the
 *   column out.
 * - `managedByConfigOnly: true`: the caller can never pass the column; `value`
 *   is written on insert and again on every patch. Needs a `value`.
 * - `frozen: true`: nobody can change the column after insert. It always wins,
 *   so `managedByConfigOnly` + `frozen` is written once, at insert.
 *
 * `ctx.dangerouslyInsert()`, `ctx.dangerouslyPatch()` and `ctx.dangerouslyReplace()`
 * lift `managedByConfigOnly` and `frozen`: they write exactly what you pass.
 */
export type ColumnRule<DM extends DMGeneric, V> = {
	value?: StaticValueInput<V> | ((ctx: ColumnValueCtx<DM>) => V | Promise<V>);
	managedByConfigOnly?: true;
	frozen?: true;
};

export type ColumnsConfigData<DM extends DMGeneric> = {
	[K in keyof DM]?: {
		[column in keyof WithoutSystemFields<DM[K]['document']>]?: ColumnRule<
			DM,
			DM[K]['document'][column]
		>;
	};
};

// =============================================================================
// Index-Based Config Types
// =============================================================================

/**
 * Index names Convex creates on every table. They can't back a uniqueness rule:
 * `_id` is already unique and `_creationTime` isn't a user field.
 */
export type SystemIndexName = 'by_id' | 'by_creation_time';

/**
 * Index names a user defined on table `K`, without Convex's system indexes.
 */
export type UserIndexName<DM extends DMGeneric, K extends keyof DM> = Exclude<
	keyof Indexes<NamedTableInfo<DM, K>>,
	SystemIndexName
>;

/**
 * User indexes on table `K` with exactly one field. Convex appends
 * `_creationTime` to every index's field list, so a one-field index is typed
 * as `[field, "_creationTime"]`.
 */
export type SingleFieldIndexName<DM extends DMGeneric, K extends keyof DM> = {
	[I in UserIndexName<DM, K>]: Indexes<NamedTableInfo<DM, K>>[I] extends readonly [
		any,
		'_creationTime',
	]
		? I
		: never;
}[UserIndexName<DM, K>];

/** User indexes on table `K` with two or more fields. */
export type MultiFieldIndexName<DM extends DMGeneric, K extends keyof DM> = Exclude<
	UserIndexName<DM, K>,
	SingleFieldIndexName<DM, K>
>;

/**
 * A uniqueness entry: an index name, or `{ index, ...options }` when the rule
 * takes options. A row only counts as "the same document" when it is the one
 * being patched (its `_id` is the patch id), so there is nothing to configure
 * for that.
 */
export type IndexConfigEntry<
	DM extends DMGeneric,
	K extends keyof DM,
	Options extends object = {},
	IndexName extends PropertyKey = UserIndexName<DM, K>,
> = IndexName | ({ index: IndexName } & Options);

export type NormalizedIndexConfig<Options extends object = {}> = { index: string } & Options;

export function normalizeIndexConfigEntry<Options extends object = {}>(
	entry: string | ({ index: string } & Options),
): NormalizedIndexConfig<Options> {
	if (typeof entry === 'string') {
		return { index: entry } as NormalizedIndexConfig<Options>;
	}

	const { index, ...rest } = entry;
	return { ...rest, index: String(index) } as NormalizedIndexConfig<Options>;
}

// =============================================================================
// UniqueRow Config Types
// =============================================================================

export type UniqueRowConfigOptions = {
	/**
	 * By default a row is only checked when every field of the index has a
	 * value, so rows with a missing (`undefined`) or `null` field never
	 * conflict, like SQL's `NULLS DISTINCT`. Set this to `true` to treat missing
	 * and `null` values as ordinary values, like `NULLS NOT DISTINCT`.
	 */
	queryExistingWithNullish?: boolean;
};

/** `uniqueRow` takes indexes with two or more fields; use `uniqueColumn` for one field. */
export type UniqueRowConfigEntry<DM extends DMGeneric, K extends keyof DM> = IndexConfigEntry<
	DM,
	K,
	UniqueRowConfigOptions,
	MultiFieldIndexName<DM, K>
>;

export type UniqueRowConfigData<DM extends DMGeneric> = {
	[K in keyof DM]?: UniqueRowConfigEntry<DM, K>[];
};

// =============================================================================
// UniqueColumn Config Types
// =============================================================================

/**
 * `uniqueColumn` takes the names of one-field indexes; use `uniqueRow` for a
 * combination of fields. It has no options, so an entry is just the name.
 */
export type UniqueColumnConfigEntry<DM extends DMGeneric, K extends keyof DM> = SingleFieldIndexName<
	DM,
	K
>;

export type UniqueColumnConfigData<DM extends DMGeneric> = {
	[K in keyof DM]?: UniqueColumnConfigEntry<DM, K>[];
};

// =============================================================================
// VerifyConfig Types
// =============================================================================

export type VerifyConfigInput<S extends SchemaDefinition<GenericSchema, boolean>> = {
	columns?: ColumnsConfigData<DataModelForSchema<S>>;
	uniqueRow?: UniqueRowConfigData<DataModelForSchema<S>>;
	uniqueColumn?: UniqueColumnConfigData<DataModelForSchema<S>>;
};

/**
 * An entry of `extensions`: made with `createExtension(schema, fn)`, or with
 * `createExtension(fn)` for one that works on any table. Checked here rather than in
 * `VerifyConfigInput`, so an extension's schema can't steer schema inference.
 */
type ExtensionFor<S extends SchemaDefinition<GenericSchema, boolean>> =
	| ExtensionRecord<string, unknown, ExtensionInputForSchema<S>>
	| ExtensionRecord<string, unknown, ExtensionInput>;

type AllowedVerifyConfigKeys = 'columns' | 'uniqueRow' | 'uniqueColumn' | 'extensions' | 'links';

/** Rejects a rule on a copy column: its value always comes from the row it's linked to. */
type CheckNoCopyRules<VC, C> = {
	[TN in keyof C]: {
		[Col in keyof C[TN]]: Col extends CopyKeysForTable<VC, TN>
			? ConfigError<`"${Col & string}" is a copy in "links", so it can't have a rule: its value always comes from the linked row`>
			: unknown;
	};
};

/** The top-level columns an index is on. */
type IndexColumns<DM extends DMGeneric, TN, I> = TN extends keyof DM
	? I extends keyof DM[TN]['indexes']
		? DM[TN]['indexes'][I][number] extends infer Field
			? Field extends `${infer Column}.${string}`
				? Column
				: Field
			: never
		: never
	: never;

/** Rejects a uniqueness rule on an index that has a copy column in it. */
type CheckNoCopyInUnique<DM extends DMGeneric, VC, U> = {
	[TN in keyof U]: [CopyKeysForTable<VC, TN>] extends [never]
		? unknown
		: {
				[N in keyof U[TN]]: Extract<
					IndexColumns<DM, TN, U[TN][N] extends { index: infer I } ? I : U[TN][N]>,
					CopyKeysForTable<VC, TN>
				> extends infer Copy extends string
					? [Copy] extends [never]
						? unknown
						: ConfigError<`this index has "${Copy}" in it, which is a copy in "links". Use the link column in the index instead.`>
					: unknown;
			};
};

/**
 * Rejects `managedByConfigOnly` without a `value`: the caller can't pass the
 * column, so nothing would ever write it.
 */
type CheckColumnRules<C> = {
	[TN in keyof C]: {
		[Col in keyof C[TN]]: C[TN][Col] extends { managedByConfigOnly: true }
			? C[TN][Col] extends { value: unknown }
				? unknown
				: { value: "managedByConfigOnly needs a value: the caller can't pass one" }
			: unknown;
	};
};

type ColumnRuleKey = 'value' | 'managedByConfigOnly' | 'frozen';

/**
 * Rejects unknown tables, columns and rule keys. It stops at the rule: each
 * `value` is checked against its column's type by `VerifyConfigInput`, so object,
 * record and `v.any()` values aren't walked key by key.
 */
type ExactColumns<DM extends DMGeneric, C> = {
	[TN in keyof C]: TN extends keyof DM
		? {
				[Col in keyof C[TN]]: Col extends keyof WithoutSystemFields<DM[TN]['document']>
					? { [R in keyof C[TN][Col]]: R extends ColumnRuleKey ? C[TN][Col][R] : never }
					: never;
			}
		: never;
};

export type ValidateColumnsInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	C,
> = ExactColumns<DataModelForSchema<S>, C> & CheckColumnRules<C>;

export type ValidateVerifyConfig<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
> = VC extends object
	? {
			[K in keyof VC]: K extends 'columns'
				? ValidateColumnsInput<S, VC[K]> & CheckNoCopyRules<VC, VC[K]>
				: K extends 'uniqueRow'
					? Exact<VC[K], UniqueRowConfigData<DataModelForSchema<S>>> &
							CheckNoCopyInUnique<DataModelForSchema<S>, VC, VC[K]>
					: K extends 'uniqueColumn'
						? Exact<VC[K], UniqueColumnConfigData<DataModelForSchema<S>>> &
								CheckNoCopyInUnique<DataModelForSchema<S>, VC, VC[K]>
						: K extends 'extensions'
							? readonly ExtensionFor<S>[]
							: K extends 'links'
								? unknown // checked by LinksParam
								: never;
	  } & {
			[K in Exclude<keyof VC, AllowedVerifyConfigKeys>]: never;
	  }
	: never;

// =============================================================================
// Type Extraction Helpers
// =============================================================================

export type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false;

/** The `columns` rules configured for table `TN`. */
export type ColumnRulesForTable<VC, TN> = VC extends { columns: infer C }
	? TN extends keyof C
		? C[TN]
		: {}
	: {};

/**
 * Stops TypeScript inferring a union of tables from a mismatched id, so an id
 * from another table is reported as the wrong id (the same trick as Convex's
 * own `ctx.db.patch`).
 */
export type NonUnion<T> = T extends never ? never : T;

type KeysWhere<R, Match> = {
	[K in keyof R]-?: R[K] extends Match ? K : never;
}[keyof R];

/** Columns of `TN` with a `value`: optional on insert. */
export type ValueKeysForTable<VC, TN> = KeysWhere<ColumnRulesForTable<VC, TN>, { value: unknown }>;

/** Columns of `TN` only the config writes: never in insert or patch input. */
export type ManagedKeysForTable<VC, TN> = KeysWhere<
	ColumnRulesForTable<VC, TN>,
	{ managedByConfigOnly: true }
>;

/** Columns of `TN` that can't change after insert: never in patch or replace input. */
export type FrozenKeysForTable<VC, TN> = KeysWhere<ColumnRulesForTable<VC, TN>, { frozen: true }>;

/** `MakeOptional` for each member of a union. */
type DistributiveMakeOptional<T, K extends PropertyKey> = T extends unknown
	? MakeOptional<T, K & keyof T>
	: never;

type DocFor<
	S extends SchemaDefinition<GenericSchema, boolean>,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> = WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>;

/**
 * The type of a column a rule blocks. No value fits it, so passing the column is
 * a type error that quotes the rule, even when it arrives in a forwarded object
 * or a spread (`ctx.db.patch("posts", id, args)`), where TypeScript wouldn't flag
 * an unknown key.
 */
export type ManagedColumnBlocked = {
	readonly 'managedByConfigOnly: only the config writes this column. Use ctx.dangerouslyInsert(), ctx.dangerouslyPatch() or ctx.dangerouslyReplace() to set it.': never;
};
export type FrozenColumnBlocked = {
	readonly "frozen: this column can't change after insert. Use ctx.dangerouslyPatch() or ctx.dangerouslyReplace() to change it.": never;
};

export type CopyColumnBlocked = {
	readonly "a copy in links: it always holds the linked row's value. Change the row it's copied from instead.": never;
};

/** Columns of `TN` that `insert` / `patch` / `replace` don't take. */
type BlockedOnInsert<VC, TN> = ManagedKeysForTable<VC, TN> | CopyKeysForTable<VC, TN>;
type BlockedOnUpdate<VC, TN> = BlockedOnInsert<VC, TN> | FrozenKeysForTable<VC, TN>;

/** `Doc` with the copy columns blocked, for the escape hatches: those can't set them either. */
type WithoutCopies<Doc, Copies extends PropertyKey> = [Copies] extends [never]
	? Doc
	: Doc extends unknown
		? Omit<Doc, Copies & keyof Doc> & { [K in Copies & keyof Doc]?: CopyColumnBlocked }
		: never;

/** What `insert` accepts: managed columns are blocked, and columns with a value are optional. */
export type InsertInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> =
	DocFor<S, TN> extends infer Doc
		? Doc extends unknown
			? Prettify<
					MakeOptional<
						Omit<Doc, BlockedOnInsert<VC, TN> & keyof Doc>,
						ValueKeysForTable<VC, TN> & keyof Doc
					> & {
						[K in BlockedOnInsert<VC, TN> & keyof Doc]?: K extends CopyKeysForTable<VC, TN>
							? CopyColumnBlocked
							: ManagedColumnBlocked;
					}
				>
			: never
		: never;

/** What `patch` accepts: managed and frozen columns are blocked. */
export type PatchInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> =
	DocFor<S, TN> extends infer Doc
		? Doc extends unknown
			? Prettify<
					Partial<
						Omit<Doc, BlockedOnUpdate<VC, TN> & keyof Doc>
					> & {
						[K in BlockedOnUpdate<VC, TN> & keyof Doc]?: K extends CopyKeysForTable<VC, TN>
							? CopyColumnBlocked
							: K extends ManagedKeysForTable<VC, TN>
								? ManagedColumnBlocked
								: FrozenColumnBlocked;
					}
				>
			: never
		: never;

/**
 * What `replace` accepts: the same as `insert`, but frozen columns are blocked
 * too, because replace keeps their stored value.
 */
export type ReplaceInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> =
	DocFor<S, TN> extends infer Doc
		? Doc extends unknown
			? Prettify<
					MakeOptional<
						Omit<Doc, BlockedOnUpdate<VC, TN> & keyof Doc>,
						ValueKeysForTable<VC, TN> & keyof Doc
					> & {
						[K in BlockedOnUpdate<VC, TN> & keyof Doc]?: K extends CopyKeysForTable<VC, TN>
							? CopyColumnBlocked
							: K extends FrozenKeysForTable<VC, TN>
								? FrozenColumnBlocked
								: ManagedColumnBlocked;
					}
				>
			: never
		: never;

/**
 * What `dangerouslyReplace` accepts: any column. Columns with a value are
 * optional, and so are frozen columns, which keep their stored value when
 * left out.
 */
export type DangerousReplaceInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> = DistributiveMakeOptional<
	WithoutCopies<DocFor<S, TN>, CopyKeysForTable<VC, TN>>,
	ValueKeysForTable<VC, TN> | FrozenKeysForTable<VC, TN>
>;

/** What `dangerouslyInsert` accepts: any column except copies; columns with a value are optional. */
export type DangerousInsertInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> = DistributiveMakeOptional<
	WithoutCopies<DocFor<S, TN>, CopyKeysForTable<VC, TN>>,
	ValueKeysForTable<VC, TN>
>;

/** What `dangerouslyPatch` accepts: any column except copies. */
export type DangerousPatchInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> = Partial<WithoutCopies<DocFor<S, TN>, CopyKeysForTable<VC, TN>>>;

// =============================================================================
// Verified db (wrapDb)
// =============================================================================

/**
 * `ctx.db` after `wrapDb(ctx)`: reads are Convex's own; `insert`, `patch` and
 * `replace` run the rules and are typed by them. Every write takes the table
 * name.
 */
export type VerifiedDatabaseWriter<S extends SchemaDefinition<GenericSchema, boolean>, VC> = Omit<
	GenericDatabaseWriter<DataModelForSchema<S>>,
	'insert' | 'patch' | 'replace' | 'delete'
> & {
	/**
	 * Inserts a document through the rules. Columns with a `value` are optional;
	 * `managedByConfigOnly` columns can't be passed: use `ctx.dangerouslyInsert()`.
	 */
	insert<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		value: InsertInput<S, VC, TN>,
	): Promise<GenericId<TN>>;
	/**
	 * Patches a document through the rules. `frozen` and `managedByConfigOnly`
	 * columns can't be passed: use `ctx.dangerouslyPatch()`.
	 */
	patch<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: PatchInput<S, VC, TN>,
	): Promise<void>;
	/**
	 * Replaces a document through the rules: plain columns you leave out are
	 * removed, frozen columns keep their stored value. To pass a `frozen` or
	 * `managedByConfigOnly` column, use `ctx.dangerouslyReplace()`.
	 */
	replace<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: ReplaceInput<S, VC, TN>,
	): Promise<void>;
	/**
	 * Deletes a document, and applies `onDelete` of every link that points at it.
	 * The id must belong to the named table.
	 */
	delete<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
	): Promise<void>;
} & ConvexWriterCompatibility<DataModelForSchema<S>>;

/**
 * The `this` type of the compatibility overloads below. No ctx.db has it, so
 * they can't be called; the error names this type if TypeScript reports them.
 */
export type ConvexCompatibilityOnly = {
	readonly "convex-verify: this overload only lets a verified ctx.db stand in where Convex's own db type is expected (Triggers, helpers typed with MutationCtx). It can't be called: use the overload above.": never;
};

/**
 * Overloads with Convex's own signatures that can't be called (`this` is
 * `ConvexCompatibilityOnly`). TypeScript ignores `this` when it checks one
 * type against another, so they make a verified ctx.db assignable to Convex's
 * `GenericDatabaseWriter`: a verified ctx can be passed to convex-helpers
 * Triggers and to helpers typed with Convex's `MutationCtx`. Inside those,
 * writes are typed as Convex's, and the rules still apply at runtime.
 */
type ConvexWriterCompatibility<DM extends GenericDataModel> = {
	insert<TN extends TableNamesInDataModel<DM>>(
		this: ConvexCompatibilityOnly,
		tableName: TN,
		value: WithoutSystemFields<DocumentByName<DM, TN>>,
	): Promise<GenericId<TN>>;
	patch<TN extends TableNamesInDataModel<DM>>(
		this: ConvexCompatibilityOnly,
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: Partial<DocumentByName<DM, TN>>,
	): Promise<void>;
	patch<TN extends TableNamesInDataModel<DM>>(
		this: ConvexCompatibilityOnly,
		id: GenericId<TN>,
		value: Partial<DocumentByName<DM, TN>>,
	): Promise<void>;
	replace<TN extends TableNamesInDataModel<DM>>(
		this: ConvexCompatibilityOnly,
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: WithOptionalSystemFields<DocumentByName<DM, TN>>,
	): Promise<void>;
	replace<TN extends TableNamesInDataModel<DM>>(
		this: ConvexCompatibilityOnly,
		id: GenericId<TN>,
		value: WithOptionalSystemFields<DocumentByName<DM, TN>>,
	): Promise<void>;
	delete(this: ConvexCompatibilityOnly, id: GenericId<TableNamesInDataModel<DM>>): Promise<void>;
};

/**
 * The last argument of the escape hatches. Pass `{ skipAllRules: true }` to
 * skip everything convex-verify does for that write.
 */
export type DangerousWriteOptions = {
	/**
	 * Skip column rules, extensions and uniqueness checks: the value is written
	 * as passed, like Convex's own `ctx.db` call, and typed like it. Triggers
	 * still run.
	 */
	skipAllRules: true;
};

/**
 * The escape hatches on a verified ctx. Each writes exactly what you pass
 * through `ctx.db`, so Triggers still run. By default they lift
 * `managedByConfigOnly` and `frozen` for that write, and extensions and
 * uniqueness checks still run. With `{ skipAllRules: true }` they skip
 * convex-verify entirely. Call them as methods of ctx
 * (`ctx.dangerouslyPatch(...)`), not detached.
 */
export type VerifiedEscapeHatches<S extends SchemaDefinition<GenericSchema, boolean>, VC> = {
	/**
	 * Inserts exactly what you pass, including `managedByConfigOnly` columns.
	 * Columns you leave out still get their `value`.
	 */
	dangerouslyInsert<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		value: DangerousInsertInput<S, VC, TN>,
	): Promise<GenericId<TN>>;
	/**
	 * Convex's own insert, with every convex-verify rule skipped. Nothing is
	 * filled in, so every required column must be passed. Triggers still run.
	 */
	dangerouslyInsert<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		value: WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>,
		options: DangerousWriteOptions,
	): Promise<GenericId<TN>>;
	/**
	 * Patches exactly what you pass, including `frozen` and `managedByConfigOnly`
	 * columns. A managed column you leave out is still written from its `value`.
	 */
	dangerouslyPatch<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: DangerousPatchInput<S, VC, TN>,
	): Promise<void>;
	/**
	 * Convex's own patch, with every convex-verify rule skipped: managed
	 * columns such as `updatedAt` aren't rewritten. Triggers still run.
	 */
	dangerouslyPatch<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: Partial<DocumentByName<DataModelForSchema<S>, TN>>,
		options: DangerousWriteOptions,
	): Promise<void>;
	/**
	 * Replaces with exactly what you pass, including `frozen` and
	 * `managedByConfigOnly` columns. A frozen column you leave out keeps its
	 * stored value; pass it as `undefined` to remove it.
	 */
	dangerouslyReplace<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: DangerousReplaceInput<S, VC, TN>,
	): Promise<void>;
	/**
	 * Convex's own replace, with every convex-verify rule skipped: every field
	 * you leave out is removed, frozen ones included. Triggers still run.
	 */
	dangerouslyReplace<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: WithOptionalSystemFields<DocumentByName<DataModelForSchema<S>, TN>>,
		options: DangerousWriteOptions,
	): Promise<void>;
};

/**
 * convex-helpers `Triggers`, as far as `wrapDb(ctx, { triggers })` uses it.
 * Loosely typed so convex-helpers stays optional.
 */
export type TriggersLike = {
	register(tableName: any, trigger: (ctx: any, change: any) => Promise<void>): void;
	wrapDB: (ctx: any) => any;
};

/** The ctx `wrapDb(ctx)` returns: `ctx` with a verified `db` and the escape hatches. */
export type VerifiedCtx<Ctx, S extends SchemaDefinition<GenericSchema, boolean>, VC> = Omit<
	Ctx,
	'db' | keyof VerifiedEscapeHatches<S, VC>
> & { db: VerifiedDatabaseWriter<S, VC> } & VerifiedEscapeHatches<S, VC>;

// =============================================================================
// Direct Verify Input Types
// =============================================================================

export type VerifyInsertInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
	TData,
> = {
	ctx: MutationCtxForSchema<S>;
	tableName: TN;
	operation: 'insert';
	schema: S;
	patchId?: undefined;
	data: TData;
};

export type VerifyPatchInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
	TData,
> = {
	ctx: MutationCtxForSchema<S>;
	tableName: TN;
	operation: 'patch';
	patchId: GenericId<TN>;
	schema: S;
	data: TData;
};

export type ExtensionStyleVerifyFn<S extends SchemaDefinition<GenericSchema, boolean>> = {
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		input: VerifyInsertInput<
			S,
			TN,
			WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>
		>,
	): Promise<WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>>;
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		input: VerifyPatchInput<
			S,
			TN,
			Partial<WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>>
		>,
	): Promise<Partial<WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>>>;
};

/**
 * `verify.columns`: applies the column rules to `data` without writing it.
 * The short form `(tableName, data)` is an insert without ctx, so it only
 * works when the values it needs are static.
 */
export type ColumnsVerifyFn<S extends SchemaDefinition<GenericSchema, boolean>, VC> = {
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		data: InsertInput<S, VC, TN>,
	): Promise<WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>>;
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		input: ColumnsVerifyInput<S, TN, 'insert', InsertInput<S, VC, TN>>,
	): Promise<WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>>;
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		input: ColumnsVerifyInput<S, TN, 'patch', PatchInput<S, VC, TN>>,
	): Promise<Partial<WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>>>;
};

/** The object form of `verify.columns`. Column rules don't need `schema` or the patched id. */
export type ColumnsVerifyInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
	Operation extends 'insert' | 'patch',
	TData,
> = {
	ctx: MutationCtxForSchema<S>;
	tableName: TN;
	operation: Operation;
	data: TData;
	schema?: S;
	patchId?: GenericId<TN>;
};

export type UniqueVerifyFn<S extends SchemaDefinition<GenericSchema, boolean>> = {
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>, D extends Partial<
		WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>
	>>(
		ctx: MutationCtxForSchema<S>,
		tableName: TN,
		data: D,
	): Promise<D>;
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>, D extends Partial<
		WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>
	>>(
		ctx: MutationCtxForSchema<S>,
		tableName: TN,
		patchId: GenericId<TN>,
		data: D,
	): Promise<D>;
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>, D extends Partial<
		WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>
	>>(
		input: VerifyInsertInput<S, TN, D>,
	): Promise<D>;
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>, D extends Partial<
		WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>
	>>(
		input: VerifyPatchInput<S, TN, D>,
	): Promise<D>;
};

export type BuiltinConfigKey = 'columns' | 'uniqueRow' | 'uniqueColumn';

export type VerifyFnForKey<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	K extends BuiltinConfigKey,
> = K extends 'columns' ? ColumnsVerifyFn<S, VC> : UniqueVerifyFn<S>;

export type VerifyRegistry<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
> = Prettify<
	{
		[K in BuiltinConfigKey as HasKey<VC, K> extends true ? K : never]: VerifyFnForKey<S, VC, K>;
	} & {
		/**
		 * Lists rows that already break uniqueness on an index: every row whose
		 * index values equal an older row's. Read-only, and paginated like
		 * Convex's `.paginate()`, so call it once per Convex function.
		 *
		 * Only pass an index whose values are meant to be unique. Any index of the
		 * table is accepted, so you can audit before you add the rule, but on one
		 * like `by_status` almost every row is reported.
		 */
		findViolations: FindViolationsFn<S>;
	} & (HasKey<VC, 'links'> extends true
			? {
					/**
					 * Lists copies that don't match the row they're copied from, for rows
					 * written without convex-verify. Read-only, and paginated like
					 * Convex's `.paginate()`, so call it once per Convex function.
					 */
					findStale: FindStaleFn<S, VC>;
					/**
					 * Lists rows whose link column points at a row that doesn't exist.
					 * Read-only, and paginated like `findStale`.
					 */
					findBrokenLinks: FindBrokenLinksFn<S, VC>;
					/**
					 * Rewrites one row's copies from the rows it links to. Made for
					 * `migrateOne` of the Convex migrations component. It never applies
					 * `onDelete`: a broken link is left as it is.
					 */
					repairCopies: RepairCopiesFn<S, VC>;
				}
			: {})
>;

export type ConfigRegistry<VC> = Prettify<{
	[K in BuiltinConfigKey | 'links' as HasKey<VC, K> extends true ? K : never]: K extends keyof VC ? VC[K] : never;
}>;
