/**
 * Types for the `links` option.
 *
 * Speed matters here: a config can have hundreds of links on a schema with
 * hundreds of tables. So links are matched against one flat shape, the exact
 * rules are checked per link you wrote, and the editor's suggestions come from
 * a separate shape. `scripts/type-benchmark.mjs` measures it.
 */
import type {
	DocumentByName,
	GenericDataModel,
	TableNamesInDataModel,
	WithoutSystemFields,
} from 'convex/server';
import type { GenericId } from 'convex/values';

// ─── Helpers ─────────────────────────────────────────────────────────────────

type Tables<DM extends GenericDataModel> = TableNamesInDataModel<DM> & string;
type Row<DM extends GenericDataModel, T extends Tables<DM>> = WithoutSystemFields<
	DocumentByName<DM, T>
>;
type Cols<DM extends GenericDataModel, T extends Tables<DM>> = keyof Row<DM, T> & string;

export type DocumentOfTable<DM extends GenericDataModel, T> = DocumentByName<DM, T & Tables<DM>>;

/**
 * A config mistake: TypeScript shows the message in the error. An object type
 * on purpose. A string would collapse to `never` against the value you wrote.
 */
export type ConfigError<Message extends string> = { readonly 'convex-verify': Message };

/** `true` when V is exactly an id of table F, optional or nullable. Arrays of ids are not. */
type IsIdOf<V, F extends string> = [NonNullable<V>] extends [GenericId<F>]
	? [GenericId<F>] extends [NonNullable<V>]
		? true
		: false
	: false;

/** Columns of `to` that can link to `from`: a `v.id(from)`, optional or not. */
export type LinkColumns<DM extends GenericDataModel, F extends Tables<DM>, T extends Tables<DM>> = {
	[K in Cols<DM, T>]-?: IsIdOf<Row<DM, T>[K], F> extends true ? K : never;
}[Cols<DM, T>];

/** Names of the `to` table's indexes whose first field is C. */
type IndexStartingWith<DM extends GenericDataModel, T extends Tables<DM>, C> = {
	[I in keyof DM[T]["indexes"]]: DM[T]["indexes"][I] extends readonly [C, ...unknown[]] ? I : never;
}[keyof DM[T]["indexes"]];

/** `true` when V is an array of ids of table F. */
type IsIdArrayOf<V, F extends string> = [NonNullable<V>] extends [readonly GenericId<F>[]] ? true : false;

/** Every column name in the schema, as one flat list. */
type AnyColumn<DM extends GenericDataModel> = { [T in Tables<DM>]: Cols<DM, T> }[Tables<DM>];

/**
 * What a link is matched against while TypeScript infers it. Deliberately
 * loose and flat: matching each link against a union of every table is links x
 * tables, and a name that isn't in the schema would fail here with the whole
 * schema in the error. `CheckLink` checks the names and says what's wrong; the
 * editor's suggestions come from `SuggestLink`.
 */
export type AnyLink = {
	from: string;
	to: string;
	linkColumn: string;
	copy?: { [fromColumn: string]: string };
	onDelete?: string | { set: { [toColumn: string]: unknown } };
	maxDependents?: number;
};

/**
 * `Map[Key]`, or `never` when it isn't there. Not `Key extends keyof Map`: the
 * map below renames its keys with `as`, and TypeScript works out `keyof` for
 * it again on every use, so a lookup per link would cost links x links.
 */
type Lookup<Map, Key extends string> = Map extends { [K in Key]: infer Value } ? Value : never;

/** The links into each table, grouped in one pass over the config. */
type LinksByTable<L extends readonly unknown[]> = {
	[E in L[number] as E extends { to: infer T extends string } ? T : never]: E;
};

/** The columns a link copies into. */
type CopiedInto<E> = E extends { copy: infer C } ? Exclude<C[keyof C], undefined> & string : never;

/** Copy columns links in L write on table T. */
export type CopyColumns<L extends readonly unknown[], T> = T extends string
	? CopiedInto<Lookup<LinksByTable<L>, T>>
	: never;

/** Source columns of CP that are copied into column D. */
type SourcesOf<CP, D> = { [S in keyof CP]: CP[S] extends D ? S : never }[keyof CP];

// ─── Config checks (type level) ──────────────────────────────────────────────
// Each check replaces a wrong value with a message. It has to be an object type:
// a string would collapse to `never` against the value you wrote.

type LinkKey = 'from' | 'to' | 'linkColumn' | 'copy' | 'onDelete' | 'maxDependents';

type CheckLink<DM extends GenericDataModel, E, L extends readonly unknown[]> = E extends {
	from: infer F extends Tables<DM>;
	to: infer T extends Tables<DM>;
	linkColumn: infer C extends string;
}
	? {
			[P in keyof E]: P extends "linkColumn"
				? CheckLinkColumn<DM, F, T, C>
				: P extends "copy"
					? CheckCopy<DM, E[P], F, T, C, L>
					: P extends "onDelete"
						? CheckOnDelete<DM, E[P], F, T, C, E>
						: P extends LinkKey
							? E[P]
							: ConfigError<`"${P & string}" isn't an option of a link`>;
		} & (E extends { onDelete: unknown }
			? unknown
			: { onDelete: '"cascade", "block" or { set: { ... } }: every link needs an onDelete' })
	: {
			[P in keyof E]: P extends "from" | "to"
				? E[P] extends Tables<DM>
					? E[P]
					: ConfigError<`"${E[P] & string}" isn't a table in the schema`>
				: E[P];
		};

/**
 * Columns of `to` that hold a single id of any table and start an index: the
 * possible link columns, worked out from `to` alone (cheap). Falls back to C
 * when there are none, so the editor never gets an empty list.
 */
type AnyIdColumns<DM extends GenericDataModel, T extends Tables<DM>, C> =
	{
		[K in Cols<DM, T>]-?: [NonNullable<Row<DM, T>[K]>] extends [GenericId<string>]
			? [IndexStartingWith<DM, T, K>] extends [never]
				? never
				: K
			: never;
	}[Cols<DM, T>] extends infer R
		? [R] extends [never]
			? C
			: R
		: never;

/** Columns of `to` that aren't ids: where a copy can go, worked out from `to` alone. */
type NonIdColumns<DM extends GenericDataModel, T extends Tables<DM>, C> =
	{
		[K in Cols<DM, T>]-?: [NonNullable<Row<DM, T>[K]>] extends [GenericId<string> | readonly GenericId<string>[]] ? never : K;
	}[Cols<DM, T>] extends infer R
		? [R] extends [never]
			? C
			: R
		: never;

type CheckLinkColumn<DM extends GenericDataModel, F extends Tables<DM>, T extends Tables<DM>, C extends string> =
	IsIdOf<Row<DM, T>[C & Cols<DM, T>], F> extends true
		? [IndexStartingWith<DM, T, C>] extends [never]
			? ConfigError<`"${C}" needs an index on "${T}" that starts with it, e.g. .index("by_${C}", ["${C}"])`>
			: C
		: [C extends Cols<DM, T> ? IsIdArrayOf<Row<DM, T>[C], F> : false] extends [true]
			? ConfigError<`"${C}" is an array of ids. Convex can't index into arrays, so links can't use it. Use a join table with one id per row instead.`>
			: ConfigError<`"${C}" isn't a v.id("${F}") column on "${T}". Columns that can link to ${F}: ${[LinkColumns<DM, F, T>] extends [never] ? "none" : LinkColumns<DM, F, T>}`>;

/** True when a link column can be left empty: optional, or nullable. */
type CanBeEmpty<V> = undefined extends V ? true : null extends V ? true : false;

/**
 * A message when the copy column CP[S] is already taken, or `null`. Siblings
 * are all the links into the same table, this one included.
 */
type CopyConflict<CP, S extends keyof CP, T extends string, C extends string, Siblings> =
	CP[S] extends (Siblings extends { linkColumn: infer LC } ? LC : never)
		? ConfigError<`"${CP[S] & string}" is a link column on "${T}", so it can't also be a copy`>
		: [SourcesOf<CP, CP[S]>] extends [S]
			? CP[S] extends CopiedInto<Exclude<Siblings, { linkColumn: C }>>
				? ConfigError<`"${CP[S] & string}" is already a copy in another link to "${T}". Give each copy its own column.`>
				: null
			: ConfigError<`"${CP[S] & string}" is the copy of two columns. Give each copy its own column.`>;

type CheckCopy<
	DM extends GenericDataModel,
	CP,
	F extends Tables<DM>,
	T extends Tables<DM>,
	C extends string,
	L extends readonly unknown[],
> = {
	[S in keyof CP]: S extends CopyColumns<L, F>
		? ConfigError<`"${S & string}" is itself a copy on "${F}". Copy it from its original table instead, or read it through the link at query time.`>
		: S extends Cols<DM, F>
			? CP[S] extends Cols<DM, T>
				? CheckCopyColumn<DM, CP, S, F, T, C, L>
				: ConfigError<`"${CP[S] & string}" isn't a column on "${T}"`>
			: ConfigError<`"${S & string}" isn't a column on "${F}"`>;
};

type CheckCopyColumn<
	DM extends GenericDataModel,
	CP,
	S extends keyof CP,
	F extends Tables<DM>,
	T extends Tables<DM>,
	C extends string,
	L extends readonly unknown[],
> = [Row<DM, F>[S & Cols<DM, F>]] extends [Row<DM, T>[CP[S] & Cols<DM, T>]]
	? CopyConflict<CP, S, T, C, Lookup<LinksByTable<L>, T>> extends infer Conflict extends object
		? Conflict
		: CanBeEmpty<Row<DM, T>[C & Cols<DM, T>]> extends true
			? undefined extends Row<DM, T>[CP[S] & Cols<DM, T>]
				? CP[S]
				: ConfigError<`"${CP[S] & string}" must be optional, because the link column "${C}" can be empty`>
			: CP[S]
	: ConfigError<`"${CP[S] & string}" can't hold a copy of ${F}.${S & string}: their types don't match`>;

type CheckOnDelete<DM extends GenericDataModel, OD, F extends Tables<DM>, T extends Tables<DM>, C extends string, E> = OD extends {
	set: infer St;
}
	? undefined extends Row<DM, T>[C & Cols<DM, T>]
		? {
				set: {
					[K in keyof St]: K extends CopiedInto<E>
						? St[K] extends Row<DM, T>[K & Cols<DM, T>]
							? St[K]
							: ConfigError<`this value doesn't fit "${K & string}": its type is different`>
						: ConfigError<`"${K & string}" isn't one of this link's copy columns. "set" can only set: ${CopiedInto<E> & string}`>;
				} & {
					// Every copy is listed, so nothing is emptied or kept without the config saying so.
					[K in Exclude<CopiedInto<E>, keyof St>]: ConfigError<`"set" must list every copy. Say what "${K}" holds after the delete: a value, or undefined to empty it`>;
				};
			}
		: ConfigError<`onDelete "set" clears "${C}", so it must be optional: v.optional(v.id("${F}")). Otherwise use "cascade" or "block".`>
	: OD extends "cascade" | "block"
		? OD
		: ConfigError<`onDelete is "cascade", "block" or { set: { ... } }`>;

/**
 * Every column name in the schema as a possible copy source, for suggestions.
 * Built once and shared by every table: when each table had its own, every
 * link in the config built a type with one key per column in the schema, and
 * suggestions in a 600-link config took about twice as long.
 */
type CopySourceKeys<DM extends GenericDataModel> = { [S in AnyColumn<DM>]?: string };

/**
 * What the editor suggests: one member per `to` table. TypeScript only reads
 * the member for the `to` you picked, so the cost doesn't grow with the
 * number of tables.
 */
type SuggestLink<DM extends GenericDataModel> = {
	[T in Tables<DM>]: {
		/** The table the link points at. */
		from: Tables<DM>;
		/** The table that holds the link column. */
		to: T;
		/** The column on `to` that holds the id of a `from` row. */
		linkColumn: AnyIdColumns<DM, T, Cols<DM, T>>;
		/**
		 * `{ fromColumn: toColumn }`. A copy always holds the linked row's current
		 * value: it's filled on insert, rewritten when the source changes, and
		 * emptied when `linkColumn` is emptied. Copy columns can't be written
		 * directly. For a value that should stay put (say, the author's name when
		 * the post was written), use a normal column that isn't listed here.
		 */
		copy?: CopySourceKeys<DM> | { [fromColumn: string]: NonIdColumns<DM, T, Cols<DM, T>> };
		/**
		 * What happens to the `to` rows when their `from` row is deleted:
		 * `"cascade"` deletes them too, and their own links run next; `"block"`
		 * refuses the delete while any exist; `{ set: { ... } }` keeps them, empties
		 * `linkColumn`, and gives each copy the value you list: every copy must be
		 * listed, with `undefined` to empty it.
		 */
		onDelete: "cascade" | "block" | { set: { [D in Cols<DM, T>]?: unknown } };
		/** Refuse a change that reaches more than this many `to` rows through this link. */
		maxDependents?: number;
	};
}[Tables<DM>];

/**
 * Checks the links you wrote. While the editor is asking for suggestions, L is
 * still the loose shape: then skip the checks and answer with SuggestLink.
 */
export type CheckLinks<DM extends GenericDataModel, L extends readonly unknown[]> = { [K in keyof L]: CheckLink<DM, L[K], L> };

/**
 * The type of the `links` option. While the editor is asking for
 * suggestions, L is still the loose shape: answer with SuggestLink right
 * away, before comparing anything (comparing two unions of every table is
 * what's slow). Otherwise: your links if they pass, or the messages.
 */
export type LinksParam<DM extends GenericDataModel, L extends readonly unknown[]> = readonly AnyLink[] extends L
	? readonly SuggestLink<DM>[]
	: L extends CheckLinks<DM, L>
		? L
		: NoInfer<CheckLinks<DM, L>>;


// ─── What the rest of the config and the write types read ────────────────────

/** The links of a config, or none. */
type LinksOf<VC> = VC extends { links: infer L extends readonly unknown[] } ? L : readonly [];

/** Copy columns of table TN: only links write them. */
export type CopyKeysForTable<VC, TN> = CopyColumns<LinksOf<VC>, TN>;

/** Tables that hold a link column. */
export type LinkedTables<VC> = LinksOf<VC>[number] extends infer E
	? E extends { to: infer T extends string }
		? T
		: never
	: never;
