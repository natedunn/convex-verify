import { GenericSchema, SchemaDefinition } from 'convex/server';
import { ConvexError } from 'convex/values';

import {
	constructColumnData,
	constructIndexData,
	readFieldPath,
	topLevelField,
} from '../utils/helpers';
import type {
	ColumnRuleErrorData,
	UniqueColumnConfigData,
	UniqueColumnErrorData,
	UniqueRowConfigData,
	UniqueRowConfigOptions,
	UniqueRowErrorData,
} from './types';

type ColumnList = Record<string, readonly string[] | undefined>;

export type WriteOperation = 'insert' | 'patch' | 'replace';

const dangerousMethod = {
	insert: 'ctx.dangerouslyInsert',
	patch: 'ctx.dangerouslyPatch',
	replace: 'ctx.dangerouslyReplace',
} as const;

const columnRuleError = (
	rule: ColumnRuleErrorData['rule'],
	tableName: string,
	column: string,
	message: string,
): ColumnRuleErrorData => ({
	code: 'COLUMN_RULE_ERROR',
	message,
	rule,
	tableName,
	column,
});

const protectedError = (tableName: string, column: string, operation: WriteOperation) =>
	columnRuleError(
		'protectFromCaller',
		tableName,
		column,
		`${tableName}.${column} is in protectFromCaller: callers can't pass it, an extension writes it. Leave it out, or use ${dangerousMethod[operation]}(..., { skip: ["protectFromCaller"] }) to set it anyway.`,
	);

const lockedError = (
	tableName: string,
	column: string,
	operation: 'patch' | 'replace',
	by: 'caller' | 'extension',
) =>
	columnRuleError(
		'lockAfterInsert',
		tableName,
		column,
		by === 'caller'
			? `${tableName}.${column} is in lockAfterInsert: it can't change after insert. ${
					operation === 'replace'
						? 'A replace keeps its stored value, so leave it out. '
						: 'Leave it out. '
				}To change it anyway, use ${dangerousMethod[operation]}(..., { skip: ["lockAfterInsert"] }).`
			: `${tableName}.${column} is in lockAfterInsert: it can't change after insert, but an extension ${
					operation === 'replace' ? 'changed' : 'set'
				} it during a ${operation}. To change it anyway, use ${dangerousMethod[operation]}(..., { skip: ["lockAfterInsert"] }).`,
	);

/**
 * The caller's side of the column rules, before extensions run. Rules refuse,
 * they never strip. On insert and replace a column given as `undefined` counts
 * as left out; on patch a key that's present is a change, even as `undefined`
 * (which removes the field).
 */
export const checkCallerColumns = (
	rules: { protectFromCaller: ColumnList; lockAfterInsert: ColumnList },
	tableName: string,
	data: Record<string, unknown>,
	operation: WriteOperation,
	skip: ReadonlySet<string>,
): ColumnRuleErrorData[] => {
	const given = (column: string) =>
		operation === 'patch' ? column in data : data[column] !== undefined;
	const errors: ColumnRuleErrorData[] = [];
	const protectedColumns = skip.has('protectFromCaller')
		? []
		: (rules.protectFromCaller[tableName] ?? []);
	for (const column of protectedColumns) {
		if (given(column)) errors.push(protectedError(tableName, column, operation));
	}
	if (operation !== 'insert' && !skip.has('lockAfterInsert')) {
		for (const column of rules.lockAfterInsert[tableName] ?? []) {
			if (given(column) && !protectedColumns.includes(column)) {
				errors.push(lockedError(tableName, column, operation, 'caller'));
			}
		}
	}
	return errors;
};

/** A deep copy of a Convex value, so changing the copy can't change the original. */
export const copyConvexValue = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(copyConvexValue);
	if (value instanceof ArrayBuffer) return value.slice(0);
	if (value !== null && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyConvexValue(item)]));
	}
	return value;
};

/**
 * Replace only: a locked column the caller left out keeps its stored value,
 * so extensions see the whole document. The value is a copy: the rules
 * compare what extensions return with the stored row, so an extension that
 * changes a nested value in place must not change the stored row too.
 *
 * With `lockAfterInsert` skipped, a key given as `undefined` removes the
 * column on purpose, unless the column is also protected and
 * `protectFromCaller` isn't skipped: a column in both lists needs both
 * skipped to change.
 */
export const carryLockedColumns = (
	rules: { protectFromCaller: ColumnList; lockAfterInsert: ColumnList },
	tableName: string,
	data: Record<string, unknown>,
	current: Record<string, unknown>,
	skip: ReadonlySet<string>,
): Record<string, unknown> => {
	const result = { ...data };
	const stillProtected = skip.has('protectFromCaller') ? [] : (rules.protectFromCaller[tableName] ?? []);
	for (const column of rules.lockAfterInsert[tableName] ?? []) {
		if (result[column] !== undefined) continue;
		const removeOnPurpose =
			skip.has('lockAfterInsert') && column in result && !stillProtected.includes(column);
		if (removeOnPurpose || !(column in current)) {
			delete result[column];
		} else {
			result[column] = copyConvexValue(current[column]);
		}
	}
	return result;
};

/**
 * After extensions: `lockAfterInsert` covers extensions too. On patch, a
 * locked column in the data came from an extension (the caller's was refused
 * first). On replace, locked columns are always carried over, so the values
 * are compared with the stored document.
 */
export const checkLockedAfterExtensions = (
	lockAfterInsert: ColumnList,
	tableName: string,
	data: Record<string, unknown>,
	write: { operation: 'patch' } | { operation: 'replace'; current: Record<string, unknown> },
	callerData: Record<string, unknown>,
): ColumnRuleErrorData[] => {
	const errors: ColumnRuleErrorData[] = [];
	for (const column of lockAfterInsert[tableName] ?? []) {
		if (write.operation === 'patch') {
			if (column in data && !(column in callerData)) {
				errors.push(lockedError(tableName, column, 'patch', 'extension'));
			}
		} else if (callerData[column] !== undefined) {
			// The caller passed it: already refused as the caller's, not an extension's.
			continue;
		} else if (!sameConvexValue(write.current[column], data[column])) {
			errors.push(lockedError(tableName, column, 'replace', 'extension'));
		}
	}
	return errors;
};

type AnyValidator = {
	kind: string;
	isOptional?: string;
	fields?: Record<string, AnyValidator>;
	members?: AnyValidator[];
};

/**
 * Whether every document of a table must have `column`. In a union table the
 * column counts only when every member requires it: a row of a member without
 * the column is fine without it, and the check can't tell which member a row
 * is meant to be.
 */
const requiredIn = (validator: AnyValidator, column: string): boolean => {
	if (validator.kind === 'object') {
		return validator.fields?.[column]?.isOptional === 'required';
	}
	if (validator.kind === 'union') {
		const members = validator.members ?? [];
		return members.length > 0 && members.every((member) => requiredIn(member, column));
	}
	return false;
};

/**
 * The protected columns every document of their table must have, read from
 * the schema. Only an extension can write them, so one still missing after
 * extensions ran is an extension's bug, not the caller's.
 */
export const requiredProtectedColumns = (
	schema: SchemaDefinition<GenericSchema, boolean>,
	protectFromCaller: ColumnList,
): ColumnList =>
	Object.fromEntries(
		Object.entries(protectFromCaller).map(([tableName, columns]) => {
			const validator = (schema.tables[tableName] as { validator?: AnyValidator } | undefined)
				?.validator;
			return [
				tableName,
				validator ? (columns ?? []).filter((column) => requiredIn(validator, column)) : [],
			];
		}),
	);

/**
 * After extensions, on insert and replace: a required protected column must be
 * in the data by now. Convex would refuse the write anyway, but its error
 * points at the write, not at the extension that forgot the column. Runs with
 * schema validation on or off, like every rule.
 */
export const checkProtectedWritten = (
	required: ColumnList,
	tableName: string,
	data: Record<string, unknown>,
	operation: 'insert' | 'replace',
	extensions: 'ran' | 'skipped' | 'none',
): ColumnRuleErrorData[] =>
	(required[tableName] ?? [])
		.filter((column) => data[column] === undefined)
		.map((column) =>
			columnRuleError(
				'protectFromCaller',
				tableName,
				column,
				`${tableName}.${column} is required and in protectFromCaller, so an extension must write it, but ${
					extensions === 'ran'
						? `it's still missing after the extensions ran on this ${operation}. The extension that writes it for [${tableName}] must return it, on ${operation === 'insert' ? 'inserts' : 'replaces'} too.`
						: extensions === 'skipped'
							? `this ${operation} skips extensions. To pass it yourself, skip both: ${dangerousMethod[operation]}(..., { skip: ["extensions", "protectFromCaller"] }).`
							: `no extensions are configured. Add one that writes it, or take it out of protectFromCaller.`
				}`,
			),
		);

/** Deep equality for Convex values: primitives, bigint, bytes, arrays and objects. */
export const sameConvexValue = (a: unknown, b: unknown): boolean => {
	if (Object.is(a, b)) {
		return true;
	}
	if (a instanceof ArrayBuffer || b instanceof ArrayBuffer) {
		if (!(a instanceof ArrayBuffer && b instanceof ArrayBuffer)) return false;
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

type AnyDoc = Record<string, any> & { _id: string };

/**
 * Throws when `id` is not an id of `tableName`. Runs before any patch work, so
 * extensions and uniqueness checks never run against the wrong table.
 */
export const assertIdInTable = (
	db: { normalizeId: (tableName: any, id: string) => unknown },
	tableName: string,
	id: unknown,
) => {
	if (typeof id !== 'string' || db.normalizeId(tableName, id) === null) {
		throw new ConvexError({
			message: `id "${id}" is not a document id of table [${tableName}].`,
			code: 'ID_TABLE_MISMATCH_ERROR',
			tableName,
		});
	}
};

type FindConflictArgs = {
	db: Reader;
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
	db,
	tableName,
	index,
	columns,
	isSameDocument,
}: FindConflictArgs): Promise<AnyDoc | null> => {
	const candidates: AnyDoc[] = await db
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
const sameDocumentMatcher = (write: UniqueWrite) => (doc: AnyDoc) =>
	write.operation !== 'insert' && doc._id === write.id;

/** Each configured table's indexes, with their fields read from the schema. */
const indexesByTable = <I>(tables: string[], read: (tableName: string) => I[] | undefined) =>
	new Map(
		tables.flatMap((tableName) => {
			const indexes = read(tableName);
			return indexes ? [[tableName, indexes] as const] : [];
		}),
	);

/** The write a uniqueness check is for. On patch and replace, `id` is the written row. */
export type UniqueWrite = { operation: 'insert' } | { operation: 'patch' | 'replace'; id: string };

type Reader = {
	get(table: any, id: any): Promise<any>;
	query(table: any): any;
};

/**
 * A uniqueness rule: `check` returns every conflict (empty when none). The
 * write throws the first; a dry run returns them all.
 */
export type UniqueChecker<E> = {
	check(
		db: Reader,
		tableName: string,
		write: UniqueWrite,
		data: Record<string, unknown>,
	): Promise<E[]>;
};

export const buildUniqueRowChecker = <S extends SchemaDefinition<GenericSchema, boolean>>(
	schema: S,
	config: UniqueRowConfigData<any>,
): UniqueChecker<UniqueRowErrorData> => {
	// Index fields come from the schema, so the config is checked once, here.
	const byTable = indexesByTable(Object.keys(config), (tableName) =>
		constructIndexData<S, any, any, UniqueRowConfigOptions>(schema, tableName, config),
	);
	for (const [tableName, indexes] of byTable) {
		for (const { name, fields } of indexes) {
			if (fields.length < 2) {
				throw new Error(
					`convex-verify: uniqueRow: index [${name}] on table [${tableName}] has ${fields.length} field. 'uniqueRow' needs an index with two or more fields; use 'uniqueColumn' for a single field.`,
				);
			}
		}
	}
	return {
		async check(db, tableName, write, data) {
			const indexesData = byTable.get(tableName);
			if (!indexesData) return [];

			const errors: UniqueRowErrorData[] = [];
			// Loaded at most once per call, and only for a patch that leaves some
			// index field out.
			let currentDoc: AnyDoc | null | undefined;

			for (const { name, fields, queryExistingWithNullish } of indexesData) {
				let row: Record<string, unknown> = data;

				if (write.operation === 'patch') {
					// A patch that doesn't touch the index can't change whether the row is unique.
					if (!fields.some((field) => topLevelField(field) in data)) continue;

					if (fields.some((field) => !(topLevelField(field) in data))) {
						if (currentDoc === undefined) currentDoc = await db.get(tableName, write.id);
						// The document is gone: nothing to compare, and the patch itself
						// fails with Convex's own error.
						if (!currentDoc) continue;
						row = { ...currentDoc, ...data };
					}
				}

				const columnData = constructColumnData(fields, row as any, {
					allowNullishValue: queryExistingWithNullish === true,
				});
				// A missing or null field means there is nothing to compare against.
				if (!columnData) continue;

				const existing = await findConflict({
					db,
					tableName,
					index: name,
					columns: columnData,
					isSameDocument: sameDocumentMatcher(write),
				});
				if (!existing) continue;

				errors.push({
					code: 'UNIQUE_ROW_VERIFICATION_ERROR',
					message: `${tableName} already has a row with the same [${fields.join(', ')}] (index ${name}): ${existing._id}.`,
					tableName,
					index: name,
					columns: fields,
					existingId: existing._id as string,
				});
			}
			return errors;
		},
	};
};

export const buildUniqueColumnChecker = <S extends SchemaDefinition<GenericSchema, boolean>>(
	schema: S,
	config: UniqueColumnConfigData<any>,
): UniqueChecker<UniqueColumnErrorData> => {
	const byTable = indexesByTable(Object.keys(config), (tableName) =>
		constructIndexData<S, any, any>(schema, tableName, config),
	);
	for (const [tableName, indexes] of byTable) {
		for (const { name, fields } of indexes) {
			// The column is read from the schema rather than guessed from the index
			// name, so `by_userEmail` on ["email"] works.
			if (fields.length !== 1) {
				throw new Error(
					`convex-verify: uniqueColumn: index [${name}] on table [${tableName}] has ${fields.length} fields. 'uniqueColumn' needs a one-field index; use 'uniqueRow' for a combination of fields.`,
				);
			}
		}
	}
	return {
		async check(db, tableName, write, data) {
			const indexesData = byTable.get(tableName);
			if (!indexesData) return [];

			const errors: UniqueColumnErrorData[] = [];
			for (const { name, fields } of indexesData) {
				const column = fields[0]!;
				const value = readFieldPath(data, column);
				if (value === undefined || value === null) continue;

				const existing = await findConflict({
					db,
					tableName,
					index: name,
					columns: [{ column, value }],
					isSameDocument: sameDocumentMatcher(write),
				});
				if (!existing) continue;

				errors.push({
					code: 'UNIQUE_COLUMN_VERIFICATION_ERROR',
					message: `${tableName}.${column} "${value}" already exists, in row ${existing._id} (index ${name}).`,
					tableName,
					index: name,
					column,
					existingId: existing._id as string,
				});
			}
			return errors;
		},
	};
};
