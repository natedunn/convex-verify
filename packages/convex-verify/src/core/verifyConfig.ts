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
import { buildLinkAudits } from './linkAudits';
import { buildLinks, type LinkPlan, type LinkWriter } from './links';
import type { AnyLink, LinksParam } from './linkTypes';
import { runExtensions } from './plugin';
import {
	escapeHatches,
	isMarkedCopyWrite,
	isMarkedDangerous,
	isMarkedSkipAllRules,
	tableFormArgs,
} from './verifiedDb';
import {
	ConfigRegistry,
	DataModelForSchema,
	MutationCtxForSchema,
	TriggersLike,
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

	const links = configs.links ? buildLinks(_schema, configs as any) : null;

	const verify = {
		...(builtins.columns ? { columns: builtins.columns.verify } : {}),
		...(builtins.uniqueRow ? { uniqueRow: builtins.uniqueRow.verify } : {}),
		...(builtins.uniqueColumn ? { uniqueColumn: builtins.uniqueColumn.verify } : {}),
		findViolations: buildFindViolations(_schema, configs.uniqueRow as any),
		...(links ? buildLinkAudits(links) : {}),
	} as VerifyRegistry<SD, VC>;

	const config = {
		...(configs.columns ? { columns: configs.columns } : {}),
		...(configs.uniqueRow ? { uniqueRow: configs.uniqueRow } : {}),
		...(configs.uniqueColumn ? { uniqueColumn: configs.uniqueColumn } : {}),
		...(configs.links ? { links: configs.links } : {}),
	} as ConfigRegistry<VC>;

	const customExtensions = (configs.extensions ?? []) as readonly any[];

	/**
	 * Everything after the column rules, the same for every write: custom
	 * extensions, the copies of links, then the uniqueness checks. They run for
	 * the `dangerously*` methods too: they protect the data, not the caller
	 * boundary.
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

		if (links) {
			if (customExtensions.length > 0) {
				links.assertNoCopyColumns(tableName, verifiedData, write.operation, 'extension');
			}
			verifiedData = await links.fillCopies(ctx.db as any, tableName, verifiedData, write);
		}

		if (builtins.uniqueRow) {
			verifiedData = await builtins.uniqueRow.verify({ ...base, data: verifiedData } as any);
		}

		if (builtins.uniqueColumn) {
			verifiedData = await builtins.uniqueColumn.verify({ ...base, data: verifiedData } as any);
		}

		return verifiedData;
	};

	/** What one verified db writes with. */
	type Session = {
		/** The ctx rules get: its db is the verified one. */
		ctx: MutationCtxForSchema<SD>;
		/** The db the verified one writes to. */
		writer: GenericDatabaseWriter<DataModel>;
		/** How often each linked row is read before it's written. */
		readsPerLinkedRow: number;
		/** Writes the linked rows, once the row they follow is written. */
		followUp: (plan: LinkPlan) => void | Promise<void>;
	};

	const writeInsert = async (
		{ ctx, writer }: Session,
		tableName: string,
		data: Record<string, unknown>,
		dangerously: boolean,
	) => {
		links?.assertNoCopyColumns(tableName, data, 'insert', 'caller');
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
		{ ctx, writer, readsPerLinkedRow, followUp }: Session,
		tableName: string,
		id: string,
		data: Record<string, unknown>,
		dangerously: boolean,
	) => {
		assertIdInTable(ctx, tableName, id);
		links?.assertNoCopyColumns(tableName, data, 'patch', 'caller');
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
		const plan = await links?.planChange(
			ctx,
			writer as unknown as LinkWriter,
			tableName,
			id,
			{ operation: 'patch', data: verifiedData },
			readsPerLinkedRow,
		);
		await writer.patch(tableName as any, id as any, verifiedData as any);
		if (plan) await followUp(plan);
	};

	const writeReplace = async (
		{ ctx, writer, readsPerLinkedRow, followUp }: Session,
		tableName: string,
		id: string,
		data: Record<string, unknown>,
		dangerously: boolean,
	) => {
		assertIdInTable(ctx, tableName, id);
		links?.assertNoCopyColumns(tableName, data, 'replace', 'caller');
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
		const plan = await links?.planChange(
			ctx,
			writer as unknown as LinkWriter,
			tableName,
			id,
			{ operation: 'replace', data: verifiedData, current },
			readsPerLinkedRow,
		);
		await writer.replace(tableName as any, id as any, verifiedData as any);
		if (plan) await followUp(plan);
	};

	const writeDelete = async (
		{ ctx, writer, readsPerLinkedRow, followUp }: Session,
		tableName: string,
		id: string,
	) => {
		assertIdInTable(ctx, tableName, id);
		const plan = await links?.planDelete(
			ctx,
			writer as unknown as LinkWriter,
			tableName,
			id,
			readsPerLinkedRow,
		);
		await writer.delete(tableName as any, id as any);
		if (plan) await followUp(plan);
	};

	/**
	 * Triggers holds a lock while it runs a write, so linked rows can't be
	 * written through it from inside that write. They wait here, and a trigger on
	 * the `from` tables writes them once the lock is free. That trigger's ctx is
	 * a copy of the one `wrapDb` made, so the symbol is still on it.
	 */
	type LinkState = { pending: LinkPlan[]; plannedDeletes: Set<string> };
	const linkStateKey = Symbol('convex-verify: links');
	const triggersWithLinks = new WeakSet<TriggersLike>();

	const registerLinkTriggers = (triggers: TriggersLike) => {
		if (!links || triggersWithLinks.has(triggers)) return;
		triggersWithLinks.add(triggers);
		for (const tableName of links.tablesWithDependents) {
			triggers.register(tableName, async (ctx) => {
				const state = ctx[linkStateKey] as LinkState | undefined;
				for (const plan of state?.pending.splice(0) ?? []) {
					await links.applyPlan(ctx.db, plan, {
						refresh: true,
						beforeDelete: (id) => state!.plannedDeletes.add(id),
					});
				}
			});
		}
	};

	/**
	 * Wraps a mutation ctx so `ctx.db.insert`, `ctx.db.patch`, `ctx.db.replace`
	 * and `ctx.db.delete` run the rules and links. Use it in a custom mutation:
	 * `customMutation(rawMutation, customCtx((ctx) => wrapDb(ctx)))`, or call it
	 * in a handler: `const { db } = wrapDb(ctx)`.
	 *
	 * With convex-helpers Triggers, pass them in: `wrapDb(ctx, { triggers })`.
	 * Your triggers then fire for every write, including the ones links make,
	 * and writes made inside triggers are checked too.
	 *
	 * Writes always take the table name; Convex's old id-only forms are refused.
	 * The escape hatches `ctx.dangerouslyInsert/Patch/Replace()` live on `ctx`,
	 * not `ctx.db`, because db wrappers such as Triggers rebuild `ctx.db` with
	 * only Convex's methods. They lift `managedByConfigOnly` and `frozen`, and
	 * extensions, links and uniqueness checks still run. With
	 * `{ skipAllRules: true }` they skip convex-verify entirely.
	 */
	const wrapDb = <Ctx extends { db: GenericDatabaseWriter<DataModel> }>(
		ctx: Ctx,
		options: { triggers?: TriggersLike } = {},
	): VerifiedCtx<Ctx, SD, VC> => {
		const inner = ctx.db;
		const linkState: LinkState = { pending: [], plannedDeletes: new Set() };

		// Writes run one at a time, so rules see the writes before them even in a
		// `Promise.all`: two inserts of the same unique value would otherwise both
		// check before either writes.
		let lastWrite: Promise<unknown> = Promise.resolve();
		const oneAtATime = <T>(write: () => Promise<T>): Promise<T> => {
			const result = lastWrite.then(write);
			lastWrite = result.catch(() => {});
			return result;
		};

		const buildDb = (session: () => Session, run: <T>(write: () => Promise<T>) => Promise<T>) => ({
			get: inner.get.bind(inner),
			query: inner.query.bind(inner),
			normalizeId: inner.normalizeId.bind(inner),
			system: inner.system,
			vars: inner.vars,
			async insert(...args: unknown[]) {
				const [tableName, value] = tableFormArgs('insert', args, 2);
				return await run(async () =>
					isMarkedSkipAllRules(value)
						? await inner.insert(tableName as any, value as any)
						: await writeInsert(
								session(),
								tableName,
								value as Record<string, unknown>,
								isMarkedDangerous(value),
							),
				);
			},
			async patch(...args: unknown[]) {
				const [tableName, id, value] = tableFormArgs('patch', args, 3);
				await run(async () =>
					isMarkedSkipAllRules(value) || isMarkedCopyWrite(value)
						? await inner.patch(tableName as any, id as any, value as any)
						: await writePatch(
								session(),
								tableName,
								id as string,
								value as Record<string, unknown>,
								isMarkedDangerous(value),
							),
				);
			},
			async replace(...args: unknown[]) {
				const [tableName, id, value] = tableFormArgs('replace', args, 3);
				await run(async () =>
					isMarkedSkipAllRules(value)
						? await inner.replace(tableName as any, id as any, value as any)
						: await writeReplace(
								session(),
								tableName,
								id as string,
								value as Record<string, unknown>,
								isMarkedDangerous(value),
							),
				);
			},
			async delete(...args: unknown[]) {
				const [tableName, id] = tableFormArgs('delete', args, 2);
				await run(async () =>
					// A delete that's already part of a plan: its own links are in it too.
					linkState.plannedDeletes.delete(id as string)
						? await inner.delete(tableName as any, id as any)
						: await writeDelete(session(), tableName, id as string),
				);
			},
		});

		const writeLinkedRowsNow = (plan: LinkPlan) =>
			links!.applyPlan(inner as unknown as LinkWriter, plan, { refresh: false });

		// Extensions and value functions see a verified db too, so a write an
		// extension makes is checked. It writes straight to the inner db, and runs
		// inside another write, so it can't wait its turn.
		const checksDb = buildDb(
			() => ({ ctx: checksCtx, writer: inner, readsPerLinkedRow: 1, followUp: writeLinkedRowsNow }),
			(write) => write(),
		);
		const checksCtx = { ...ctx, db: checksDb } as unknown as MutationCtxForSchema<SD>;

		const { triggers } = options;
		const db = buildDb(
			() => ({
				ctx: checksCtx,
				writer: inner,
				readsPerLinkedRow: triggers ? 2 : 1,
				followUp: triggers ? (plan) => void linkState.pending.push(plan) : writeLinkedRowsNow,
			}),
			oneAtATime,
		);

		const verified = { ...ctx, db, ...escapeHatches, [linkStateKey]: linkState };
		if (triggers) registerLinkTriggers(triggers);
		return (triggers ? triggers.wrapDB(verified) : verified) as unknown as VerifiedCtx<Ctx, SD, VC>;
	};

	return {
		wrapDb,
		verify,
		config,
	};
};
