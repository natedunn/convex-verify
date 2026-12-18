import {
	DataModelFromSchemaDefinition,
	DocumentByName,
	GenericSchema,
	SchemaDefinition,
	TableNamesInDataModel,
} from 'convex/server';
import { GenericId } from 'convex/values';
import type { GenericDatabaseWriter } from 'convex/server';

import {
	applyColumnRules,
	assertFrozenColumnsUnchanged,
	assertIdInTable,
	assertNoFrozenColumns,
	buildColumnsVerifier,
	buildUniqueColumnVerifier,
	buildUniqueRowVerifier,
} from './builtins';
import { runExtensions } from './plugin';
import { escapeHatches, isMarkedDangerous, tableFormArgs } from './verifiedDb';
import {
	ConfigRegistry,
	DangerousInsertInput,
	DangerousPatchInput,
	DangerousReplaceInput,
	InsertInput,
	MutationCtxForSchema,
	NonUnion,
	OnFailCallback,
	PatchInput,
	ReplaceInput,
	ValidateVerifyConfig,
	VerifiedCtx,
	VerifyConfigInput,
	VerifyRegistry,
} from './types';

export const verifyConfig = <
	S extends GenericSchema,
	SD extends SchemaDefinition<S, boolean>,
	const VC extends VerifyConfigInput<SD> & {
		extensions?: unknown;
	},
>(
	_schema: SD,
	configs: VerifyConfigInput<SD> & ValidateVerifyConfig<SD, VC> & VC,
) => {
	type DataModel = DataModelFromSchemaDefinition<SD>;
	type Doc<TN extends TableNamesInDataModel<DataModel>> = DocumentByName<DataModel, TN>;
	type Options<TN extends TableNamesInDataModel<DataModel>> = {
		onFail?: OnFailCallback<Doc<TN>>;
	};

	const columnsConfig = (configs.columns ?? {}) as Record<string, Record<string, any>>;

	const builtins = {
		...(configs.columns
			? {
					columns: buildColumnsVerifier<SD, NonNullable<typeof configs.columns>, VC>(
						configs.columns,
					),
				}
			: {}),
		...(configs.uniqueRow
			? {
					uniqueRow: buildUniqueRowVerifier<SD, NonNullable<typeof configs.uniqueRow>>(
						_schema,
						configs.uniqueRow,
					),
				}
			: {}),
		...(configs.uniqueColumn
			? {
					uniqueColumn: buildUniqueColumnVerifier<
						SD,
						NonNullable<typeof configs.uniqueColumn>
					>(_schema, configs.uniqueColumn),
				}
			: {}),
	};

	const verify = {
		...(builtins.columns ? { columns: builtins.columns.verify } : {}),
		...(builtins.uniqueRow ? { uniqueRow: builtins.uniqueRow.verify } : {}),
		...(builtins.uniqueColumn ? { uniqueColumn: builtins.uniqueColumn.verify } : {}),
	} as VerifyRegistry<SD, VC>;

	const config = {
		...(configs.columns ? { columns: configs.columns } : {}),
		...(configs.uniqueRow ? { uniqueRow: configs.uniqueRow } : {}),
		...(configs.uniqueColumn ? { uniqueColumn: configs.uniqueColumn } : {}),
	} as ConfigRegistry<VC>;

	const customExtensions = (configs.extensions ?? []) as readonly any[];

	/**
	 * Everything after the column rules, the same for every write: custom
	 * extensions, then the uniqueness checks. They run for the `dangerously*`
	 * methods too: they protect the data, not the caller boundary.
	 */
	const runChecks = async (
		ctx: MutationCtxForSchema<SD>,
		tableName: string,
		write: { operation: 'insert' } | { operation: 'patch' | 'replace'; id: string },
		data: Record<string, unknown>,
		onFail: OnFailCallback<any> | undefined,
		dangerously: boolean,
	) => {
		const base =
			write.operation === 'insert'
				? { ctx, tableName, operation: 'insert' as const, onFail, schema: _schema }
				: {
						ctx,
						tableName,
						operation: write.operation,
						patchId: write.id,
						onFail,
						schema: _schema,
					};

		let verifiedData = data;

		if (customExtensions.length > 0) {
			verifiedData = (await runExtensions(customExtensions, {
				...base,
				data: verifiedData,
			})) as typeof verifiedData;
		}

		if (!dangerously) {
			if (write.operation === 'patch') {
				assertNoFrozenColumns(columnsConfig, tableName, verifiedData);
			}
			if (write.operation === 'replace') {
				assertFrozenColumnsUnchanged(columnsConfig, tableName, data, verifiedData);
			}
		}

		if (builtins.uniqueRow) {
			verifiedData = await builtins.uniqueRow.verify({ ...base, data: verifiedData } as any);
		}

		if (builtins.uniqueColumn) {
			verifiedData = await builtins.uniqueColumn.verify({ ...base, data: verifiedData } as any);
		}

		return verifiedData;
	};

	type Writer = GenericDatabaseWriter<DataModel>;

	const writeInsert = async (
		ctx: MutationCtxForSchema<SD>,
		writer: Writer,
		tableName: string,
		data: Record<string, unknown>,
		onFail: OnFailCallback<any> | undefined,
		dangerously: boolean,
	) => {
		const withColumns = await applyColumnRules(columnsConfig, tableName, data, ctx, {
			operation: 'insert',
			dangerously,
		});
		const verifiedData = await runChecks(
			ctx,
			tableName,
			{ operation: 'insert' },
			withColumns,
			onFail,
			dangerously,
		);
		return await writer.insert(tableName as any, verifiedData as any);
	};

	const writePatch = async (
		ctx: MutationCtxForSchema<SD>,
		writer: Writer,
		tableName: string,
		id: string,
		data: Record<string, unknown>,
		onFail: OnFailCallback<any> | undefined,
		dangerously: boolean,
	) => {
		assertIdInTable(ctx, tableName, id);
		const withColumns = await applyColumnRules(columnsConfig, tableName, data, ctx, {
			operation: 'patch',
			dangerously,
		});
		const verifiedData = await runChecks(
			ctx,
			tableName,
			{ operation: 'patch', id },
			withColumns,
			onFail,
			dangerously,
		);
		await writer.patch(tableName as any, id as any, verifiedData as any);
	};

	const writeReplace = async (
		ctx: MutationCtxForSchema<SD>,
		writer: Writer,
		tableName: string,
		id: string,
		data: Record<string, unknown>,
		onFail: OnFailCallback<any> | undefined,
		dangerously: boolean,
	) => {
		assertIdInTable(ctx, tableName, id);
		const current = (await ctx.db.get(tableName as any, id as any)) as Record<
			string,
			unknown
		> | null;
		if (!current) {
			throw new Error(`replace: there is no document in [${tableName}] with id ${id}.`);
		}
		const withColumns = await applyColumnRules(columnsConfig, tableName, data, ctx, {
			operation: 'replace',
			dangerously,
			current,
		});
		const verifiedData = await runChecks(
			ctx,
			tableName,
			{ operation: 'replace', id },
			withColumns,
			onFail,
			dangerously,
		);
		await writer.replace(tableName as any, id as any, verifiedData as any);
	};

	/**
	 * Inserts a document. Columns with a `value` are optional; `managedByConfigOnly`
	 * columns can't be passed (use `dangerouslyInsert()` to set one).
	 */
	const insert = async <const TN extends TableNamesInDataModel<DataModel>>(
		ctx: MutationCtxForSchema<SD>,
		tableName: TN,
		data: InsertInput<SD, VC, TN>,
		options?: Options<TN>,
	): Promise<GenericId<TN>> =>
		(await writeInsert(ctx, ctx.db, tableName, data as any, options?.onFail, false)) as GenericId<TN>;

	/**
	 * Patches a document. `frozen` and `managedByConfigOnly` columns can't be
	 * passed (use `dangerouslyPatch()` to change one); `managedByConfigOnly`
	 * columns that aren't frozen are written again from their `value`.
	 */
	const patch = async <const TN extends TableNamesInDataModel<DataModel>>(
		ctx: MutationCtxForSchema<SD>,
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		data: PatchInput<SD, VC, TN>,
		options?: Options<TN>,
	): Promise<void> => {
		await writePatch(ctx, ctx.db, tableName, id, data as any, options?.onFail, false);
	};

	/**
	 * Inserts exactly what you pass, including `managedByConfigOnly` columns: for
	 * seeding, imports and admin tools. A column you leave out still gets its
	 * `value`. Extensions and uniqueness checks still run.
	 */
	const dangerouslyInsert = async <const TN extends TableNamesInDataModel<DataModel>>(
		ctx: MutationCtxForSchema<SD>,
		tableName: TN,
		data: DangerousInsertInput<SD, VC, TN>,
		options?: Options<TN>,
	): Promise<GenericId<TN>> =>
		(await writeInsert(ctx, ctx.db, tableName, data as any, options?.onFail, true)) as GenericId<TN>;

	/**
	 * Patches exactly what you pass, including `frozen` and `managedByConfigOnly`
	 * columns: for rare, deliberate fixes. A `managedByConfigOnly` column you
	 * leave out is still written from its `value`. Extensions and uniqueness
	 * checks still run.
	 */
	const dangerouslyPatch = async <const TN extends TableNamesInDataModel<DataModel>>(
		ctx: MutationCtxForSchema<SD>,
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		data: DangerousPatchInput<SD, TN>,
		options?: Options<TN>,
	): Promise<void> => {
		await writePatch(ctx, ctx.db, tableName, id, data as any, options?.onFail, true);
	};

	/**
	 * Replaces a document, like Convex's `ctx.db.replace`: fields you leave out
	 * are removed. It takes the same input as `insert`, so columns with a
	 * `value` get it. `frozen` columns can't be passed and keep their stored
	 * value; `managedByConfigOnly` columns that aren't frozen are written again.
	 */
	const replace = async <const TN extends TableNamesInDataModel<DataModel>>(
		ctx: MutationCtxForSchema<SD>,
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		data: ReplaceInput<SD, VC, TN>,
		options?: Options<TN>,
	): Promise<void> => {
		await writeReplace(ctx, ctx.db, tableName, id, data as any, options?.onFail, false);
	};

	/**
	 * Replaces a document with exactly what you pass, including `frozen` and
	 * `managedByConfigOnly` columns: for restoring a backup. A frozen column you
	 * leave out keeps its stored value; pass it as `undefined` to remove it.
	 * Extensions and uniqueness checks still run.
	 */
	const dangerouslyReplace = async <const TN extends TableNamesInDataModel<DataModel>>(
		ctx: MutationCtxForSchema<SD>,
		tableName: TN,
		id: GenericId<NonUnion<TN>>,
		data: DangerousReplaceInput<SD, VC, TN>,
		options?: Options<TN>,
	): Promise<void> => {
		await writeReplace(ctx, ctx.db, tableName, id, data as any, options?.onFail, true);
	};

	/**
	 * Wraps a mutation ctx so `ctx.db.insert`, `ctx.db.patch` and `ctx.db.replace`
	 * run the rules, typed like `insert()`, `patch()` and `replace()`. Use it in a
	 * custom mutation: `customMutation(rawMutation, customCtx((ctx) => wrapDb(ctx)))`.
	 * With convex-helpers Triggers, wrap convex-verify first:
	 * `triggers.wrapDB(wrapDb(ctx))`, so writes made inside triggers are checked too.
	 *
	 * Writes always take the table name; Convex's old id-only forms are refused.
	 * The escape hatches are `ctx.dangerouslyInsert()`, `ctx.dangerouslyPatch()`
	 * and `ctx.dangerouslyReplace()`: they live on `ctx`, not `ctx.db`, because
	 * db wrappers such as Triggers rebuild `ctx.db` with only Convex's methods.
	 */
	const wrapDb = <Ctx extends { db: GenericDatabaseWriter<DataModel> }>(
		ctx: Ctx,
	): VerifiedCtx<Ctx, SD, VC> => {
		const inner = ctx.db;

		const db = {
			get: inner.get.bind(inner),
			query: inner.query.bind(inner),
			normalizeId: inner.normalizeId.bind(inner),
			system: inner.system,
			vars: inner.vars,
			async insert(...args: unknown[]) {
				const [tableName, value] = tableFormArgs('insert', args, 2);
				return await writeInsert(
					checksCtx,
					inner,
					tableName,
					value as Record<string, unknown>,
					undefined,
					isMarkedDangerous(value),
				);
			},
			async patch(...args: unknown[]) {
				const [tableName, id, value] = tableFormArgs('patch', args, 3);
				await writePatch(
					checksCtx,
					inner,
					tableName,
					id as string,
					value as Record<string, unknown>,
					undefined,
					isMarkedDangerous(value),
				);
			},
			async replace(...args: unknown[]) {
				const [tableName, id, value] = tableFormArgs('replace', args, 3);
				await writeReplace(
					checksCtx,
					inner,
					tableName,
					id as string,
					value as Record<string, unknown>,
					undefined,
					isMarkedDangerous(value),
				);
			},
			async delete(...args: unknown[]) {
				const [tableName, id] = tableFormArgs('delete', args, 2);
				assertIdInTable(checksCtx, tableName, id);
				await inner.delete(tableName as any, id as any);
			},
		};

		// Extensions and value functions see the verified db, so a write an
		// extension makes is checked too.
		const checksCtx = { ...ctx, db } as unknown as MutationCtxForSchema<SD>;

		return { ...ctx, db, ...escapeHatches } as unknown as VerifiedCtx<Ctx, SD, VC>;
	};

	return {
		wrapDb,
		insert,
		patch,
		replace,
		dangerouslyInsert,
		dangerouslyPatch,
		dangerouslyReplace,
		verify,
		config,
	};
};
