/**
 * Writes that tried to get past a rule, and checks that disagreed with the
 * write they check. Each test is one finding of the 3.0 review.
 */
import { convexTest } from "convex-test";
import { defineSchema } from "convex/server";
import { describe, expect, it } from "vitest";

import linksSchema from "../__tests__/linksSchema";
import { modules } from "../__tests__/modules";
import schema from "../__tests__/schema";
import { createExtension } from "./plugin";
import { verifyConfig } from "./verifyConfig";

const errorOf = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(e) => (e?.data ?? { message: e?.message }) as { code?: string; rule?: string; column?: string; message: string },
	);

const bytes = (...values: number[]) => new Uint8Array(values).buffer;

describe("lockAfterInsert can't be got past by an extension", () => {
	it("on a patch, even when the extension changes input.data in place", async () => {
		const t = convexTest(schema, modules);
		const inPlace = createExtension(schema, (input) => {
			if (input.tableName === "posts" && input.operation === "patch") {
				(input.data as Record<string, unknown>).orgId = "org_2";
			}
			return input.data;
		});
		const { wrapDb } = verifyConfig(schema, { lockAfterInsert: { posts: ["orgId"] }, extensions: [inPlace] });
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { title: "a", slug: "a", authorId: "x", orgId: "org_1" });
			expect(await errorOf(wrapDb(ctx).db.patch("posts", id, { title: "b" }))).toMatchObject({
				rule: "lockAfterInsert",
				column: "orgId",
			});
			expect(await ctx.db.get("posts", id)).toMatchObject({ orgId: "org_1" });
		});
	});

	it("on a replace, even when the extension changes a carried nested value in place", async () => {
		const t = convexTest(schema, modules);
		const inPlace = createExtension(schema, (input) => {
			if (input.tableName === "settings" && input.operation === "replace") {
				(input.data.meta as { role: string }).role = "admin";
				(input.data.labels as string[]).push("x");
			}
			return input.data;
		});
		const { wrapDb } = verifyConfig(schema, { lockAfterInsert: { settings: ["meta", "labels"] }, extensions: [inPlace] });
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("settings", { title: "s", meta: { role: "user", level: 1 }, limits: {}, labels: [], extra: null });
			expect(await errorOf(wrapDb(ctx).db.replace("settings", id, { title: "t", limits: {}, extra: null }))).toMatchObject({
				rule: "lockAfterInsert",
				column: "meta",
			});
			expect(await ctx.db.get("settings", id)).toMatchObject({ meta: { role: "user" }, labels: [] });
		});
	});

	it("on a replace, bytes and an empty object aren't the same value", async () => {
		const t = convexTest(schema, modules);
		const swap = createExtension(schema, (input) =>
			input.tableName === "settings" && input.operation === "replace" ? { ...input.data, extra: {} } : input.data,
		);
		const { wrapDb } = verifyConfig(schema, { lockAfterInsert: { settings: ["extra"] }, extensions: [swap] });
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("settings", { title: "s", meta: { role: "r", level: 1 }, limits: {}, labels: [], extra: bytes(1, 2) });
			expect(
				await errorOf(wrapDb(ctx).db.replace("settings", id, { title: "t", meta: { role: "r", level: 1 }, limits: {}, labels: [] })),
			).toMatchObject({ rule: "lockAfterInsert", column: "extra" });
		});
	});
});

describe("a column in both lists needs both skipped to change it", () => {
	it("dangerouslyReplace with only lockAfterInsert skipped keeps it, even given as undefined", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			protectFromCaller: { posts: ["orgId"] },
			lockAfterInsert: { posts: ["orgId"] },
		});
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).dangerouslyInsert("posts", { title: "a", slug: "a", authorId: "x", orgId: "org_1" }, { skip: ["protectFromCaller"] });
			await wrapDb(ctx).dangerouslyReplace("posts", id, { title: "b", slug: "a", authorId: "x", orgId: undefined } as any, { skip: ["lockAfterInsert"] });
			expect(await ctx.db.get("posts", id)).toMatchObject({ title: "b", orgId: "org_1" });

			await wrapDb(ctx).dangerouslyReplace("posts", id, { title: "c", slug: "a", authorId: "x", orgId: undefined }, { skip: ["lockAfterInsert", "protectFromCaller"] });
			expect(await ctx.db.get("posts", id)).not.toHaveProperty("orgId");
		});
	});
});

describe("links check the target's table", () => {
	const loose = defineSchema(linksSchema.tables, { schemaValidation: false });
	const links = [
		{ from: "profiles", to: "posts", linkColumn: "authorProfileId" },
		{ from: "posts", to: "comments", linkColumn: "postId" },
		{ from: "profiles", to: "comments", linkColumn: "authorProfileId" },
	] as const;

	it("a patch pointing a link at the written row itself counts only when the link is to its own table", async () => {
		const t = convexTest(linksSchema, modules);
		const { verify } = verifyConfig(linksSchema, { links: [...links] });
		await t.run(async (ctx) => {
			const post = await ctx.db.insert("posts", { title: "a", slug: "a" });
			const result = await verify.dryRunPatch(ctx, "posts", post, { authorProfileId: post as any });
			expect(result).toMatchObject({ ok: false, errors: [{ code: "LINK_TARGET_MISSING", column: "authorProfileId" }] });
		});
	});

	it("an id from another table, or not an id, is a missing target, not a crash", async () => {
		const t = convexTest(linksSchema, modules);
		const { verify } = verifyConfig(linksSchema, { links: [...links] });
		await t.run(async (ctx) => {
			const profile = await ctx.db.insert("profiles", { username: "nate" });
			for (const postId of [profile, "not-an-id"]) {
				const result = await verify.dryRunInsert(ctx, "comments", { postId: postId as any, text: "hi" });
				expect(result).toMatchObject({ ok: false, errors: [{ code: "LINK_TARGET_MISSING", column: "postId" }] });
			}
		});
	});

	it("findBrokenLinks reports an id from another table, even one another link column holds", async () => {
		const t = convexTest(loose, modules);
		const { verify } = verifyConfig(loose, { links: [...links] });
		await t.run(async (ctx) => {
			const profile = await ctx.db.insert("profiles", { username: "nate" });
			await ctx.db.insert("comments", { postId: profile as any, authorProfileId: profile, text: "hi" });
			await ctx.db.insert("comments", { postId: "not-an-id" as any, text: "hi" });
			const { page } = await verify.findBrokenLinks(ctx, "comments", { numItems: 10, cursor: null });
			expect(page.map((broken) => broken.linkColumn)).toEqual(["postId", "postId"]);
		});
	});
});

describe("dry runs agree with the write", () => {
	it("dryRunReplace reports a locked column from the caller once, not also as an extension's", async () => {
		const t = convexTest(schema, modules);
		const { verify } = verifyConfig(schema, { lockAfterInsert: { posts: ["orgId"] } });
		await t.run(async (ctx) => {
			const id = await ctx.db.insert("posts", { title: "a", slug: "a", authorId: "x", orgId: "org_1" });
			const result = await verify.dryRunReplace(ctx, "posts", id, { title: "b", slug: "a", authorId: "x", orgId: "org_2" } as any);
			expect(result).toMatchObject({ ok: false });
			expect((result as { errors: unknown[] }).errors).toHaveLength(1);
		});
	});

	it("dryRunDelete reports a row that's gone", async () => {
		const t = convexTest(schema, modules);
		const { verify } = verifyConfig(schema, {});
		await t.run(async (ctx) => {
			const id = await ctx.db.insert("posts", { title: "a", slug: "a", authorId: "x" });
			await ctx.db.delete("posts", id);
			expect(await verify.dryRunDelete(ctx, "posts", id)).toMatchObject({
				ok: false,
				errors: [{ code: "DOCUMENT_NOT_FOUND_ERROR" }],
			});
		});
	});

	it("refuses options a dry run doesn't take, instead of running every rule", async () => {
		const t = convexTest(schema, modules);
		const { verify } = verifyConfig(schema, {});
		await t.run(async (ctx) => {
			const value = { title: "a", slug: "a", authorId: "x" };
			await expect(verify.dryRunInsert(ctx, "posts", value, { skipAllRules: true } as any)).rejects.toThrow(/skipAllRules/);
			await expect(verify.dryRunInsert(ctx, "posts", value, { skips: ["links"] } as any)).rejects.toThrow(/skips/);
		});
	});
});

describe("config checks at runtime", () => {
	it("refuses an unknown column in a column rule, and an unknown option", () => {
		expect(() => verifyConfig(schema, { protectFromCaller: { posts: ["nope"] } } as any)).toThrow(
			/protectFromCaller: "nope" isn't a column of "posts"/,
		);
		expect(() => verifyConfig(schema, { lockAfterInsert: { events: ["nope"] } } as any)).toThrow(/"nope" isn't a column of "events"/);
		expect(() => verifyConfig(schema, { uniqueRows: {} } as any)).toThrow(/"uniqueRows" isn't an option/);
		// A union table's columns are those of every member; v.any() columns are columns too.
		expect(() => verifyConfig(schema, { lockAfterInsert: { events: ["x", "page"], settings: ["extra"] } })).not.toThrow();
	});
});
