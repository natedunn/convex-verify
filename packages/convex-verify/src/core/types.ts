import {
	Auth,
	DataModelFromSchemaDefinition,
	DocumentByName,
	GenericDatabaseReader,
	GenericDocument,
	GenericMutationCtx,
	GenericSchema,
	Indexes,
	NamedTableInfo,
	SchemaDefinition,
	TableNamesInDataModel,
	WithoutSystemFields,
} from 'convex/server';
import { GenericId } from 'convex/values';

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
// OnFail Types
// =============================================================================

export type OnFailArgs<D extends GenericDocument> = {
	uniqueColumn?: {
		conflictingColumn: keyof D;
		existingData: D;
	};
	uniqueRow?: {
		existingData: D | null;
	};
};

export type OnFailCallback<D extends GenericDocument> = (args: OnFailArgs<D>) => void;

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
 * The rule for one column.
 *
 * - `value`: the column's value. On insert it's used when the caller leaves the
 *   column out.
 * - `managedByConfigOnly: true`: the caller can never pass the column; `value`
 *   is written on insert and again on every patch. Needs a `value`.
 * - `frozen: true`: nobody can change the column after insert. It always wins,
 *   so `managedByConfigOnly` + `frozen` is written once, at insert.
 *
 * `dangerouslyInsert()` and `dangerouslyPatch()` lift `managedByConfigOnly` and
 * `frozen`: they write exactly what you pass.
 */
export type ColumnRule<DM extends DMGeneric, V> = {
	value?: ColumnValue<DM, V>;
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

export type IndexConfigBaseOptions = {
	identifiers?: string[];
};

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

export type IndexConfigEntry<
	DM extends DMGeneric,
	K extends keyof DM,
	Options extends IndexConfigBaseOptions = IndexConfigBaseOptions,
	IndexName extends PropertyKey = UserIndexName<DM, K>,
> =
	| IndexName
	| ({
			index: IndexName;
			identifiers?: (keyof NamedTableInfo<DM, K>['document'])[];
	  } & Omit<Options, 'identifiers'>);

export type NormalizedIndexConfig<Options extends IndexConfigBaseOptions = IndexConfigBaseOptions> =
	{
		index: string;
		identifiers: string[];
	} & Omit<Options, 'identifiers'>;

export function normalizeIndexConfigEntry<
	Options extends IndexConfigBaseOptions = IndexConfigBaseOptions,
>(
	entry: string | ({ index: string; identifiers?: string[] } & Omit<Options, 'identifiers'>),
	defaultIdentifiers: string[] = ['_id']
): NormalizedIndexConfig<Options> {
	if (typeof entry === 'string') {
		return {
			index: entry,
			identifiers: defaultIdentifiers,
		} as NormalizedIndexConfig<Options>;
	}

	const { index, identifiers, ...rest } = entry;
	return {
		index: String(index),
		identifiers: identifiers?.map(String) ?? defaultIdentifiers,
		...rest,
	} as NormalizedIndexConfig<Options>;
}

// =============================================================================
// UniqueRow Config Types
// =============================================================================

export type UniqueRowConfigOptions = IndexConfigBaseOptions & {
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

export type UniqueColumnConfigOptions = IndexConfigBaseOptions;

/** `uniqueColumn` takes one-field indexes; use `uniqueRow` for a combination of fields. */
export type UniqueColumnConfigEntry<DM extends DMGeneric, K extends keyof DM> = IndexConfigEntry<
	DM,
	K,
	UniqueColumnConfigOptions,
	SingleFieldIndexName<DM, K>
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

type AllowedVerifyConfigKeys = 'columns' | 'uniqueRow' | 'uniqueColumn' | 'extensions';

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

export type ValidateColumnsInput<S extends SchemaDefinition<GenericSchema, boolean>, C> = Exact<
	C,
	ColumnsConfigData<DataModelForSchema<S>>
> &
	CheckColumnRules<C>;

export type ValidateVerifyConfig<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
> = VC extends object
	? {
			[K in keyof VC]: K extends 'columns'
				? ValidateColumnsInput<S, VC[K]>
				: K extends 'uniqueRow'
					? Exact<VC[K], UniqueRowConfigData<DataModelForSchema<S>>>
					: K extends 'uniqueColumn'
						? Exact<VC[K], UniqueColumnConfigData<DataModelForSchema<S>>>
						: K extends 'extensions'
							? VC[K]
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

/** Columns of `TN` that can't change after insert: never in patch input. */
export type FrozenKeysForTable<VC, TN> = KeysWhere<ColumnRulesForTable<VC, TN>, { frozen: true }>;

type DocFor<
	S extends SchemaDefinition<GenericSchema, boolean>,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> = WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>;

/** What `insert` accepts: no managed columns, and columns with a value are optional. */
export type InsertInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> = MakeOptional<
	Omit<DocFor<S, TN>, ManagedKeysForTable<VC, TN> & keyof DocFor<S, TN>>,
	ValueKeysForTable<VC, TN> & keyof DocFor<S, TN>
>;

/** What `patch` accepts: no managed or frozen columns. */
export type PatchInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> = Partial<
	Omit<
		DocFor<S, TN>,
		(ManagedKeysForTable<VC, TN> | FrozenKeysForTable<VC, TN>) & keyof DocFor<S, TN>
	>
>;

/** What `dangerouslyInsert` accepts: any column; columns with a value are optional. */
export type DangerousInsertInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	VC,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> = MakeOptional<DocFor<S, TN>, ValueKeysForTable<VC, TN> & keyof DocFor<S, TN>>;

/** What `dangerouslyPatch` accepts: any column. */
export type DangerousPatchInput<
	S extends SchemaDefinition<GenericSchema, boolean>,
	TN extends TableNamesInDataModel<DataModelForSchema<S>>,
> = Partial<DocFor<S, TN>>;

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
	onFail?: OnFailCallback<DocumentByName<DataModelForSchema<S>, TN>>;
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
	onFail?: OnFailCallback<DocumentByName<DataModelForSchema<S>, TN>>;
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
		input: VerifyInsertInput<S, TN, InsertInput<S, VC, TN>>,
	): Promise<WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>>;
	<TN extends TableNamesInDataModel<DataModelForSchema<S>>>(
		input: VerifyPatchInput<S, TN, PatchInput<S, VC, TN>>,
	): Promise<Partial<WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>>>;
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
> = Prettify<{
	[K in BuiltinConfigKey as HasKey<VC, K> extends true ? K : never]: VerifyFnForKey<S, VC, K>;
}>;

export type ConfigRegistry<VC> = Prettify<{
	[K in BuiltinConfigKey as HasKey<VC, K> extends true ? K : never]: K extends keyof VC ? VC[K] : never;
}>;
