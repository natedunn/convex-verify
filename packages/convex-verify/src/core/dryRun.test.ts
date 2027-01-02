import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { describe, expect, it } from "vitest";

import { modules } from "../__tests__/modules";
import schema from "../__tests__/schema";
import { createExtension } from "./plugin";
import { verifyConfig } from "./verifyConfig";

const setup = () => convexTest(schema, modules);

/** posts: an extension sets updatedAt and refuses the title "forbidden". */
const rules = () => {
	const stamp = createExtension(schema, (input) => {
		if (input.tableName !== "posts") return input.data;
		if ((input.data as { title?: string }).title === "forbidden") {
			throw new ConvexError({ code: "TITLE_FORBIDDEN", message: "That title isn't allowed." });
		}
		return { ...input.data, updatedAt: 42 };
	});
	return verifyConfig(schema, {
		protectFromCaller: { posts: ["updatedAt"] },
		lockAfterInsert: { posts: ["orgId"] },
		uniqueRow: { posts: ["by_author_slug"] },
		uniqueColumn: { posts: ["by_slug"], users: ["by_email"] },
		extensions: [stamp],
	});
};

const post = { title: "Hello", slug: "hello", authorId: "a", orgId: "org-1" };

describe("dry runs", () => {
	it("returns the data the write would store, after extensions, and writes nothing", async () => {
		const t = setup();
		const { verify } = rules();
		await t.run(async (ctx) => {
			expect(await verify.dryRunInsert(ctx, "posts", post)).toEqual({
				ok: true,
				data: { ...post, updatedAt: 42 },
			});
			expect(await ctx.db.query("posts").collect()).toEqual([]);
		});
	});

	it("collects every error a write would hit, where the write throws the first", async () => {
		const t = setup();
		const { verify, wrapDb } = rules();
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", post);
			const result = await verify.dryRunInsert(ctx, "posts", { ...post, updatedAt: 1 } as any);
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.errors.map((error) => error.code)).toEqual([
				"COLUMN_RULE_ERROR",
				"UNIQUE_ROW_VERIFICATION_ERROR",
				"UNIQUE_COLUMN_VERIFICATION_ERROR",
			]);
			expect(result.errors[1]).toMatchObject({ index: "by_author_slug", existingId: id });

			// A patch: the locked column and the slug another row has.
			const other = await wrapDb(ctx).db.insert("posts", { ...post, slug: "other" });
			const patched = await verify.dryRunPatch(ctx, "posts", other, { slug: "hello", orgId: "org-2" } as any);
			expect(patched.ok === false && patched.errors.map((error) => error.code)).toEqual([
				"COLUMN_RULE_ERROR",
				"UNIQUE_ROW_VERIFICATION_ERROR",
				"UNIQUE_COLUMN_VERIFICATION_ERROR",
			]);
			expect((await ctx.db.get("posts", other))?.slug).toBe("other");
		});
	});

	it("turns an extension's ConvexError into EXTENSION_ERROR, and stops there", async () => {
		const t = setup();
		const { verify, wrapDb } = rules();
		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("posts", { ...post, title: "x" });
			// The slug is taken too, but the checks after an extension need its data.
			expect(await verify.dryRunInsert(ctx, "posts", { ...post, title: "forbidden" })).toEqual({
				ok: false,
				errors: [
					expect.objectContaining({
						code: "EXTENSION_ERROR",
						data: { code: "TITLE_FORBIDDEN", message: "That title isn't allowed." },
					}),
				],
			});
			// A real write throws the extension's own error.
			const error = await wrapDb(ctx)
				.db.insert("posts", { ...post, slug: "new", title: "forbidden" })
				.catch((e) => e);
			expect(error?.data?.code).toBe("TITLE_FORBIDDEN");
		});
	});

	it("takes skip like the escape hatches", async () => {
		const t = setup();
		const { verify, wrapDb } = rules();
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", post);
			expect(await verify.dryRunPatch(ctx, "posts", id, { orgId: "org-2" }, { skip: ["lockAfterInsert"] })).toEqual({
				ok: true,
				data: { orgId: "org-2", updatedAt: 42 },
			});
			expect(
				await verify.dryRunInsert(ctx, "posts", { ...post, title: "forbidden" }, {
					skip: ["extensions", "uniqueRow", "uniqueColumn"],
				}),
			).toEqual({ ok: true, data: { ...post, title: "forbidden" } });
			await expect(
				verify.dryRunInsert(ctx, "posts", post, { skip: ["frozen" as any] }),
			).rejects.toThrow(/frozen/);
		});
	});

	it("dryRunReplace carries locked columns over, and reports a wrong-table id in the result", async () => {
		const t = setup();
		const { verify, wrapDb } = rules();
		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", post);
			expect(await verify.dryRunReplace(ctx, "posts", id, { title: "New", slug: "new", authorId: "a" })).toEqual({
				ok: true,
				data: { title: "New", slug: "new", authorId: "a", orgId: "org-1", updatedAt: 42 },
			});
			const userId = await ctx.db.insert("users", { email: "a@x.com", username: "a" });
			expect(await verify.dryRunPatch(ctx, "posts", userId as any, { title: "x" })).toEqual({
				ok: false,
				errors: [expect.objectContaining({ code: "ID_TABLE_MISMATCH_ERROR", tableName: "posts" })],
			});
		});
	});

	it("works with a query's ctx: only auth and a reader", async () => {
		const t = setup();
		const { verify, wrapDb } = rules();
		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("users", { email: "a@x.com", username: "a" });
			const queryCtx = { auth: ctx.auth, db: { get: ctx.db.get, query: ctx.db.query, normalizeId: ctx.db.normalizeId, system: ctx.db.system } };
			const result = await verify.dryRunInsert(queryCtx as any, "users", { email: "a@x.com", username: "b" });
			expect(result.ok === false && result.errors[0]).toMatchObject({
				code: "UNIQUE_COLUMN_VERIFICATION_ERROR",
				column: "email",
			});
			expect(await verify.uniqueColumn(queryCtx as any, "users", { email: "b@x.com" })).toEqual({ ok: true });
		});
	});
});
