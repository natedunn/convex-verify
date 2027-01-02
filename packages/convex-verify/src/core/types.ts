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
import { GenericId, Value } from 'convex/values';

import type { FindViolationsFn } from './findViolations';
import type { FindBrokenLinksFn } from './linkAudits';
import type { ConfigError } from './linkTypes';
import type { LinkErrorData } from './links';
import type { Extension, ExtensionInput, ExtensionInputForSchema } from './plugin';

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
 * than one field) throws a plain `Error` when `verifyConfig` runs.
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

/** The `data` of a uniqueness `ConvexError`, and an error in a check's result: always one conflict. */
export type UniqueColumnErrorData = {
	code: 'UNIQUE_COLUMN_VERIFICATION_ERROR';
	message: string;
} & UniqueColumnConflict;

export type UniqueRowErrorData = {
	code: 'UNIQUE_ROW_VERIFICATION_ERROR';
	message: string;
} & UniqueRowConflict;

// =============================================================================
// Other errors
// =============================================================================

/** The rules a write runs, by the name of their config key. `skip` takes these. */
export type RuleName =
	| 'protectFromCaller'
	| 'lockAfterInsert'
	| 'extensions'
	| 'links'
	| 'uniqueRow'
	| 'uniqueColumn';

/** The `data` of a `ConvexError` from `protectFromCaller` or `lockAfterInsert`. */
export type ColumnRuleErrorData = {
	code: 'COLUMN_RULE_ERROR';
	message: string;
	rule: 'protectFromCaller' | 'lockAfterInsert';
	tableName: string;
	column: string;
};

/** A patch, replace or delete was given an id from another table. */
export type IdTableMismatchErrorData = {
	code: 'ID_TABLE_MISMATCH_ERROR';
	message: string;
	tableName: string;
};

/** A patch or replace named a row that doesn't exist (anymore). */
export type DocumentNotFoundErrorData = {
	code: 'DOCUMENT_NOT_FOUND_ERROR';
	message: string;
	tableName: string;
	id: string;
};

/**
 * A dry run's report of a `ConvexError` an extension threw. Writes rethrow the
 * extension's own error; a dry run can only return data, so it keeps the
 * extension's `ConvexError` data in `data`.
 */
export type ExtensionErrorData = {
	code: 'EXTENSION_ERROR';
	message: string;
	data: Value;
};

/** Every error a write or a dry run can report. */
export type VerifyErrorData =
	| ColumnRuleErrorData
	| UniqueColumnErrorData
	| UniqueRowErrorData
	| LinkErrorData
	| IdTableMismatchErrorData
	| DocumentNotFoundErrorData
	| ExtensionErrorData;

/** What a check without a write returns: `ok`, or every error it found. */
export type CheckResult<E = VerifyErrorData> = { ok: true } | { ok: false; errors: E[] };

/** What a dry run returns: the data the write would store, or every error it found. */
export type DryRunResult<D> = { ok: true; data: D } | { ok: false; errors: VerifyErrorData[] };

/**
 * What extensions get as `ctx`: who is signed in, and a db that can only
 * read. Extensions change the row being written, and nothing else.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ExtensionCtx<DM extends DMGeneric = any> = {
	auth: Auth;
	db: GenericDatabaseReader<DM>;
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
// Column rules
// =============================================================================

/** The columns of table K, without system fields. Every column of every member of a union table. */
export type ColumnName<DM extends DMGeneric, K extends keyof DM> = DM[K]['document'] extends infer D
	? D extends unknown
		? Exclude<keyof D, '_id' | '_creationTime'> & string
		: never
	: never;

/** `protectFromCaller` and `lockAfterInsert`: table → the columns the rule applies to. */
export type ColumnListConfig<DM extends DMGeneric> = {
	[K in keyof DM]?: readonly ColumnName<DM, K>[];
};

// =============================================================================
// VerifyConfig Types
// =============================================================================

export type VerifyConfigInput<S extends SchemaDefinition<GenericSchema, boolean>> = {
	/** Columns callers can't pass. An extension writes them. */
	protectFromCaller?: ColumnListConfig<DataModelForSchema<S>>;
	/** Columns set on insert that nobody changes after, extensions included. */
	lockAfterInsert?: ColumnListConfig<DataModelForSchema<S>>;
	uniqueRow?: UniqueRowConfigData<DataModelForSchema<S>>;
	uniqueColumn?: UniqueColumnConfigData<DataModelForSchema<S>>;
	/** @deprecated Removed in 3.0: use `protectFromCaller`, `lockAfterInsert` and an extension. */
	columns?: RemovedConfigKey<'columns'>;
};

/**
 * An entry of `extensions`: made with `createExtension(schema, fn)`, or with
 * `createExtension(fn)` for one that works on any table. Checked here rather than in
 * `VerifyConfigInput`, so an extension's schema can't steer schema inference.
 */
type ExtensionFor<S extends SchemaDefinition<GenericSchema, boolean>> =
	| Extension<ExtensionInputForSchema<S>>
	| Extension<ExtensionInput>;

type AllowedVerifyConfigKeys =
	| 'protectFromCaller'
	| 'lockAfterInsert'
	| 'uniqueRow'
	| 'uniqueColumn'
	| 'extensions'
	| 'links';

/** Keys removed in 3.0, with what to use instead. */
type RemovedConfigKey<K> = K extends 'columns'
	? ConfigError<'"columns" was removed in 3.0. Use protectFromCaller and lockAfterInsert (lists of columns), and an extension to write values'>
	: never;

export type ValidateVerifyConfig<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
> = VC extends object
	? {
			[K in keyof VC]: K extends 'protectFromCaller' | 'lockAfterInsert'
				? Exact<VC[K], ColumnListConfig<DataModelForSchema<S>>>
				: K extends 'uniqueRow'
					? Exact<VC[K], UniqueRowConfigData<DataModelForSchema<S>>>
					: K extends 'uniqueColumn'
						? Exact<VC[K], UniqueColumnConfigData<DataModelForSchema<S>>>
						: K extends 'extensions'
							? readonly ExtensionFor<S>[]
							: K extends 'links'
								? [VC[K]] extends [undefined]
									? never // like the other keys: leave it out rather than pass undefined
									: unknown // checked by LinksParam
								: [RemovedConfigKey<K>] extends [never]
									? never
									: RemovedConfigKey<K>;
	  } & {
			[K in Exclude<keyof VC, AllowedVerifyConfigKeys>]: [RemovedConfigKey<K>] extends [never]
				? never
				: RemovedConfigKey<K>;
	  }
	: never;

// =============================================================================
// Write input types
// =============================================================================

/** The columns `rule` lists for table TN. */
export type ListedColumns<VC, Rule extends 'protectFromCaller' | 'lockAfterInsert', TN> =
	VC extends { [R in Rule]: infer C }
		? TN extends keyof C
			? C[TN] extends readonly (infer K)[]
				? K
				: never
			: never
		: never;

/** Columns of TN that callers can't pass. */
export type ProtectedKeysForTable<VC, TN> = ListedColumns<VC, 'protectFromCaller', TN>;

/** Columns of TN that can't change after insert. */
export type LockedKeysForTable<VC, TN> = ListedColumns<VC, 'lockAfterInsert', TN>;

/**
 * Stops TypeScript inferring a union of tables from a mismatched id, so an id
 * from another table is reported as the wrong id (the same trick as Convex's
 * own `ctx.db.patch`).
 */
export type NonUnion<T> = T extends never ? never : T;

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
export type ProtectedColumnBlocked = {
	readonly 'protectFromCaller: callers can\'t write this column, an extension does. To set it anyway, use ctx.dangerouslyInsert/Patch/Replace(..., { skip: ["protectFromCaller"] }).': never;
};
export type LockedColumnBlocked = {
	readonly 'lockAfterInsert: this column can\'t change after insert. To change it anyway, use ctx.dangerouslyPatch/Replace(..., { skip: ["lockAfterInsert"] }).': never;
};

type WriteOperation = 'insert' | 'patch' | 'replace';

/**
 * What a write accepts. `Skip` is the rules the write skips (the escape
 * hatches' `skip` option): a skipped rule's columns can be passed.
 *
 * - insert: protected columns are blocked and optional (an extension writes them).
 * - patch: protected and locked columns are blocked; everything is optional.
 * - replace: like insert, and locked columns are blocked and optional too (a
 *   replace keeps their stored value).
 * - with `extensions` skipped, no extension writes the protected columns, so
 *   they keep the schema's optionality (when `protectFromCaller` is skipped too;
 *   otherwise they stay blocked).
 *
 * On a union table a blocked column is blocked in every member, not only the
 * ones that have it, so a forwarded object can't carry it in through another
 * member.
 */
export type WriteInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
	Op extends WriteOperation,
	Skip extends RuleName = never,
> =
	DocFor<S, TN> extends infer Doc
		? Doc extends unknown
			? WriteInputFor<
					Doc,
					Op,
					ActiveProtected<VC, TN, Skip>,
					Exclude<ActiveLocked<VC, TN, Op, Skip>, ActiveProtected<VC, TN, Skip>>,
					| ('extensions' extends Skip ? never : ProtectedKeysForTable<VC, TN>)
					| (Op extends 'replace' ? LockedKeysForTable<VC, TN> : never)
				>
			: never
		: never;

/** Protected columns the write doesn't skip. */
type ActiveProtected<VC, TN, Skip> = 'protectFromCaller' extends Skip ? never : ProtectedKeysForTable<VC, TN>;

/** Locked columns the write doesn't skip. Insert sets them, so it never blocks them. */
type ActiveLocked<VC, TN, Op, Skip> = Op extends 'insert'
	? never
	: 'lockAfterInsert' extends Skip
		? never
		: LockedKeysForTable<VC, TN>;

/** Protected and Locked may name columns of other members of a union table: they're blocked here too. */
type WriteInputFor<Doc, Op, Protected extends PropertyKey, Locked extends PropertyKey, Optional extends PropertyKey> =
	Prettify<
		(Op extends 'patch'
			? Partial<Omit<Doc, Protected | Locked>>
			: MakeOptional<Omit<Doc, Protected | Locked>, Optional>) & {
			[K in Protected]?: ProtectedColumnBlocked;
		} & {
			[K in Locked]?: LockedColumnBlocked;
		}
	>;

export type InsertInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
	Skip extends RuleName = never,
> = WriteInput<S, VC, TN, 'insert', Skip>;

export type PatchInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
	Skip extends RuleName = never,
> = WriteInput<S, VC, TN, 'patch', Skip>;

export type ReplaceInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
	Skip extends RuleName = never,
> = WriteInput<S, VC, TN, 'replace', Skip>;

// =============================================================================
// Verified db (wrapDb)
// =============================================================================

/**
 * `ctx.db` after `wrapDb(ctx)`: reads are Convex's own; `insert`, `patch`,
 * `replace` and `delete` run the rules and are typed by them. Every write
 * takes the table name.
 */
export type VerifiedDatabaseWriter<S extends SchemaDefinition<GenericSchema, boolean>, VC> = Omit<
	GenericDatabaseWriter<DataModelForSchema<S>>,
	'insert' | 'patch' | 'replace' | 'delete'
> & {
	/**
	 * Inserts a document through the rules. `protectFromCaller` columns can't be
	 * passed: an extension writes them.
	 */
	insert<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		value: InsertInput<S, VC, TN>,
	): Promise<GenericId<TN>>;
	/**
	 * Patches a document through the rules. `protectFromCaller` and
	 * `lockAfterInsert` columns can't be passed.
	 */
	patch<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: PatchInput<S, VC, TN>,
	): Promise<void>;
	/**
	 * Replaces a document through the rules: plain columns you leave out are
	 * removed, `lockAfterInsert` columns keep their stored value.
	 * `protectFromCaller` and `lockAfterInsert` columns can't be passed.
	 */
	replace<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: ReplaceInput<S, VC, TN>,
	): Promise<void>;
	/**
	 * Deletes a document. Refused while rows point at it through a link. The id
	 * must belong to the named table.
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

/** `{ skip: [...] }`: the rules this write skips, by name. Every other rule still runs. */
export type SkipRulesOption<Skip extends readonly RuleName[] = readonly RuleName[]> = {
	skip: Skip;
};

/**
 * `{ skipAllRules: true }`: Convex's own write. convex-verify does nothing,
 * and the value is typed like Convex's. Triggers still run.
 */
export type SkipAllRulesOption = {
	skipAllRules: true;
};

/** The last argument of the escape hatches: which rules to skip. Required. */
export type DangerousWriteOptions = SkipRulesOption | SkipAllRulesOption;

/**
 * The escape hatches on a verified ctx. Each says which rules it skips:
 * `{ skip: ["lockAfterInsert"] }` skips only those, `{ skipAllRules: true }`
 * skips convex-verify entirely. They write through `ctx.db`, so Triggers still
 * run. Call them as methods of ctx (`ctx.dangerouslyPatch(...)`), not detached.
 */
export type VerifiedEscapeHatches<S extends SchemaDefinition<GenericSchema, boolean>, VC> = {
	/** Convex's own insert: every convex-verify rule skipped. Triggers still run. */
	dangerouslyInsert<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		value: WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>,
		options: SkipAllRulesOption,
	): Promise<GenericId<TN>>;
	/** Inserts through every rule except the ones in `skip`. */
	dangerouslyInsert<
		TN extends TableNamesInDataModel<DataModelForSchema<S>>,
		const Skip extends readonly RuleName[],
	>(
		tableName: TN,
		value: InsertInput<S, VC, TN, Skip[number]>,
		options: SkipRulesOption<Skip>,
	): Promise<GenericId<TN>>;
	/** Convex's own patch: every convex-verify rule skipped. Triggers still run. */
	dangerouslyPatch<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: Partial<DocumentByName<DataModelForSchema<S>, TN>>,
		options: SkipAllRulesOption,
	): Promise<void>;
	/** Patches through every rule except the ones in `skip`. */
	dangerouslyPatch<
		TN extends TableNamesInDataModel<DataModelForSchema<S>>,
		const Skip extends readonly RuleName[],
	>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: PatchInput<S, VC, TN, Skip[number]>,
		options: SkipRulesOption<Skip>,
	): Promise<void>;
	/**
	 * Convex's own replace: every convex-verify rule skipped, so every field you
	 * leave out is removed, locked ones included. Triggers still run.
	 */
	dangerouslyReplace<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: WithOptionalSystemFields<DocumentByName<DataModelForSchema<S>, TN>>,
		options: SkipAllRulesOption,
	): Promise<void>;
	/**
	 * Replaces through every rule except the ones in `skip`. A locked column
	 * you leave out keeps its stored value; with `lockAfterInsert` skipped, pass
	 * it as `undefined` to remove it.
	 */
	dangerouslyReplace<
		TN extends TableNamesInDataModel<DataModelForSchema<S>>,
		const Skip extends readonly RuleName[],
	>(
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: ReplaceInput<S, VC, TN, Skip[number]>,
		options: SkipRulesOption<Skip>,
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
// verify: checks without a write
// =============================================================================

/** A ctx that can read: a query's or a mutation's. */
export type ReaderCtx<DM extends GenericDataModel> = { db: GenericDatabaseReader<DM> };

/** A ctx dry runs accept: extensions need `auth` too. A query's or a mutation's. */
export type DryRunCtx<DM extends GenericDataModel> = { auth: Auth; db: GenericDatabaseReader<DM> };

/** A dry run's options: rules to leave out, as in the escape hatches. */
export type DryRunOptions<Skip extends readonly RuleName[] = readonly RuleName[]> = {
	skip?: Skip;
};

/**
 * `verify.uniqueColumn` / `verify.uniqueRow`: checks only that rule, on exactly
 * the values you pass, without writing. Extensions don't run, so pass values
 * the way they're stored (normalized). With an id, it checks a patch of that
 * row: the row doesn't conflict with itself.
 */
export type UniqueCheckFn<
	S extends SchemaDefinition<GenericSchema, boolean>,
	E extends UniqueColumnErrorData | UniqueRowErrorData,
> = {
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		ctx: ReaderCtx<DataModelForSchema<S>>,
		tableName: TN,
		data: Partial<DocFor<S, TN>>,
	): Promise<CheckResult<E | IdTableMismatchErrorData>>;
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		ctx: ReaderCtx<DataModelForSchema<S>>,
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		data: Partial<DocFor<S, TN>>,
	): Promise<CheckResult<E | IdTableMismatchErrorData>>;
};

type DM_<S extends SchemaDefinition<GenericSchema, boolean>> = DataModelForSchema<S>;

/**
 * The dry runs: everything `ctx.db.insert` / `patch` / `replace` / `delete`
 * would run, without writing. They return every error instead of throwing the
 * first, and work in a query or a mutation.
 */
export type DryRunFns<S extends SchemaDefinition<GenericSchema, boolean>, VC> = {
	/** Everything `ctx.db.insert` would run, without writing. */
	dryRunInsert<
		TN extends TableNamesInDataModel<DM_<S>>,
		const Skip extends readonly RuleName[] = readonly [],
	>(
		ctx: DryRunCtx<DM_<S>>,
		tableName: TN,
		value: InsertInput<S, VC, TN, Skip[number]>,
		options?: DryRunOptions<Skip>,
	): Promise<DryRunResult<DocFor<S, TN>>>;
	/** Everything `ctx.db.patch` would run, without writing. */
	dryRunPatch<
		TN extends TableNamesInDataModel<DM_<S>>,
		const Skip extends readonly RuleName[] = readonly [],
	>(
		ctx: DryRunCtx<DM_<S>>,
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: PatchInput<S, VC, TN, Skip[number]>,
		options?: DryRunOptions<Skip>,
	): Promise<DryRunResult<Partial<DocFor<S, TN>>>>;
	/** Everything `ctx.db.replace` would run, without writing. */
	dryRunReplace<
		TN extends TableNamesInDataModel<DM_<S>>,
		const Skip extends readonly RuleName[] = readonly [],
	>(
		ctx: DryRunCtx<DM_<S>>,
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		value: ReplaceInput<S, VC, TN, Skip[number]>,
		options?: DryRunOptions<Skip>,
	): Promise<DryRunResult<DocFor<S, TN>>>;
	/** Whether `ctx.db.delete` would pass: no row points at this one through a link. */
	dryRunDelete<TN extends TableNamesInDataModel<DM_<S>>>(
		ctx: ReaderCtx<DM_<S>>,
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
	): Promise<CheckResult>;
};

type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false;

export type VerifyRegistry<S extends SchemaDefinition<GenericSchema, boolean>, VC> = Prettify<
	DryRunFns<S, VC> & {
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
	} & (HasKey<VC, 'uniqueColumn'> extends true
			? { uniqueColumn: UniqueCheckFn<S, UniqueColumnErrorData> }
			: {}) &
		(HasKey<VC, 'uniqueRow'> extends true ? { uniqueRow: UniqueCheckFn<S, UniqueRowErrorData> } : {}) &
		(VC extends { links: readonly unknown[] }
			? {
					/**
					 * Lists rows whose link column points at a row that doesn't exist,
					 * for rows written without convex-verify. Read-only, and paginated
					 * like Convex's `.paginate()`, so call it once per Convex function.
					 */
					findBrokenLinks: FindBrokenLinksFn<S, VC>;
				}
			: {})
>;
