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
/** Every column of every member of a union table (distributive, like `ColumnName` in types.ts). */
type Cols<DM extends GenericDataModel, T extends Tables<DM>> =
	Row<DM, T> extends infer R ? (R extends unknown ? keyof R & string : never) : never;
/** The type of column K: a union over the members of a union table that have it. */
type ColValue<DM extends GenericDataModel, T extends Tables<DM>, K> =
	Row<DM, T> extends infer R ? (R extends unknown ? (K extends keyof R ? R[K] : never) : never) : never;
/** `true` for `any` (a `v.any()` column), which would pass every other check. */
type IsAny<V> = 0 extends 1 & V ? true : false;

/**
 * A config mistake: TypeScript shows the message in the error. An object type
 * on purpose. A string would collapse to `never` against the value you wrote.
 */
export type ConfigError<Message extends string> = { readonly 'convex-verify': Message };

/**
 * `true` when V is exactly an id of table F, optional or nullable. Arrays of
 * ids are not, nor is `v.any()`. On a union table V is the column's type in
 * every member that has it, so each of them must hold an id of F.
 */
type IsIdOf<V, F extends string> = IsAny<V> extends true
	? false
	: [NonNullable<V>] extends [GenericId<F>]
		? [GenericId<F>] extends [NonNullable<V>]
			? true
			: false
		: false;

/** Columns of `to` that can link to `from`: a `v.id(from)`, optional or not. */
export type LinkColumns<DM extends GenericDataModel, F extends Tables<DM>, T extends Tables<DM>> = {
	[K in Cols<DM, T>]-?: IsIdOf<ColValue<DM, T, K>, F> extends true ? K : never;
}[Cols<DM, T>];

/** Names of the `to` table's indexes whose first field is C. */
type IndexStartingWith<DM extends GenericDataModel, T extends Tables<DM>, C> = {
	[I in keyof DM[T]["indexes"]]: DM[T]["indexes"][I] extends readonly [C, ...unknown[]] ? I : never;
}[keyof DM[T]["indexes"]];

/** `true` when V is an array of ids of table F. */
type IsIdArrayOf<V, F extends string> = IsAny<V> extends true
	? false
	: [NonNullable<V>] extends [readonly GenericId<F>[]]
		? true
		: false;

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
};

// ─── Config checks (type level) ──────────────────────────────────────────────
// Each check replaces a wrong value with a message. It has to be an object type:
// a string would collapse to `never` against the value you wrote.

type LinkKey = 'from' | 'to' | 'linkColumn';

type CheckLink<DM extends GenericDataModel, E> = E extends {
	from: infer F extends Tables<DM>;
	to: infer T extends Tables<DM>;
	linkColumn: infer C extends string;
}
	? {
			[P in keyof E]: P extends "linkColumn"
				? CheckLinkColumn<DM, F, T, C>
				: P extends "onDelete"
					? ConfigError<`onDelete was removed in 3.0: every link refuses a delete while rows point at the row. Remove it, and delete or relink those rows in your mutation first`>
					: P extends LinkKey
						? E[P]
						: ConfigError<`"${P & string}" isn't an option of a link`>;
		}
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
		[K in Cols<DM, T>]-?: IsAny<ColValue<DM, T, K>> extends true
			? never
			: [NonNullable<ColValue<DM, T, K>>] extends [GenericId<string>]
				? [IndexStartingWith<DM, T, K>] extends [never]
					? never
					: K
				: never;
	}[Cols<DM, T>] extends infer R
		? [R] extends [never]
			? C
			: R
		: never;

type CheckLinkColumn<DM extends GenericDataModel, F extends Tables<DM>, T extends Tables<DM>, C extends string> =
	IsIdOf<ColValue<DM, T, C>, F> extends true
		? [IndexStartingWith<DM, T, C>] extends [never]
			? ConfigError<`"${C}" needs an index on "${T}" that starts with it, e.g. .index("by_${C}", ["${C}"])`>
			: C
		: [C extends Cols<DM, T> ? IsIdArrayOf<ColValue<DM, T, C>, F> : false] extends [true]
			? ConfigError<`"${C}" is an array of ids. Convex can't index into arrays, so links can't use it. Use a join table with one id per row instead.`>
			: ConfigError<`"${C}" isn't a v.id("${F}") column on "${T}". Columns that can link to ${F}: ${[LinkColumns<DM, F, T>] extends [never] ? "none" : LinkColumns<DM, F, T>}`>;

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
	};
}[Tables<DM>];

/**
 * Checks the links you wrote. While the editor is asking for suggestions, L is
 * still the loose shape: then skip the checks and answer with SuggestLink.
 */
export type CheckLinks<DM extends GenericDataModel, L extends readonly unknown[]> = { [K in keyof L]: CheckLink<DM, L[K]> };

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

/** Tables that hold a link column. */
export type LinkedTables<VC> = LinksOf<VC>[number] extends infer E
	? E extends { to: infer T extends string }
		? T
		: never
	: never;
