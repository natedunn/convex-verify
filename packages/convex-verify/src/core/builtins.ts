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
	ColumnsConfigData,
	ColumnsVerifyFn,
	DataModelForSchema,
	UniqueColumnConfigData,
	UniqueColumnConflict,
	UniqueRowConflict,
	UniqueVerifyFn,
	UniqueRowConfigData,
	UniqueRowConfigOptions,
} from './types';

type AnyRule = {
	value?: unknown;
	managedByConfigOnly?: boolean;
	frozen?: boolean;
};

type ColumnsLike = Record<string, Record<string, AnyRule | undefined> | undefined>;

export type WriteOperation = 'insert' | 'patch' | 'replace';

/** How a write treats the column rules. */
export type ColumnRulesMode = {
	operation: WriteOperation;
	/**
	 * `dangerouslyInsert` / `dangerouslyPatch` / `dangerouslyReplace`: write
	 * exactly what was passed. Lifts `managedByConfigOnly` and `frozen`; a
	 * column left out still gets its value.
	 */
	dangerously: boolean;
	/** Replace only: the stored document, so frozen columns can be carried over. */
	current?: Record<string, unknown> | null;
};

const dangerousMethod = {
	insert: 'ctx.dangerouslyInsert()',
	patch: 'ctx.dangerouslyPatch()',
	replace: 'ctx.dangerouslyReplace()',
} as const;

const columnRuleError = (column: string, message: string): never => {
	throw new ConvexError({
		message,
		code: 'COLUMN_RULE_ERROR',
		column,
	});
};

const frozenError = (
	column: string,
	by: 'caller' | 'extension',
	operation: 'patch' | 'replace' = 'patch',
) =>
	columnRuleError(
		column,
		by === 'caller'
			? `"${column}" is frozen: it can't change after insert. ${
					operation === 'replace' ? 'ctx.db.replace() keeps its stored value, so leave it out. ' : ''
				}Use ${dangerousMethod[operation]} to change it.`
			: `"${column}" is frozen: it can't change after insert, but an extension ${operation === 'replace' ? 'changed' : 'set'} it during a ${operation}. Use ${dangerousMethod[operation]} to change it.`,
	);

const managedError = (column: string, operation: WriteOperation) =>
	columnRuleError(
		column,
		`"${column}" is managedByConfigOnly: only the config writes it, so the caller can't pass it. Use ${dangerousMethod[operation]} to set it.`,
	);

/**
 * The read-only ctx a value function gets: `auth`, and a db that can only
 * read. Built at runtime too, so a value function can't write even from
 * untyped code.
 */
const valueCtx = (ctx: any) => {
	const { db } = ctx;
	return {
		auth: ctx.auth,
		db: {
			get: db.get.bind(db),
			query: db.query.bind(db),
			normalizeId: db.normalizeId.bind(db),
			system: db.system,
		},
	};
};

const resolveValue = async (column: string, value: unknown, ctx: unknown) => {
	if (typeof value !== 'function') {
		return value;
	}
	if (!ctx) {
		columnRuleError(
			column,
			`"${column}" has a value function, which needs ctx. Call verify.columns({ ctx, tableName, operation, data }) instead of verify.columns(tableName, data).`,
		);
	}
	return await value(valueCtx(ctx));
};

/**
 * Applies `columns` rules to the data of one insert or patch.
 *
 * Rules throw, they never strip: a blocked column is an error that names the
 * rule and the escape hatch. Values fill documents, not changes: `insert`
 * fills plain values the caller left out, while `patch` only writes
 * `managedByConfigOnly` columns that aren't frozen.
 */
export const applyColumnRules = async (
	config: ColumnsLike,
	tableName: string,
	data: Record<string, unknown>,
	ctx: unknown,
	mode: ColumnRulesMode,
): Promise<Record<string, unknown>> => {
	const rules = config[tableName];
	if (!rules) {
		return data;
	}

	const result: Record<string, unknown> = { ...data };

	for (const [column, rule] of Object.entries(rules)) {
		if (!rule) {
			continue;
		}

		if (mode.operation === 'replace') {
			// replace writes a whole document, so it takes the same input as insert:
			// `undefined` means "not given".
			const given = result[column] !== undefined;

			if (rule.frozen) {
				if (given && !mode.dangerously) {
					frozenError(column, 'caller', 'replace');
				}
				// A frozen column keeps its stored value; its `value` never runs again.
				// dangerouslyReplace can pass `undefined` on purpose to remove it.
				const removeOnPurpose = mode.dangerously && column in result && !given;
				if (!given && !removeOnPurpose) {
					if (mode.current && column in mode.current) {
						result[column] = mode.current[column];
					} else {
						delete result[column];
					}
				}
				if (removeOnPurpose) {
					delete result[column];
				}
				continue;
			}

			if (rule.managedByConfigOnly) {
				if (given && !mode.dangerously) {
					managedError(column, 'replace');
				}
				if (mode.dangerously && column in result && !given) {
					// Removed on purpose.
					delete result[column];
					continue;
				}
			}

			const useValue =
				'value' in rule && (!given || (rule.managedByConfigOnly === true && !mode.dangerously));
			if (useValue) {
				result[column] = await resolveValue(column, rule.value, ctx);
			}
			continue;
		}

		if (mode.operation === 'insert') {
			// On insert, `undefined` means "not given", as with a default parameter.
			const given = result[column] !== undefined;
			if (rule.managedByConfigOnly && given && !mode.dangerously) {
				managedError(column, 'insert');
			}
			const useValue =
				'value' in rule && (!given || (rule.managedByConfigOnly === true && !mode.dangerously));
			if (useValue) {
				result[column] = await resolveValue(column, rule.value, ctx);
			}
			continue;
		}

		// On patch, a key that's present is a change, even as `undefined`
		// (which removes the field).
		const given = column in result;
		if (given && !mode.dangerously) {
			if (rule.frozen) {
				frozenError(column, 'caller');
			}
			if (rule.managedByConfigOnly) {
				managedError(column, 'patch');
			}
		}
		if (rule.managedByConfigOnly && !rule.frozen && 'value' in rule && !given) {
			result[column] = await resolveValue(column, rule.value, ctx);
		}
	}

	return result;
};

/**
 * Throws when an extension set a frozen column during a normal patch. The
 * caller can't pass one (that's checked first), so any frozen column still in
 * the data came from an extension.
 */
export const assertNoFrozenColumns = (
	config: ColumnsLike,
	tableName: string,
	data: Record<string, unknown>,
) => {
	for (const [column, rule] of Object.entries(config[tableName] ?? {})) {
		if (rule?.frozen && column in data) {
			frozenError(column, 'extension');
		}
	}
};

/**
 * Throws when an extension changed a frozen column during a normal replace.
 * A replace always carries frozen columns over, so this compares the values
 * instead of looking for the key.
 */
export const assertFrozenColumnsUnchanged = (
	config: ColumnsLike,
	tableName: string,
	before: Record<string, unknown>,
	after: Record<string, unknown>,
) => {
	for (const [column, rule] of Object.entries(config[tableName] ?? {})) {
		if (rule?.frozen && !sameConvexValue(before[column], after[column])) {
			frozenError(column, 'extension', 'replace');
		}
	}
};

/** Deep equality for Convex values: primitives, bigint, bytes, arrays and objects. */
export const sameConvexValue = (a: unknown, b: unknown): boolean => {
	if (Object.is(a, b)) {
		return true;
	}
	if (a instanceof ArrayBuffer && b instanceof ArrayBuffer) {
		if (a.byteLength !== b.byteLength) return false;
		const x = new Uint8Array(a);
		const y = new Uint8Array(b);
		return x.every((byte, i) => byte === y[i]);
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((item, i) => sameConvexValue(item, b[i]));
	}
	if (
		typeof a === 'object' &&
		typeof b === 'object' &&
		a !== null &&
		b !== null &&
		!Array.isArray(a) &&
		!Array.isArray(b)
	) {
		const aKeys = Object.keys(a).filter((k) => (a as any)[k] !== undefined);
		const bKeys = Object.keys(b).filter((k) => (b as any)[k] !== undefined);
		return (
			aKeys.length === bKeys.length &&
			aKeys.every((k) => sameConvexValue((a as any)[k], (b as any)[k]))
		);
	}
	return false;
};

export const buildColumnsVerifier = <
	S extends SchemaDefinition<GenericSchema, boolean>,
	const C extends ColumnsConfigData<DataModelForSchema<S>>,
	VC = { columns: C },
>(
	config: C,
) => {
	const verify: ColumnsVerifyFn<S, VC> = (async (...args: any[]) => {
		const input =
			args.length === 2
				? { tableName: args[0], operation: 'insert' as const, data: args[1], ctx: undefined }
				: args[0];

		return applyColumnRules(config as ColumnsLike, input.tableName, input.data, input.ctx, {
			operation: input.operation,
			dangerously: false,
		});
	}) as ColumnsVerifyFn<S, VC>;

	return {
		_type: 'columns' as const,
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
	id: unknown,
) => {
	if (typeof id !== 'string' || ctx.db.normalizeId(tableName, id) === null) {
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
 * Decides whether an existing row is the document being written. On insert no
 * row is; on patch only the patched row is, matched by its `_id`.
 */
const sameDocumentMatcher =
	(operation: WriteOperation, patchId: string | undefined) =>
	(doc: AnyDoc) =>
		operation !== 'insert' && patchId !== undefined && doc._id === patchId;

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

	const uniqueRowError = (message: string, conflict?: UniqueRowConflict): never => {
		throw new ConvexError({
			message,
			code: 'UNIQUE_ROW_VERIFICATION_ERROR',
			...conflict,
		});
	};

	const verify: UniqueVerifyFn<S> = (async (...args: any[]) => {
		const { ctx, tableName, operation, patchId, data } = parseUniqueVerifyArgs(args);

		if (operation !== 'insert') {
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
			const { name, fields, queryExistingWithNullish } = indexInfo;

			if (fields.length < 2) {
				uniqueRowError(
					`Index [${name}] on table [${tableName}] has ${fields.length} field. 'uniqueRow' needs an index with two or more fields; use 'uniqueColumn' for a single field.`,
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

					// The document is gone: nothing to compare, and the patch itself
					// fails with Convex's own error.
					if (!currentDoc) {
						continue;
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
				isSameDocument: sameDocumentMatcher(operation, patchId),
			});

			if (!existing) {
				continue;
			}

			uniqueRowError(
				operation === 'insert'
					? `Unable to [insert] document. In table [${tableName}], there is an existing row that has the same data combination in the columns: [${fields.join(', ')}].`
					: `In '${tableName}' table, there already exists a value match of the columns: [${fields.join(',')}].`,
				{ tableName, index: name, columns: fields, existingId: existing._id as string },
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

	const uniqueColumnError = (message: string, conflict?: UniqueColumnConflict): never => {
		throw new ConvexError({
			message,
			code: 'UNIQUE_COLUMN_VERIFICATION_ERROR',
			...conflict,
		});
	};

	const verify: UniqueVerifyFn<S> = (async (...args: any[]) => {
		const { ctx, tableName, operation, patchId, data } = parseUniqueVerifyArgs(args);

		if (operation !== 'insert') {
			assertIdInTable(ctx, tableName, patchId);
		}

		const indexesData = constructIndexData<S, DataModel, typeof tableName>(
			schema,
			tableName,
			config,
		);

		if (!indexesData) {
			return data;
		}

		for (const { name, fields } of indexesData) {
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
				isSameDocument: sameDocumentMatcher(operation, patchId),
			});

			if (!existing) {
				continue;
			}

			uniqueColumnError(
				`In [${tableName}] table, there already exists value "${value}" in column [${columnName}].`,
				{ tableName, index: name, column: columnName, existingId: existing._id as string },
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
