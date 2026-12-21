import { DataModelFromSchemaDefinition, GenericSchema, SchemaDefinition } from 'convex/server';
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
import { buildFindViolations } from './findViolations';
import { runExtensions } from './plugin';
import { escapeHatches, isMarkedDangerous, isMarkedSkipAllRules, tableFormArgs } from './verifiedDb';
import {
	ConfigRegistry,
	MutationCtxForSchema,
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
		findViolations: buildFindViolations(_schema, configs.uniqueRow as any),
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
		dangerously: boolean,
	) => {
		const base =
			write.operation === 'insert'
				? { ctx, tableName, operation: 'insert' as const, schema: _schema }
				: {
						ctx,
						tableName,
						operation: write.operation,
						patchId: write.id,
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
			dangerously,
		);
		await writer.replace(tableName as any, id as any, verifiedData as any);
	};

	/**
	 * Wraps a mutation ctx so `ctx.db.insert`, `ctx.db.patch` and `ctx.db.replace`
	 * run the rules. Use it in a custom mutation:
	 * `customMutation(rawMutation, customCtx((ctx) => wrapDb(ctx)))`, or call it
	 * in a handler: `const { db } = wrapDb(ctx)`.
	 * With convex-helpers Triggers, wrap convex-verify first:
	 * `triggers.wrapDB(wrapDb(ctx))`, so writes made inside triggers are checked too.
	 *
	 * Writes always take the table name; Convex's old id-only forms are refused.
	 * The escape hatches `ctx.dangerouslyInsert/Patch/Replace()` live on `ctx`,
	 * not `ctx.db`, because db wrappers such as Triggers rebuild `ctx.db` with
	 * only Convex's methods. They lift `managedByConfigOnly` and `frozen`, and
	 * extensions and uniqueness checks still run. With `{ skipAllRules: true }`
	 * they skip convex-verify entirely.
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
				if (isMarkedSkipAllRules(value)) {
					return await inner.insert(tableName as any, value as any);
				}
				return await writeInsert(
					checksCtx,
					inner,
					tableName,
					value as Record<string, unknown>,
					isMarkedDangerous(value),
				);
			},
			async patch(...args: unknown[]) {
				const [tableName, id, value] = tableFormArgs('patch', args, 3);
				if (isMarkedSkipAllRules(value)) {
					return await inner.patch(tableName as any, id as any, value as any);
				}
				await writePatch(
					checksCtx,
					inner,
					tableName,
					id as string,
					value as Record<string, unknown>,
					isMarkedDangerous(value),
				);
			},
			async replace(...args: unknown[]) {
				const [tableName, id, value] = tableFormArgs('replace', args, 3);
				if (isMarkedSkipAllRules(value)) {
					return await inner.replace(tableName as any, id as any, value as any);
				}
				await writeReplace(
					checksCtx,
					inner,
					tableName,
					id as string,
					value as Record<string, unknown>,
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
		verify,
		config,
	};
};
