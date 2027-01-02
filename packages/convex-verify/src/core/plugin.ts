/**
 * Extensions: your own code in the write pipeline. They're the only place
 * convex-verify writes data: an extension gets the row about to be written
 * and returns it, changed or not (normalize an email, set `updatedAt`, set
 * the signed-in author). Throw a `ConvexError` to refuse the write.
 *
 * An extension changes only the row being written. Its `ctx.db` can only
 * read: to write other rows, use a Trigger.
 */
import {
	DataModelFromSchemaDefinition,
	DocumentByName,
	GenericSchema,
	SchemaDefinition,
	TableNamesInDataModel,
	WithoutSystemFields,
} from "convex/server";
import { GenericId } from "convex/values";

import type { DMGeneric, ExtensionCtx } from "./types";

type MaybePromise<T> = T | Promise<T>;

export type InsertExtensionContext<
	TN extends string = string,
	DM extends DMGeneric = DMGeneric,
	S extends SchemaDefinition<GenericSchema, boolean> = SchemaDefinition<GenericSchema, boolean>,
> = {
	ctx: ExtensionCtx<DM>;
	tableName: TN;
	operation: "insert";
	schema: S;
	patchId?: undefined;
	/** Only on patch and replace: an insert has no stored row. */
	getStoredDocument?: undefined;
};

/**
 * The written row as stored before this write. Reads it on the first call
 * only, and every extension of the write shares that read. It's frozen, all
 * the way down: to build on it, spread it (`{ ...stored, title }`). Throws a
 * `ConvexError` with code `DOCUMENT_NOT_FOUND_ERROR` if the row doesn't exist.
 */
type GetStoredDocument<TN extends string, DM extends DMGeneric> = () => Promise<
	Readonly<TN extends TableNamesInDataModel<DM> ? DocumentByName<DM, TN> : Record<string, unknown>>
>;

export type PatchExtensionContext<
	TN extends string = string,
	DM extends DMGeneric = DMGeneric,
	S extends SchemaDefinition<GenericSchema, boolean> = SchemaDefinition<GenericSchema, boolean>,
> = {
	ctx: ExtensionCtx<DM>;
	tableName: TN;
	operation: "patch";
	patchId: GenericId<TN>;
	/** The row as stored before this patch. `data` holds only the changed fields. */
	getStoredDocument: GetStoredDocument<TN, DM>;
	schema: S;
};

/**
 * A replace writes a whole document over an existing one, so `data` is a full
 * document (locked columns already carried over) and `patchId` is the
 * replaced document's id.
 */
export type ReplaceExtensionContext<
	TN extends string = string,
	DM extends DMGeneric = DMGeneric,
	S extends SchemaDefinition<GenericSchema, boolean> = SchemaDefinition<GenericSchema, boolean>,
> = {
	ctx: ExtensionCtx<DM>;
	tableName: TN;
	operation: "replace";
	patchId: GenericId<TN>;
	/** The row as stored before this replace (already loaded, so no extra read). */
	getStoredDocument: GetStoredDocument<TN, DM>;
	schema: S;
};

export type ExtensionContext<
	TN extends string = string,
	DM extends DMGeneric = DMGeneric,
	S extends SchemaDefinition<GenericSchema, boolean> = SchemaDefinition<GenericSchema, boolean>,
> =
	| InsertExtensionContext<TN, DM, S>
	| PatchExtensionContext<TN, DM, S>
	| ReplaceExtensionContext<TN, DM, S>;

export type ExtensionInput<TData = unknown, TContext = ExtensionContext> = TContext & {
	data: TData;
};

type ExtensionInputBase = {
	data: unknown;
};

type DataModelForSchema<S extends SchemaDefinition<GenericSchema, boolean>> =
	DataModelFromSchemaDefinition<S>;

/** What an extension made with `createExtension(schema, fn)` gets: one member per table and operation. */
export type ExtensionInputForSchema<S extends SchemaDefinition<GenericSchema, boolean>> = {
	[TN in TableNamesInDataModel<DataModelForSchema<S>>]:
		| ExtensionInput<
				WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>,
				InsertExtensionContext<TN, DataModelForSchema<S>, S>
		  >
		| ExtensionInput<
				Partial<WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>>,
				PatchExtensionContext<TN, DataModelForSchema<S>, S>
		  >
		| ExtensionInput<
				WithoutSystemFields<DocumentByName<DataModelForSchema<S>, TN>>,
				ReplaceExtensionContext<TN, DataModelForSchema<S>, S>
		  >;
}[TableNamesInDataModel<DataModelForSchema<S>>];

/** An extension's function: gets the row about to be written, returns the row to write. */
export type ExtensionFn<TInput extends ExtensionInputBase = ExtensionInput> = (
	input: TInput,
) => MaybePromise<TInput["data"]>;

/** An entry of `extensions`, made with `createExtension`. */
export type Extension<TInput extends ExtensionInputBase = ExtensionInput> = {
	readonly _type: "extension";
	verify(input: TInput): MaybePromise<TInput["data"]>;
};

export function createExtension<const S extends SchemaDefinition<GenericSchema, boolean>>(
	schema: S,
	fn: ExtensionFn<ExtensionInputForSchema<S>>,
): Extension<ExtensionInputForSchema<S>>;
export function createExtension(fn: ExtensionFn): Extension;
export function createExtension(
	schemaOrFn: SchemaDefinition<GenericSchema, boolean> | ((input: any) => MaybePromise<any>),
	fn?: (input: any) => MaybePromise<any>,
): Extension {
	const run = typeof fn === "function" ? fn : (schemaOrFn as (input: any) => MaybePromise<any>);
	return {
		_type: "extension",
		verify: (input) => run(input),
	};
}

/** Runs the extensions in order: each gets the previous one's data. */
export async function runExtensions<TInput extends ExtensionInputBase>(
	extensions: readonly Extension<any>[],
	input: TInput,
): Promise<TInput["data"]> {
	let data: unknown = input.data;
	for (const extension of extensions) {
		data = await extension.verify({ ...input, data });
	}
	return data as TInput["data"];
}
