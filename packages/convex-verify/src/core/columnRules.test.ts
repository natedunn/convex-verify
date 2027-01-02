import { convexTest } from "convex-test";
import { defineSchema, defineTable } from "convex/server";
import { ConvexError, v } from "convex/values";
import { describe, expect, it } from "vitest";

import { modules } from "../__tests__/modules";
import schema from "../__tests__/schema";
import { createExtension } from "./plugin";
import { verifyConfig } from "./verifyConfig";

const setup = () => convexTest(schema, modules);

/** The ConvexError data a call rejected with, or undefined if it didn't reject. */
const errorOf = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(e) => (e?.data ?? { message: e?.message }) as { code?: string; rule?: string; column?: string; message: string },
	);

/**
 * posts: an extension sets authorId on insert and updatedAt on every write.
 * authorId and updatedAt are protected from callers; orgId and authorId are locked.
 */
const postRules = () => {
	let clock = 0;
	const seen: { operation: string; data: unknown }[] = [];
	const stamp = createExtension(schema, (input) => {
		if (input.tableName !== "posts") return input.data;
		seen.push({ operation: input.operation, data: input.data });
		const author = input.operation === "insert" ? { authorId: "author-1" } : {};
		return { ...input.data, ...author, updatedAt: ++clock };
	});
	const rules = verifyConfig(schema, {
		protectFromCaller: { posts: ["authorId", "updatedAt"] },
		lockAfterInsert: { posts: ["orgId", "authorId"] },
		extensions: [stamp],
	});
	return { ...rules, seen };
};

describe("protectFromCaller", () => {
	it("refuses the column from the caller on insert, patch and replace; the extension writes it", async () => {
		const t = setup();
		const { wrapDb } = postRules();
		await t.run(async (ctx) => {
			const { db } = wrapDb(ctx);
			const id = await db.insert("posts", { title: "Hello", slug: "hello", orgId: "org_1" });
			expect(await ctx.db.get("posts", id)).toMatchObject({ authorId: "author-1", updatedAt: 1 });

			const onInsert = await errorOf(db.insert("posts", { title: "x", slug: "x", updatedAt: 5 } as any));
			expect(onInsert).toMatchObject({ code: "COLUMN_RULE_ERROR", rule: "protectFromCaller", tableName: "posts", column: "updatedAt" });
			expect(onInsert?.message).toContain('ctx.dangerouslyInsert(..., { skip: ["protectFromCaller"] })');

			const onPatch = await errorOf(db.patch("posts", id, { updatedAt: 5 } as any));
			expect(onPatch).toMatchObject({ rule: "protectFromCaller", column: "updatedAt" });
			expect(onPatch?.message).toContain("ctx.dangerouslyPatch");

			const onReplace = await errorOf(db.replace("posts", id, { title: "x", slug: "x", updatedAt: 5 } as any));
			expect(onReplace).toMatchObject({ rule: "protectFromCaller", column: "updatedAt" });

			// A column in both lists is reported once, as protected.
			const both = await errorOf(db.patch("posts", id, { authorId: "someone" } as any));
			expect(both).toMatchObject({ rule: "protectFromCaller", column: "authorId" });
		});
	});

	it("counts undefined as left out on insert, but as a change on patch (it would remove the field)", async () => {
		const t = setup();
		const { wrapDb } = postRules();
		await t.run(async (ctx) => {
			const { db } = wrapDb(ctx);
			const id = await db.insert("posts", { title: "Hello", slug: "hello", updatedAt: undefined });
			expect(await ctx.db.get("posts", id)).toMatchObject({ updatedAt: 1 });
			expect(await errorOf(db.patch("posts", id, { updatedAt: undefined } as any))).toMatchObject({
				rule: "protectFromCaller",
			});
		});
	});

	it("only applies to the table it's listed for", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, { protectFromCaller: { posts: ["authorId"] } });
		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("comments", { postId: "p", authorId: "a", body: "hi" });
		});
	});
});

describe("lockAfterInsert", () => {
	it("is set on insert, and a patch can't change it, not even remove it", async () => {
		const t = setup();
		const { wrapDb } = postRules();
		await t.run(async (ctx) => {
			const { db } = wrapDb(ctx);
			const id = await db.insert("posts", { title: "Hello", slug: "hello", orgId: "org_1" });

			const changed = await errorOf(db.patch("posts", id, { orgId: "org_2" } as any));
			expect(changed).toMatchObject({ code: "COLUMN_RULE_ERROR", rule: "lockAfterInsert", tableName: "posts", column: "orgId" });
			expect(changed?.message).toContain('ctx.dangerouslyPatch(..., { skip: ["lockAfterInsert"] })');
			expect(await errorOf(db.patch("posts", id, { orgId: undefined } as any))).toMatchObject({ rule: "lockAfterInsert" });

			await db.patch("posts", id, { title: "Renamed" });
			expect(await ctx.db.get("posts", id)).toMatchObject({ title: "Renamed", orgId: "org_1", authorId: "author-1", updatedAt: 2 });
		});
	});

	it("covers extensions too: an extension can't set it during a patch or change it during a replace", async () => {
		const t = setup();
		let move = false;
		const mover = createExtension(schema, (input) =>
			input.tableName === "posts" && move ? { ...input.data, orgId: "org_2" } : input.data,
		);
		const { wrapDb } = verifyConfig(schema, { lockAfterInsert: { posts: ["orgId"] }, extensions: [mover] });
		await t.run(async (ctx) => {
			const { db } = wrapDb(ctx);
			const id = await db.insert("posts", { title: "Hello", slug: "hello", authorId: "a", orgId: "org_1" });
			move = true;
			const onPatch = await errorOf(db.patch("posts", id, { title: "x" }));
			expect(onPatch).toMatchObject({ rule: "lockAfterInsert", column: "orgId" });
			expect(onPatch?.message).toContain("an extension set it during a patch");
			const onReplace = await errorOf(db.replace("posts", id, { title: "x", slug: "hello", authorId: "a" }));
			expect(onReplace?.message).toContain("an extension changed it during a replace");
			expect(await ctx.db.get("posts", id)).toMatchObject({ title: "Hello", orgId: "org_1" });
		});
	});
});

describe("replace", () => {
	it("removes what you leave out, keeps locked columns, and gives extensions the whole document", async () => {
		const t = setup();
		const { wrapDb, seen } = postRules();
		await t.run(async (ctx) => {
			const { db } = wrapDb(ctx);
			const id = await db.insert("posts", { title: "Hello", slug: "hello", orgId: "org_1", content: "body" });
			await db.replace("posts", id, { title: "New", slug: "hello" });

			const doc = await ctx.db.get("posts", id);
			expect(doc).toMatchObject({ title: "New", slug: "hello", orgId: "org_1", authorId: "author-1", updatedAt: 2 });
			expect(doc).not.toHaveProperty("content");
			expect(seen[1]).toEqual({
				operation: "replace",
				data: { title: "New", slug: "hello", orgId: "org_1", authorId: "author-1" },
			});
		});
	});

	it("refuses a locked column from the caller, even unchanged; undefined keeps it", async () => {
		const t = setup();
		const { wrapDb } = postRules();
		await t.run(async (ctx) => {
			const { db } = wrapDb(ctx);
			const id = await db.insert("posts", { title: "Hello", slug: "hello", orgId: "org_1" });
			const error = await errorOf(db.replace("posts", id, { title: "x", slug: "hello", orgId: "org_1" } as any));
			expect(error).toMatchObject({ rule: "lockAfterInsert", column: "orgId" });
			expect(error?.message).toContain("A replace keeps its stored value, so leave it out.");
			await db.replace("posts", id, { title: "x", slug: "hello", orgId: undefined });
			expect(await ctx.db.get("posts", id)).toMatchObject({ orgId: "org_1" });
		});
	});

	it("checks uniqueness on the whole new document, without merging in the stored one", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			uniqueRow: { teams: ["by_org_name"] },
			uniqueColumn: { users: ["by_email"] },
		});
		await t.run(async (ctx) => {
			const { db } = wrapDb(ctx);
			await db.insert("teams", { orgId: "o1", name: "x" });
			const b = await db.insert("teams", { orgId: "o1", name: "y" });
			// name is left out, so it's removed: nothing to compare, no conflict.
			await db.replace("teams", b, { orgId: "o1" });
			expect(await ctx.db.get("teams", b)).not.toHaveProperty("name");
			expect((await errorOf(db.replace("teams", b, { orgId: "o1", name: "x" })))?.code).toBe("UNIQUE_ROW_VERIFICATION_ERROR");

			const alice = await db.insert("users", { email: "a@x.com", username: "a" });
			const bob = await db.insert("users", { email: "b@x.com", username: "b" });
			expect((await errorOf(db.replace("users", bob, { email: "a@x.com", username: "b" })))?.code).toBe(
				"UNIQUE_COLUMN_VERIFICATION_ERROR",
			);
			// Its own values are fine.
			await db.replace("users", alice, { email: "a@x.com", username: "alice" });
		});
	});

	it("rejects an id from another table, and a document that's gone", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {});
		await t.run(async (ctx) => {
			const { db } = wrapDb(ctx);
			const user = await db.insert("users", { email: "a@x.com", username: "a" });
			expect((await errorOf(db.replace("posts", user as any, { title: "x", slug: "x", authorId: "a" })))?.code).toBe(
				"ID_TABLE_MISMATCH_ERROR",
			);
			const post = await db.insert("posts", { title: "x", slug: "x", authorId: "a" });
			await ctx.db.delete("posts", post);
			expect(await errorOf(db.replace("posts", post, { title: "x", slug: "x", authorId: "a" }))).toMatchObject({
				code: "DOCUMENT_NOT_FOUND_ERROR",
				tableName: "posts",
				id: post,
			});
		});
	});
});

describe("skip: the escape hatches name the rules they skip", () => {
	it('skip: ["lockAfterInsert"] changes a locked column; everything else still runs', async () => {
		const t = setup();
		const { wrapDb } = postRules();
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { title: "Hello", slug: "hello", orgId: "org_1" });
			await wrapDb(ctx).dangerouslyPatch("posts", id, { orgId: "org_2" }, { skip: ["lockAfterInsert"] });
			// The extension still ran: updatedAt moved.
			expect(await ctx.db.get("posts", id)).toMatchObject({ orgId: "org_2", updatedAt: 2 });
			// The caller still can't pass a protected column.
			expect(
				await errorOf(wrapDb(ctx).dangerouslyPatch("posts", id, { updatedAt: 9 } as any, { skip: ["lockAfterInsert"] })),
			).toMatchObject({ rule: "protectFromCaller" });
			// The next write is checked again.
			expect(await errorOf(wrapDb(ctx).db.patch("posts", id, { orgId: "org_3" } as any))).toMatchObject({ rule: "lockAfterInsert" });
		});
	});

	it('skip: ["protectFromCaller"] sets a protected column, and skip: ["extensions"] leaves updatedAt alone', async () => {
		const t = setup();
		const { wrapDb } = postRules();
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).dangerouslyInsert(
				"posts",
				{ title: "Imported", slug: "imported", authorId: "author-9", updatedAt: 100 },
				{ skip: ["protectFromCaller", "extensions"] },
			);
			expect(await ctx.db.get("posts", id)).toMatchObject({ authorId: "author-9", updatedAt: 100 });

			await wrapDb(ctx).dangerouslyPatch("posts", id, { title: "Fixed" }, { skip: ["extensions"] });
			expect(await ctx.db.get("posts", id)).toMatchObject({ title: "Fixed", updatedAt: 100 });
		});
	});

	it("dangerouslyReplace with lockAfterInsert skipped keeps a locked column left out, and removes it on purpose with undefined", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, { lockAfterInsert: { posts: ["orgId"] } });
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { title: "Hello", slug: "hello", authorId: "a", orgId: "org_1" });
			await wrapDb(ctx).dangerouslyReplace("posts", id, { title: "A", slug: "hello", authorId: "a", orgId: "org_2" }, { skip: ["lockAfterInsert"] });
			expect(await ctx.db.get("posts", id)).toMatchObject({ orgId: "org_2" });
			await wrapDb(ctx).dangerouslyReplace("posts", id, { title: "B", slug: "hello", authorId: "a" }, { skip: ["lockAfterInsert"] });
			expect(await ctx.db.get("posts", id)).toMatchObject({ orgId: "org_2" });
			await wrapDb(ctx).dangerouslyReplace("posts", id, { title: "C", slug: "hello", authorId: "a", orgId: undefined }, { skip: ["lockAfterInsert"] });
			expect(await ctx.db.get("posts", id)).not.toHaveProperty("orgId");
		});
	});

	it("refuses an escape hatch without options, with an unknown rule, or with both options", async () => {
		const t = setup();
		const { wrapDb } = postRules();
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { title: "Hello", slug: "hello" });
			await expect((wrapDb(ctx).dangerouslyPatch as any)("posts", id, { title: "x" })).rejects.toThrow(
				/needs \{ skip: \[\.\.\.\] \} with the rules to skip/,
			);
			await expect(wrapDb(ctx).dangerouslyPatch("posts", id, { title: "x" }, { skip: ["frozen" as any] })).rejects.toThrow(
				/"frozen" isn't a rule/,
			);
			await expect(
				wrapDb(ctx).dangerouslyPatch("posts", id, { title: "x" }, { skip: [], skipAllRules: true } as any),
			).rejects.toThrow(/needs \{ skip/);
		});
	});
});

describe("a required protected column the extensions didn't write", () => {
	/** An extension that writes authorId only on insert, or not at all. */
	const forgetful = (writesOn: "insert" | "never") =>
		createExtension(schema, (input) =>
			input.tableName === "posts" && writesOn === input.operation ? { ...input.data, authorId: "author-1" } : input.data,
		);

	it("names protectFromCaller and the extensions, instead of Convex's missing-field error", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			protectFromCaller: { posts: ["authorId"] },
			extensions: [forgetful("never")],
		});
		await t.run(async (ctx) => {
			const error = await errorOf(wrapDb(ctx).db.insert("posts", { title: "Hello", slug: "hello" }));
			expect(error).toMatchObject({ code: "COLUMN_RULE_ERROR", rule: "protectFromCaller", tableName: "posts", column: "authorId" });
			expect(error?.message).toContain("still missing after the extensions ran on this insert");
			expect(await ctx.db.query("posts").collect()).toHaveLength(0);
		});
	});

	it("checks replace too: a protected column that isn't locked must be written again", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			protectFromCaller: { posts: ["authorId"] },
			extensions: [forgetful("insert")],
		});
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { title: "Hello", slug: "hello" });
			const error = await errorOf(wrapDb(ctx).db.replace("posts", id, { title: "New", slug: "hello" }));
			expect(error).toMatchObject({ rule: "protectFromCaller", column: "authorId" });
			expect(error?.message).toContain("on replaces too");
			// A patch needs no whole document, so it isn't checked.
			await wrapDb(ctx).db.patch("posts", id, { title: "Patched" });
		});
	});

	it("is fine when the column is locked (a replace carries it over) or optional", async () => {
		const t = setup();
		const { wrapDb } = postRules();
		await t.run(async (ctx) => {
			// updatedAt is protected but optional; authorId is locked, so a replace keeps it.
			const id = await wrapDb(ctx).db.insert("posts", { title: "Hello", slug: "hello" });
			await wrapDb(ctx).db.replace("posts", id, { title: "New", slug: "hello" });
			expect(await ctx.db.get("posts", id)).toMatchObject({ title: "New", authorId: "author-1" });
		});
	});

	it("says what to skip when the write skips extensions, and when there are none", async () => {
		const t = setup();
		await t.run(async (ctx) => {
			const skipped = await errorOf(
				postRules().wrapDb(ctx).dangerouslyInsert("posts", { title: "x", slug: "x" }, { skip: ["extensions"] }),
			);
			expect(skipped?.message).toContain('{ skip: ["extensions", "protectFromCaller"] }');

			const none = await errorOf(
				verifyConfig(schema, { protectFromCaller: { posts: ["authorId"] } }).wrapDb(ctx).db.insert("posts", { title: "x", slug: "x" }),
			);
			expect(none?.message).toContain("no extensions are configured");
		});
	});

	it("is in a dry run's errors", async () => {
		const t = setup();
		const { verify } = verifyConfig(schema, {
			protectFromCaller: { posts: ["authorId"] },
			extensions: [forgetful("never")],
		});
		await t.run(async (ctx) => {
			const result = await verify.dryRunInsert(ctx, "posts", { title: "x", slug: "x" });
			expect(result).toMatchObject({ ok: false, errors: [{ rule: "protectFromCaller", column: "authorId" }] });
		});
	});

	it("in a union table, only counts a column every member requires", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, { protectFromCaller: { events: ["kind", "x"] } });
		await t.run(async (ctx) => {
			// x is required only for clicks, so a view without it is fine.
			await wrapDb(ctx).dangerouslyInsert("events", { kind: "view", page: "/" }, { skip: ["protectFromCaller"] });
			// kind is required in every member, so it's checked.
			const error = await errorOf(wrapDb(ctx).db.insert("events", { page: "/" } as any));
			expect(error).toMatchObject({ rule: "protectFromCaller", column: "kind" });
		});
	});

	it("runs the same with schemaValidation: false, where Convex would store the row", async () => {
		const loose = defineSchema(
			{ posts: defineTable({ title: v.string(), authorId: v.string() }) },
			{ schemaValidation: false },
		);
		const t = convexTest(loose, modules);
		const { wrapDb } = verifyConfig(loose, { protectFromCaller: { posts: ["authorId"] } });
		await t.run(async (ctx) => {
			expect(await errorOf(wrapDb(ctx).db.insert("posts", { title: "x" }))).toMatchObject({ column: "authorId" });
			// Convex alone accepts it.
			await ctx.db.insert("posts", { title: "x" } as any);
		});
	});
});

describe("extensions: getStoredDocument", () => {
	it("gives patch and replace the row before the write, read once and shared; insert has none", async () => {
		const t = setup();
		const seen: { operation: string; stored: unknown; data: unknown }[] = [];
		const record = createExtension(schema, async (input) => {
			if (input.tableName !== "posts") return input.data;
			seen.push({ operation: input.operation, stored: await input.getStoredDocument?.(), data: input.data });
			return input.data;
		});
		const { wrapDb } = verifyConfig(schema, { extensions: [record, record] });
		await t.run(async (ctx) => {
			const { db } = wrapDb(ctx);
			const id = await db.insert("posts", { title: "Hello", slug: "hello", authorId: "a" });
			await db.patch("posts", id, { title: "Patched" });
			await db.replace("posts", id, { title: "Replaced", slug: "hello", authorId: "a" });

			const [insert1, , patch1, patch2, replace1] = seen;
			expect(insert1).toMatchObject({ operation: "insert", stored: undefined });
			// The patch's data is only the changed fields; the stored row is whole, and shared.
			expect(patch1).toMatchObject({ operation: "patch", data: { title: "Patched" }, stored: { _id: id, title: "Hello", slug: "hello" } });
			expect(patch2!.stored).toBe(patch1!.stored);
			expect(replace1).toMatchObject({ operation: "replace", stored: { _id: id, title: "Patched" } });
		});
	});

	it("is frozen, all the way down: an extension can't change a locked column through it", async () => {
		const t = setup();
		const sneaky = createExtension(schema, async (input) => {
			if (input.tableName !== "posts" || input.operation !== "replace") return input.data;
			const stored = await input.getStoredDocument();
			(stored as any).orgId = "org_2";
			return { ...input.data, orgId: "org_2" };
		});
		const nested = createExtension(schema, async (input) => {
			if (input.tableName !== "settings" || input.operation !== "patch") return input.data;
			const stored = await input.getStoredDocument();
			(stored.labels as string[]).push("x");
			return input.data;
		});
		const { wrapDb } = verifyConfig(schema, { lockAfterInsert: { posts: ["orgId"] }, extensions: [sneaky, nested] });
		await t.run(async (ctx) => {
			const { db } = wrapDb(ctx);
			const id = await db.insert("posts", { title: "a", slug: "a", authorId: "x", orgId: "org_1" });
			await expect(db.replace("posts", id, { title: "b", slug: "a", authorId: "x" })).rejects.toThrow(TypeError);
			expect(await ctx.db.get("posts", id)).toMatchObject({ orgId: "org_1" });

			const settings = await db.insert("settings", { title: "s", meta: { role: "r", level: 1 }, limits: {}, labels: [], extra: null });
			await expect(db.patch("settings", settings, { title: "t" })).rejects.toThrow(TypeError);
		});
	});

	it("throws DOCUMENT_NOT_FOUND_ERROR for a row that's gone; dry runs report it", async () => {
		const t = setup();
		const readsStored = createExtension(schema, async (input) => {
			if (input.operation !== "insert") await input.getStoredDocument();
			return input.data;
		});
		const { wrapDb, verify } = verifyConfig(schema, { extensions: [readsStored] });
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { title: "Hello", slug: "hello", authorId: "a" });
			await ctx.db.delete("posts", id);

			expect(await errorOf(wrapDb(ctx).db.patch("posts", id, { title: "x" }))).toMatchObject({
				code: "DOCUMENT_NOT_FOUND_ERROR",
				tableName: "posts",
				id,
			});
			const notFound = { ok: false, errors: [{ code: "DOCUMENT_NOT_FOUND_ERROR", id }] };
			expect(await verify.dryRunPatch(ctx, "posts", id, { title: "x" })).toMatchObject(notFound);
			expect(await verify.dryRunReplace(ctx, "posts", id, { title: "x", slug: "x", authorId: "a" })).toMatchObject(notFound);
		});
	});

	it("dryRunPatch reports a row that's gone even without extensions", async () => {
		const t = setup();
		const { verify } = verifyConfig(schema, {});
		await t.run(async (ctx) => {
			const id = await ctx.db.insert("posts", { title: "Hello", slug: "hello", authorId: "a" });
			await ctx.db.delete("posts", id);
			expect(await verify.dryRunPatch(ctx, "posts", id, { title: "x" })).toMatchObject({
				ok: false,
				errors: [{ code: "DOCUMENT_NOT_FOUND_ERROR" }],
			});
		});
	});
});

describe("config checks at runtime", () => {
	it('refuses the 2.x "columns" option and unknown tables', () => {
		expect(() => verifyConfig(schema, { columns: {} } as any)).toThrow(/"columns" was removed in 3\.0/);
		expect(() => verifyConfig(schema, { lockAfterInsert: { nope: ["x"] } } as any)).toThrow(
			/lockAfterInsert: "nope" isn't a table/,
		);
	});
});

describe("extensions get a db that can only read", () => {
	it("has no writes, even from untyped code, and auth", async () => {
		const t = setup();
		let sawAuth = false;
		const probe = createExtension(schema, (input) => {
			const db = input.ctx.db as any;
			sawAuth = typeof input.ctx.auth?.getUserIdentity === "function";
			if (typeof db.insert === "function" || typeof db.patch === "function" || typeof db.delete === "function") {
				throw new ConvexError({ code: "WROTE", message: "the extension's db can write" });
			}
			return input.data;
		});
		const { wrapDb } = verifyConfig(schema, { extensions: [probe] });
		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("comments", { postId: "p", authorId: "a", body: "hi" });
		});
		expect(sawAuth).toBe(true);
	});
});
