import {
	DataModelFromSchemaDefinition,
	DocumentByName,
	GenericSchema,
	SchemaDefinition,
	TableNamesInDataModel,
	WithoutSystemFields,
} from 'convex/server';
import { ConvexError } from 'convex/values';

import {
	constructColumnData,
	constructIndexData,
	readFieldPath,
	topLevelField,
} from '../utils/helpers';
import {
	DataModelForSchema,
	DefaultValuesConfigInput,
	DefaultValuesVerifyFn,
	ProtectedColumnsConfigData,
	ProtectedColumnsVerifyFn,
	UniqueColumnConfigData,
	UniqueColumnConfigOptions,
	UniqueVerifyFn,
	UniqueRowConfigData,
	UniqueRowConfigOptions,
} from './types';

type ProtectedColumnsLike = Record<string, readonly PropertyKey[] | undefined>;

export const stripProtectedPatchColumns = <T extends Record<string, any>>(
	protectedColumns: ProtectedColumnsLike,
	tableName: string,
	data: T,
) => {
	const protectedKeys = protectedColumns[tableName] ?? [];

	if (protectedKeys.length === 0) {
		return {
			filteredData: data,
			removedColumns: [] as string[],
		};
	}

	const protectedKeyStrings = protectedKeys.map(String);
	const protectedKeySet = new Set(protectedKeyStrings);
	const removedColumns = protectedKeyStrings.filter((key) => key in data);
	if (removedColumns.length === 0) {
		return {
			filteredData: data,
			removedColumns,
		};
	}

	const filteredData = Object.fromEntries(
			Object.entries(data).filter(([key]) => !protectedKeySet.has(key)),
	) as T;

	return {
		filteredData,
		removedColumns,
	};
};

export const buildDefaultValuesVerifier = <
	S extends SchemaDefinition<GenericSchema, boolean>,
	const C extends DefaultValuesConfigInput<DataModelForSchema<S>>,
>(
	config: C,
) => {
	const verify: DefaultValuesVerifyFn<S, { defaultValues: C }> = (async (...args: any[]) => {
		const input =
			args.length === 2
				? {
						tableName: args[0],
						operation: 'insert' as const,
						data: args[1],
					}
				: args[0];

		if (input.operation === 'patch') {
			return input.data;
		}

		const resolvedConfig = (
			typeof config === 'function' ? await config() : config
		) as Record<string, Record<string, unknown> | undefined>;
		const defaults = resolvedConfig[input.tableName] ?? {};
		const merged: Record<string, unknown> = { ...defaults };

		// Like a JavaScript default parameter, a default applies when the value is
		// missing or `undefined`, so `{ status: args.status }` keeps the default
		// when `args.status` wasn't passed.
		for (const [key, value] of Object.entries(input.data as Record<string, unknown>)) {
			if (value !== undefined || !(key in defaults)) {
				merged[key] = value;
			}
		}

		return merged;
	}) as DefaultValuesVerifyFn<S, { defaultValues: C }>;

	return {
		_type: 'defaultValues' as const,
		config,
		verify,
	};
};

export const buildProtectedColumnsVerifier = <
	S extends SchemaDefinition<GenericSchema, boolean>,
	const C extends ProtectedColumnsConfigData<DataModelForSchema<S>>,
>(
	config: C,
) => {
	const verify: ProtectedColumnsVerifyFn<S> = (async (...args: any[]) => {
		const input =
			args.length === 2
				? {
						tableName: args[0],
						operation: 'patch' as const,
						data: args[1],
					}
				: args[0];

		if (input.operation === 'insert') {
			return input.data;
		}

		return stripProtectedPatchColumns(config, input.tableName, input.data).filteredData;
	}) as ProtectedColumnsVerifyFn<S>;

	return {
		_type: 'protectedColumns' as const,
		config,
		verify,
	};
};

type AnyDoc = Record<string, any> & { _id: string };

/**
 * Throws when `id` is not an id of `tableName`. Runs before any patch work, so
 * extensions and uniqueness checks never run against the wrong table.
 */
export const assertIdInTable = (
	ctx: { db: { normalizeId: (tableName: any, id: string) => unknown } },
	tableName: string,
	id: string,
) => {
	if (ctx.db.normalizeId(tableName, id) === null) {
		throw new ConvexError({
			message: `Unable to patch document: id "${id}" is not a document id of table [${tableName}].`,
			code: 'ID_TABLE_MISMATCH_ERROR',
		});
	}
};

type FindConflictArgs = {
	ctx: any;
	tableName: string;
	index: string;
	columns: { column: string; value: unknown }[];
	/** Returns true when `doc` is the document being written, so it can't conflict. */
	isSameDocument: (doc: AnyDoc) => boolean;
};

/**
 * Looks up rows that hold the same index values and returns the first one that
 * isn't the document being written.
 *
 * It reads at most two rows: one may be the document itself, the other is then
 * a conflict. That keeps the read set small, which matters for OCC conflicts,
 * and never throws on data that already has duplicates the way `.unique()` does.
 */
const findConflict = async ({
	ctx,
	tableName,
	index,
	columns,
	isSameDocument,
}: FindConflictArgs): Promise<AnyDoc | null> => {
	const candidates: AnyDoc[] = await ctx.db
		.query(tableName)
		.withIndex(index, (q: any) =>
			columns.reduce((query: any, { column, value }) => query.eq(column, value), q),
		)
		.take(2);

	if (candidates.length > 1) {
		console.warn(
			`[convex-verify] Index [${index}] on table [${tableName}] already holds more than one row with the same values, which breaks its uniqueness rule. Check these IDs:`,
			candidates.map((row) => row._id),
		);
	}

	return candidates.find((doc) => !isSameDocument(doc)) ?? null;
};

/**
 * Builds the predicate that decides whether an existing row is the document
 * being written, from the configured identifiers. `_id` matches the patched id;
 * any other identifier matches when the existing row and the payload both have
 * the same value for it.
 */
const sameDocumentMatcher =
	(identifiers: string[], patchId: string | undefined, data: Record<string, unknown>) =>
	(doc: AnyDoc) =>
		identifiers.some((identifier) => {
			if (identifier === '_id') {
				return patchId !== undefined && doc._id === patchId;
			}

			return (
				doc[identifier] !== undefined &&
				data[identifier] !== undefined &&
				doc[identifier] === data[identifier]
			);
		});

const parseUniqueVerifyArgs = (args: any[]) =>
	args.length === 3
		? {
				ctx: args[0],
				tableName: args[1],
				operation: 'insert' as const,
				data: args[2],
			}
		: args.length === 4
			? {
					ctx: args[0],
					tableName: args[1],
					operation: 'patch' as const,
					patchId: args[2],
					data: args[3],
				}
			: args[0];

export const buildUniqueRowVerifier = <
	S extends SchemaDefinition<GenericSchema, boolean>,
	const C extends UniqueRowConfigData<DataModelForSchema<S>>,
>(
	schema: S,
	config: C,
) => {
	type DataModel = DataModelFromSchemaDefinition<S>;

	const uniqueRowError = (message: string): never => {
		throw new ConvexError({
			message,
			code: 'UNIQUE_ROW_VERIFICATION_ERROR',
		});
	};

	const verify: UniqueVerifyFn<S> = (async (...args: any[]) => {
		const { ctx, tableName, operation, patchId, onFail, data } = parseUniqueVerifyArgs(args);

		if (operation === 'patch' && patchId) {
			assertIdInTable(ctx, tableName, patchId);
		}

		const indexesData = constructIndexData<
			S,
			DataModel,
			typeof tableName,
			UniqueRowConfigOptions
		>(schema, tableName, config);

		if (!indexesData) {
			return data;
		}

		// Loaded at most once per call, and only for a patch that leaves some
		// index field out.
		let currentDoc: AnyDoc | null | undefined;

		for (const indexInfo of indexesData) {
			const { name, fields, identifiers, queryExistingWithNullish } = indexInfo;

			if (fields.length < 2) {
				uniqueRowError(
					`Error in 'verifyRowUniqueness()'. There must be two columns to test against. If you are attempting to enforce a unique column, use the 'uniqueColumn' config option.`,
				);
			}

			let row: Record<string, unknown> = data;

			if (operation === 'patch') {
				if (!patchId) {
					uniqueRowError('Unable to patch document without an id.');
				}

				// A patch that doesn't touch the index can't change whether the row is unique.
				if (!fields.some((field) => topLevelField(field) in data)) {
					continue;
				}

				if (fields.some((field) => !(topLevelField(field) in data))) {
					if (currentDoc === undefined) {
						currentDoc = await ctx.db.get(tableName, patchId);
					}

					if (!currentDoc) {
						uniqueRowError(`No document found for id ${patchId}`);
					}

					row = { ...currentDoc, ...data };
				}
			}

			const columnData = constructColumnData(fields, row, {
				allowNullishValue: queryExistingWithNullish === true,
			});

			// A missing or null field means there is nothing to compare against.
			if (!columnData) {
				continue;
			}

			const existing = await findConflict({
				ctx,
				tableName,
				index: name,
				columns: columnData,
				// On insert, any row with the same values is a conflict.
				isSameDocument:
					operation === 'insert'
						? () => false
						: sameDocumentMatcher(identifiers, patchId, data),
			});

			if (!existing) {
				continue;
			}

			onFail?.({
				uniqueRow: {
					existingData: existing,
				},
			});
			uniqueRowError(
				operation === 'insert'
					? `Unable to [insert] document. In table [${tableName}], there is an existing row that has the same data combination in the columns: [${fields.join(', ')}].`
					: `In '${tableName}' table, there already exists a value match of the columns: [${fields.join(',')}].`,
			);
		}

		return data;
	}) as UniqueVerifyFn<S>;

	return {
		_type: 'uniqueRow' as const,
		config,
		verify,
	};
};

export const buildUniqueColumnVerifier = <
	S extends SchemaDefinition<GenericSchema, boolean>,
	const C extends UniqueColumnConfigData<DataModelForSchema<S>>,
>(
	schema: S,
	config: C,
) => {
	type DataModel = DataModelFromSchemaDefinition<S>;

	const uniqueColumnError = (message: string): never => {
		throw new ConvexError({
			message,
			code: 'UNIQUE_COLUMN_VERIFICATION_ERROR',
		});
	};

	const verify: UniqueVerifyFn<S> = (async (...args: any[]) => {
		const { ctx, tableName, operation, patchId, onFail, data } = parseUniqueVerifyArgs(args);

		if (operation === 'patch' && patchId) {
			assertIdInTable(ctx, tableName, patchId);
		}

		const indexesData = constructIndexData<
			S,
			DataModel,
			typeof tableName,
			UniqueColumnConfigOptions
		>(schema, tableName, config);

		if (!indexesData) {
			return data;
		}

		for (const { name, fields, identifiers } of indexesData) {
			// The column is read from the schema rather than guessed from the index
			// name, so `by_userEmail` on ["email"] works.
			if (fields.length !== 1) {
				uniqueColumnError(
					`Index [${name}] on table [${tableName}] has ${fields.length} fields. 'uniqueColumn' needs a one-field index; use 'uniqueRow' for a combination of fields.`,
				);
			}

			const columnName = fields[0]!;
			const value = readFieldPath(data, columnName);

			if (value === undefined || value === null) {
				continue;
			}

			const existing = await findConflict({
				ctx,
				tableName,
				index: name,
				columns: [{ column: columnName, value }],
				// On insert, any row with the same value is a conflict.
				isSameDocument:
					operation === 'insert'
						? () => false
						: sameDocumentMatcher(identifiers, patchId, data),
			});

			if (!existing) {
				continue;
			}

			onFail?.({
				uniqueColumn: {
					conflictingColumn: columnName,
					existingData: existing,
				},
			});
			uniqueColumnError(
				`In [${tableName}] table, there already exists value "${value}" in column [${columnName}].`,
			);
		}

		return data;
	}) as UniqueVerifyFn<S>;

	return {
		_type: 'uniqueColumn' as const,
		config,
		verify,
	};
};
