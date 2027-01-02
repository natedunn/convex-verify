import { DataModelFromSchemaDefinition, GenericSchema, SchemaDefinition } from 'convex/server';
import type { GenericDatabaseWriter } from 'convex/server';
import { ConvexError } from 'convex/values';

import {
	assertIdInTable,
	buildUniqueColumnChecker,
	buildUniqueRowChecker,
	carryLockedColumns,
	checkCallerColumns,
	checkLockedAfterExtensions,
	checkProtectedWritten,
	requiredProtectedColumns,
	type UniqueChecker,
	type UniqueWrite,
} from './builtins';
import { buildFindViolations } from './findViolations';
import { buildLinkAudits } from './linkAudits';
import { buildLinks } from './links';
import type { AnyLink, LinksParam } from './linkTypes';
import { runExtensions, type Extension } from './plugin';
import { escapeHatches, parseSkip, skipMarkOf, tableFormArgs, type SkipMark } from './verifiedDb';
import type {
	DataModelForSchema,
	ExtensionErrorData,
	RuleName,
	TriggersLike,
	ValidateVerifyConfig,
	VerifiedCtx,
	VerifyConfigInput,
	VerifyErrorData,
	VerifyRegistry,
} from './types';

type Data = Record<string, unknown>;
type ColumnList = Record<string, readonly string[] | undefined>;

/** The parts of a db the rules read with. Reads only. */
type Reader = {
	get(table: any, id: any): Promise<any>;
	query(table: any): any;
	normalizeId(table: any, id: string): unknown;
	system: unknown;
};

type Write =
	| { operation: 'insert' }
	| { operation: 'patch'; id: string; stored?: Data }
	| { operation: 'replace'; id: string; current: Data };

/** A db that can only read, built at runtime too, so an extension can't write even from untyped code. */
const readOnly = (db: Reader) => ({
	get: db.get.bind(db),
	query: db.query.bind(db),
	normalizeId: db.normalizeId.bind(db),
	system: db.system,
});

/** A `ConvexError` an extension threw, as a dry run reports it. */
const extensionError = (error: ConvexError<any>): ExtensionErrorData => ({
	code: 'EXTENSION_ERROR',
	message:
		typeof error.data === 'object' && error.data !== null && typeof error.data.message === 'string'
			? error.data.message
			: typeof error.data === 'string'
				? error.data
				: error.message,
	data: error.data,
});

/** An id from another table or a row that's gone, as a check without a write reports it. */
const idErrorOf = (error: unknown): VerifyErrorData[] | null => {
	const code = error instanceof ConvexError ? (error.data as { code?: unknown })?.code : undefined;
	return code === 'ID_TABLE_MISMATCH_ERROR' || code === 'DOCUMENT_NOT_FOUND_ERROR'
		? [(error as ConvexError<any>).data as VerifyErrorData]
		: null;
};

/** A deep copy of a Convex value, frozen all the way down, so changing it throws. */
const frozenCopy = (value: unknown): unknown => {
	if (Array.isArray(value)) return Object.freeze(value.map(frozenCopy));
	if (value instanceof ArrayBuffer) return value.slice(0);
	if (value !== null && typeof value === 'object') {
		return Object.freeze(
			Object.fromEntries(Object.entries(value).map(([key, item]) => [key, frozenCopy(item)])),
		);
	}
	return value;
};

/** The stored row a patch or replace writes over. Throws when it doesn't exist. */
const loadStored = async (db: Reader, tableName: string, id: string): Promise<Data> => {
	const stored = (await db.get(tableName, id)) as Data | null;
	if (!stored) {
		throw new ConvexError({
			code: 'DOCUMENT_NOT_FOUND_ERROR',
			message: `There is no document in [${tableName}] with id ${id}.`,
			tableName,
			id,
		});
	}
	return stored;
};

const OPTIONS = ['protectFromCaller', 'lockAfterInsert', 'uniqueRow', 'uniqueColumn', 'extensions', 'links'];

type FieldsValidator = { kind: string; fields?: Record<string, unknown>; members?: FieldsValidator[] };

/** A table's columns, from its validator: every member's in a union. `null` when any column goes (`v.any()`). */
const columnsOf = (validator: FieldsValidator | undefined): Set<string> | null => {
	if (validator?.kind === 'object') return new Set(Object.keys(validator.fields ?? {}));
	if (validator?.kind === 'union') {
		const columns = new Set<string>();
		for (const member of validator.members ?? []) {
			const found = columnsOf(member);
			if (!found) return null;
			for (const column of found) columns.add(column);
		}
		return columns;
	}
	return null;
};

const checkConfig = (schema: SchemaDefinition<GenericSchema, boolean>, configs: Record<string, unknown>) => {
	if ('columns' in configs) {
		throw new Error(
			'convex-verify: "columns" was removed in 3.0. Use protectFromCaller and lockAfterInsert (table → list of columns), and an extension to write values.',
		);
	}
	for (const key of Object.keys(configs)) {
		if (!OPTIONS.includes(key)) {
			throw new Error(`convex-verify: "${key}" isn't an option. The options are ${OPTIONS.join(', ')}.`);
		}
	}
	for (const rule of ['protectFromCaller', 'lockAfterInsert'] as const) {
		for (const [tableName, columns] of Object.entries((configs[rule] as ColumnList | undefined) ?? {})) {
			if (!(tableName in schema.tables)) {
				throw new Error(`convex-verify: ${rule}: "${tableName}" isn't a table in the schema.`);
			}
			const known = columnsOf((schema.tables[tableName] as { validator?: FieldsValidator }).validator);
			for (const column of columns ?? []) {
				if (known && !known.has(column)) {
					throw new Error(`convex-verify: ${rule}: "${column}" isn't a column of "${tableName}".`);
				}
			}
		}
	}
};

export const verifyConfig = <
	S extends GenericSchema,
	SD extends SchemaDefinition<S, boolean>,
	const VC extends VerifyConfigInput<SD> & {
		extensions?: unknown;
		links?: unknown;
	},
	const L extends readonly [] | readonly AnyLink[],
>(
	_schema: SD,
	configs: VerifyConfigInput<SD> &
		ValidateVerifyConfig<SD, VC> &
		VC & { links?: LinksParam<DataModelForSchema<SD>, L> },
) => {
	type DataModel = DataModelFromSchemaDefinition<SD>;

	checkConfig(_schema, configs as Record<string, unknown>);

	const columnLists = {
		protectFromCaller: (configs.protectFromCaller ?? {}) as ColumnList,
		lockAfterInsert: (configs.lockAfterInsert ?? {}) as ColumnList,
	};
	const uniqueRow = configs.uniqueRow ? buildUniqueRowChecker(_schema, configs.uniqueRow) : null;
	const uniqueColumn = configs.uniqueColumn
		? buildUniqueColumnChecker(_schema, configs.uniqueColumn)
		: null;
	const links = configs.links ? buildLinks(_schema, configs.links as any) : null;
	const extensions = (configs.extensions ?? []) as readonly Extension<any>[];
	const requiredProtected = requiredProtectedColumns(_schema, columnLists.protectFromCaller);

	/**
	 * Every rule of one write, in order, without the write: the caller's column
	 * rules → extensions → required protected columns written (insert, replace)
	 * → `lockAfterInsert` on what extensions returned →
	 * links → `uniqueRow` → `uniqueColumn`. A write throws the first error; a
	 * dry run collects them all (an extension that throws stops it, since the
	 * checks after it need its data).
	 */
	const runRules = async (
		db: Reader,
		auth: unknown,
		tableName: string,
		write: Write,
		callerData: Data,
		skip: ReadonlySet<RuleName>,
		mode: 'write' | 'dryRun',
	): Promise<{ data: Data; errors: VerifyErrorData[] }> => {
		const errors: VerifyErrorData[] = [];
		const report = (found: VerifyErrorData[]) => {
			if (found.length === 0) return;
			if (mode === 'write') throw new ConvexError(found[0] as any);
			errors.push(...found);
		};

		report(checkCallerColumns(columnLists, tableName, callerData, write.operation, skip));

		// A copy: an extension that changes its data in place must not change
		// the caller's, which the rules after extensions compare against.
		let data =
			write.operation === 'replace'
				? carryLockedColumns(columnLists, tableName, callerData, write.current, skip)
				: { ...callerData };

		if (extensions.length > 0 && !skip.has('extensions')) {
			// Read once, on the first call, and shared by every extension. They
			// get a frozen copy: the rules check against the stored row (a
			// replace's locked columns), so an extension must not change it.
			let stored: Promise<Data> | undefined;
			const getStoredDocument =
				write.operation === 'insert'
					? undefined
					: () =>
							(stored ??= (
								write.operation === 'replace'
									? Promise.resolve(write.current)
									: write.stored
										? Promise.resolve(write.stored)
										: loadStored(db, tableName, write.id)
							).then((row) => frozenCopy(row) as Data));
			try {
				data = (await runExtensions(extensions, {
					ctx: { auth, db: readOnly(db) },
					tableName,
					operation: write.operation,
					patchId: write.operation === 'insert' ? undefined : write.id,
					getStoredDocument,
					schema: _schema,
					data,
				})) as Data;
			} catch (error) {
				if (mode === 'dryRun' && error instanceof ConvexError) {
					errors.push(extensionError(error));
					return { data, errors };
				}
				throw error;
			}
		}

		if (write.operation !== 'patch' && !skip.has('protectFromCaller')) {
			report(
				checkProtectedWritten(
					requiredProtected,
					tableName,
					data,
					write.operation,
					skip.has('extensions') ? 'skipped' : extensions.length > 0 ? 'ran' : 'none',
				),
			);
		}

		if (write.operation !== 'insert' && !skip.has('lockAfterInsert')) {
			report(
				checkLockedAfterExtensions(columnLists.lockAfterInsert, tableName, data, write, callerData),
			);
		}

		const uniqueWrite: UniqueWrite =
			write.operation === 'insert' ? write : { operation: write.operation, id: write.id };

		if (links && !skip.has('links')) {
			report(await links.checkTargets(db, tableName, data, uniqueWrite));
		}
		const unique: [RuleName, UniqueChecker<VerifyErrorData> | null][] = [
			['uniqueRow', uniqueRow],
			['uniqueColumn', uniqueColumn],
		];
		for (const [rule, checker] of unique) {
			if (checker && !skip.has(rule)) report(await checker.check(db, tableName, uniqueWrite, data));
		}

		return { data, errors };
	};

	/** Reasons deleting `id` would break a link. Reads only. */
	const deleteErrors = async (db: Reader, tableName: string, id: string) =>
		links ? await links.checkDelete(db, tableName, id) : [];

	// ─── verify: checks without a write ──────────────────────────────────────

	const dryRunSkip = (method: string, options: unknown) => {
		if (options === undefined) return new Set<RuleName>();
		const unknown = Object.keys(options as object).filter((key) => key !== 'skip');
		if (unknown.length > 0) {
			throw new Error(
				`convex-verify: ${method}: "${unknown[0]}" isn't an option. A dry run takes { skip: [...] } with the rules to skip, or no options.`,
			);
		}
		const skip = (options as { skip?: unknown }).skip;
		return skip === undefined ? new Set<RuleName>() : (parseSkip(method, { skip }, true) as Set<RuleName>);
	};

	const result = (data: Data | undefined, errors: VerifyErrorData[]) =>
		errors.length > 0
			? { ok: false as const, errors }
			: data
				? { ok: true as const, data }
				: { ok: true as const };

	/**
	 * Runs a check that starts by checking the id, and for a patch or replace
	 * loads the stored row: an id from another table, or a row that's gone, is
	 * an error in the result.
	 */
	const withIdCheck = async <T>(
		db: Reader,
		tableName: string,
		id: unknown,
		run: (stored: Data | undefined) => Promise<T>,
		load = false,
	) => {
		let stored: Data | undefined;
		try {
			assertIdInTable(db, tableName, id);
			if (load) stored = await loadStored(db, tableName, id as string);
		} catch (error) {
			const errors = idErrorOf(error);
			if (errors) return { ok: false as const, errors };
			throw error;
		}
		return await run(stored);
	};

	const directCheck =
		(checker: UniqueChecker<VerifyErrorData>) =>
		async (ctx: { db: Reader }, tableName: string, ...rest: unknown[]) => {
			if (rest.length === 2) {
				const [id, data] = rest as [string, Data];
				return withIdCheck(ctx.db, tableName, id, async () =>
					result(undefined, await checker.check(ctx.db, tableName, { operation: 'patch', id }, data)),
				);
			}
			const [data] = rest as [Data];
			return result(undefined, await checker.check(ctx.db, tableName, { operation: 'insert' }, data));
		};

	type Ctx = { auth: unknown; db: Reader };

	const verify = {
		async dryRunInsert(ctx: Ctx, tableName: string, value: Data, options?: unknown) {
			const skip = dryRunSkip('verify.dryRunInsert()', options);
			const { data, errors } = await runRules(
				ctx.db,
				ctx.auth,
				tableName,
				{ operation: 'insert' },
				value,
				skip,
				'dryRun',
			);
			return result(data, errors);
		},
		async dryRunPatch(ctx: Ctx, tableName: string, id: string, value: Data, options?: unknown) {
			const skip = dryRunSkip('verify.dryRunPatch()', options);
			// A real patch of a missing row fails at the write, so the dry run checks it first.
			return withIdCheck(
				ctx.db,
				tableName,
				id,
				async (stored) => {
					const { data, errors } = await runRules(
						ctx.db,
						ctx.auth,
						tableName,
						{ operation: 'patch', id, stored },
						value,
						skip,
						'dryRun',
					);
					return result(data, errors);
				},
				true,
			);
		},
		async dryRunReplace(ctx: Ctx, tableName: string, id: string, value: Data, options?: unknown) {
			const skip = dryRunSkip('verify.dryRunReplace()', options);
			return withIdCheck(
				ctx.db,
				tableName,
				id,
				async (current) => {
					const { data, errors } = await runRules(
						ctx.db,
						ctx.auth,
						tableName,
						{ operation: 'replace', id, current: current! },
						value,
						skip,
						'dryRun',
					);
					return result(data, errors);
				},
				true,
			);
		},
		async dryRunDelete(ctx: { db: Reader }, tableName: string, id: string) {
			// A real delete of a missing row fails, so the dry run checks it first.
			return withIdCheck(
				ctx.db,
				tableName,
				id,
				async () => result(undefined, await deleteErrors(ctx.db, tableName, id)),
				true,
			);
		},
		...(uniqueColumn ? { uniqueColumn: directCheck(uniqueColumn) } : {}),
		...(uniqueRow ? { uniqueRow: directCheck(uniqueRow) } : {}),
		findViolations: buildFindViolations(_schema, configs.uniqueRow as any),
		...(links ? buildLinkAudits(links) : {}),
	} as unknown as VerifyRegistry<SD, VC>;

	// ─── wrapDb ──────────────────────────────────────────────────────────────

	/**
	 * Wraps a mutation ctx so `ctx.db.insert`, `ctx.db.patch`, `ctx.db.replace`
	 * and `ctx.db.delete` run the rules. Use it in a custom mutation:
	 * `customMutation(rawMutation, customCtx((ctx) => wrapDb(ctx)))`, or call it
	 * in a handler: `const { db } = wrapDb(ctx)`.
	 *
	 * With convex-helpers Triggers, pass them in: `wrapDb(ctx, { triggers })`.
	 * Triggers then wrap the verified db, so writes made in triggers are checked
	 * too. (`wrapDb(triggers.wrapDB(ctx))` would let them skip the rules.)
	 *
	 * Writes always take the table name; Convex's old id-only forms are refused.
	 * The escape hatches `ctx.dangerouslyInsert/Patch/Replace()` live on `ctx`,
	 * not `ctx.db`, because db wrappers such as Triggers rebuild `ctx.db` with
	 * only Convex's methods.
	 */
	const wrapDb = <Ctx extends { db: GenericDatabaseWriter<DataModel> }>(
		ctx: Ctx,
		options: { triggers?: TriggersLike } = {},
	): VerifiedCtx<Ctx, SD, VC> => {
		const inner = ctx.db as unknown as GenericDatabaseWriter<any> & Reader;
		const auth = (ctx as { auth?: unknown }).auth;

		// Writes run one at a time, so rules see the writes before them even in a
		// `Promise.all`: two inserts of the same unique value would otherwise both
		// check before either writes.
		let lastWrite: Promise<unknown> = Promise.resolve();
		const oneAtATime = <T>(write: () => Promise<T>): Promise<T> => {
			const done = lastWrite.then(write);
			lastWrite = done.catch(() => {});
			return done;
		};

		const rules = (tableName: string, write: Write, value: unknown, skip: ReadonlySet<RuleName>) =>
			runRules(inner, auth, tableName, write, value as Data, skip, 'write');

		const db = {
			get: inner.get.bind(inner),
			query: inner.query.bind(inner),
			normalizeId: inner.normalizeId.bind(inner),
			system: inner.system,
			vars: (inner as { vars?: unknown }).vars,
			async insert(...args: unknown[]) {
				const [tableName, value] = tableFormArgs('insert', args, 2);
				const skip: SkipMark = skipMarkOf(value);
				return await oneAtATime(async () => {
					if (skip === 'all') return await inner.insert(tableName, value as any);
					const { data } = await rules(tableName, { operation: 'insert' }, value, skip);
					return await inner.insert(tableName, data as any);
				});
			},
			async patch(...args: unknown[]) {
				const [tableName, id, value] = tableFormArgs('patch', args, 3) as [string, string, unknown];
				const skip: SkipMark = skipMarkOf(value);
				await oneAtATime(async () => {
					if (skip === 'all') return await inner.patch(tableName, id as any, value as any);
					assertIdInTable(inner, tableName, id);
					const { data } = await rules(tableName, { operation: 'patch', id }, value, skip);
					await inner.patch(tableName, id as any, data as any);
				});
			},
			async replace(...args: unknown[]) {
				const [tableName, id, value] = tableFormArgs('replace', args, 3) as [string, string, unknown];
				const skip: SkipMark = skipMarkOf(value);
				await oneAtATime(async () => {
					if (skip === 'all') return await inner.replace(tableName, id as any, value as any);
					assertIdInTable(inner, tableName, id);
					const current = await loadStored(inner, tableName, id);
					const { data } = await rules(tableName, { operation: 'replace', id, current }, value, skip);
					await inner.replace(tableName, id as any, data as any);
				});
			},
			async delete(...args: unknown[]) {
				const [tableName, id] = tableFormArgs('delete', args, 2) as [string, string];
				await oneAtATime(async () => {
					assertIdInTable(inner, tableName, id);
					const [blocked] = await deleteErrors(inner, tableName, id);
					if (blocked) throw new ConvexError(blocked as any);
					await inner.delete(tableName, id as any);
				});
			},
		};

		const verified = { ...ctx, db, ...escapeHatches };
		return (options.triggers ? options.triggers.wrapDB(verified) : verified) as unknown as VerifiedCtx<
			Ctx,
			SD,
			VC
		>;
	};

	return { wrapDb, verify };
};
