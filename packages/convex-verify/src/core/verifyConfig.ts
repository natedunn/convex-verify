import {
	DataModelFromSchemaDefinition,
	DocumentByName,
	GenericSchema,
	SchemaDefinition,
	TableNamesInDataModel,
} from 'convex/server';
import { GenericId } from 'convex/values';

import {
	applyColumnRules,
	assertIdInTable,
	assertNoFrozenColumns,
	buildColumnsVerifier,
	buildUniqueColumnVerifier,
	buildUniqueRowVerifier,
} from './builtins';
import { runExtensions } from './plugin';
import {
	ConfigRegistry,
	DangerousInsertInput,
	DangerousPatchInput,
	InsertInput,
	MutationCtxForSchema,
	OnFailCallback,
	PatchInput,
	ValidateVerifyConfig,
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
		patchId: string | undefined,
		data: Record<string, unknown>,
		onFail: OnFailCallback<any> | undefined,
		dangerously: boolean,
	) => {
		const base =
			patchId === undefined
				? { ctx, tableName, operation: 'insert' as const, onFail, schema: _schema }
				: { ctx, tableName, operation: 'patch' as const, patchId, onFail, schema: _schema };

		let verifiedData = data;

		if (customExtensions.length > 0) {
			verifiedData = (await runExtensions(customExtensions, {
				...base,
				data: verifiedData,
			})) as typeof verifiedData;
		}

		if (patchId !== undefined && !dangerously) {
			assertNoFrozenColumns(columnsConfig, tableName, verifiedData);
		}

		if (builtins.uniqueRow) {
			verifiedData = await builtins.uniqueRow.verify({ ...base, data: verifiedData } as any);
		}

		if (builtins.uniqueColumn) {
			verifiedData = await builtins.uniqueColumn.verify({ ...base, data: verifiedData } as any);
		}

		return verifiedData;
	};

	const writeInsert = async (
		ctx: MutationCtxForSchema<SD>,
		tableName: string,
		data: Record<string, unknown>,
		onFail: OnFailCallback<any> | undefined,
		dangerously: boolean,
	) => {
		const withColumns = await applyColumnRules(columnsConfig, tableName, data, ctx, {
			operation: 'insert',
			dangerously,
		});
		const verifiedData = await runChecks(ctx, tableName, undefined, withColumns, onFail, dangerously);
		return await ctx.db.insert(tableName as any, verifiedData as any);
	};

	const writePatch = async (
		ctx: MutationCtxForSchema<SD>,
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
		const verifiedData = await runChecks(ctx, tableName, id, withColumns, onFail, dangerously);
		await ctx.db.patch(tableName as any, id as any, verifiedData as any);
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
		(await writeInsert(ctx, tableName, data as any, options?.onFail, false)) as GenericId<TN>;

	/**
	 * Patches a document. `frozen` and `managedByConfigOnly` columns can't be
	 * passed (use `dangerouslyPatch()` to change one); `managedByConfigOnly`
	 * columns that aren't frozen are written again from their `value`.
	 */
	const patch = async <const TN extends TableNamesInDataModel<DataModel>>(
		ctx: MutationCtxForSchema<SD>,
		tableName: TN,
		id: GenericId<TN>,
		data: PatchInput<SD, VC, TN>,
		options?: Options<TN>,
	): Promise<void> => {
		await writePatch(ctx, tableName, id, data as any, options?.onFail, false);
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
		(await writeInsert(ctx, tableName, data as any, options?.onFail, true)) as GenericId<TN>;

	/**
	 * Patches exactly what you pass, including `frozen` and `managedByConfigOnly`
	 * columns: for rare, deliberate fixes. A `managedByConfigOnly` column you
	 * leave out is still written from its `value`. Extensions and uniqueness
	 * checks still run.
	 */
	const dangerouslyPatch = async <const TN extends TableNamesInDataModel<DataModel>>(
		ctx: MutationCtxForSchema<SD>,
		tableName: TN,
		id: GenericId<TN>,
		data: DangerousPatchInput<SD, TN>,
		options?: Options<TN>,
	): Promise<void> => {
		await writePatch(ctx, tableName, id, data as any, options?.onFail, true);
	};

	return {
		insert,
		patch,
		dangerouslyInsert,
		dangerouslyPatch,
		verify,
		config,
	};
};
