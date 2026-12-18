import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import type { GenericId } from "convex/values";
import { describe, expect, it } from "vitest";

import { modules } from "../__tests__/modules";
import schema from "../__tests__/schema";
import { createExtension } from "./plugin";
import { verifyConfig } from "./verifyConfig";

const setup = () => convexTest(schema, modules);

/** The error a call rejected with: ConvexError data, or the plain message. */
const errorOf = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(e) =>
			(e?.data ?? { message: String(e?.message) }) as {
				code?: string;
				column?: string;
				message: string;
			},
	);

const fn = <Args extends Record<string, unknown>>(name: string) =>
	makeFunctionReference<"mutation", Args>(`verifiedFunctions:${name}`);

const postRules = () =>
	verifyConfig(schema, {
		columns: {
			posts: {
				status: { value: "draft" },
				orgId: { frozen: true },
				updatedAt: { value: () => 1, managedByConfigOnly: true },
			},
		},
		uniqueColumn: { users: ["by_email"] },
	});

describe("wrapDb: ctx.db runs the rules", () => {
	it("fills values on insert and refuses blocked columns on insert, patch and replace", async () => {
		const t = setup();
		const { wrapDb } = postRules();

		await t.run(async (rawCtx) => {
			const ctx = wrapDb(rawCtx);
			const id = await ctx.db.insert("posts", { title: "Hi", slug: "hi", authorId: "a", orgId: "o1" });
			expect(await ctx.db.get("posts", id)).toMatchObject({ status: "draft", updatedAt: 1 });

			const managed = await errorOf(
				ctx.db.insert("posts", { title: "x", slug: "x", authorId: "a", updatedAt: 5 } as any),
			);
			expect(managed).toMatchObject({ code: "COLUMN_RULE_ERROR", column: "updatedAt" });

			const frozen = await errorOf(ctx.db.patch("posts", id, { orgId: "o2" } as any));
			expect(frozen).toMatchObject({ code: "COLUMN_RULE_ERROR", column: "orgId" });

			await ctx.db.replace("posts", id, { title: "New", slug: "hi", authorId: "a" });
			expect(await ctx.db.get("posts", id)).toMatchObject({ title: "New", orgId: "o1" });
		});
	});

	it("runs uniqueness checks", async () => {
		const t = setup();
		const { wrapDb } = postRules();

		await t.run(async (rawCtx) => {
			const ctx = wrapDb(rawCtx);
			await ctx.db.insert("users", { email: "a@x.com", username: "a" });
			const error = await errorOf(ctx.db.insert("users", { email: "a@x.com", username: "b" }));
			expect(error?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");
		});
	});

	it("refuses the id-only forms and ids from another table", async () => {
		const t = setup();
		const { wrapDb } = postRules();

		await t.run(async (rawCtx) => {
			const ctx = wrapDb(rawCtx);
			const id = await ctx.db.insert("posts", { title: "Hi", slug: "hi", authorId: "a" });
			const user = await ctx.db.insert("users", { email: "a@x.com", username: "a" });

			const db = ctx.db as any;
			for (const call of [
				() => db.patch(id, { title: "x" }),
				() => db.replace(id, { title: "x", slug: "x", authorId: "a" }),
				() => db.delete(id),
			]) {
				const error = await errorOf(call());
				expect(error?.message).toContain("needs the table name first");
			}

			const mismatch = await errorOf(ctx.db.delete("posts", user as any));
			expect(mismatch?.code).toBe("ID_TABLE_MISMATCH_ERROR");
			expect(await ctx.db.get("users", user)).not.toBeNull();

			await ctx.db.delete("posts", id);
			expect(await ctx.db.get("posts", id)).toBeNull();
		});
	});

	it("checks writes an extension makes through ctx.db", async () => {
		const t = setup();
		const addAuthor = createExtension(schema, async (input) => {
			if (input.tableName === "posts" && input.operation === "insert") {
				await input.ctx.db.insert("users", { email: "dup@x.com", username: input.data.slug });
			}
			return input.data;
		});
		const { wrapDb } = verifyConfig(schema, {
			uniqueColumn: { users: ["by_email"] },
			extensions: [addAuthor],
		});

		await t.run(async (rawCtx) => {
			const ctx = wrapDb(rawCtx);
			await ctx.db.insert("posts", { title: "One", slug: "one", authorId: "a" });
			const error = await errorOf(ctx.db.insert("posts", { title: "Two", slug: "two", authorId: "a" }));
			expect(error?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");
		});
	});
});

describe("wrapDb: ctx.dangerously*", () => {
	it("lifts managed and frozen for that write only, and still runs uniqueness checks", async () => {
		const t = setup();
		const { wrapDb } = postRules();

		await t.run(async (rawCtx) => {
			const ctx = wrapDb(rawCtx);
			const id = await ctx.dangerouslyInsert("posts", {
				title: "Imported",
				slug: "imported",
				authorId: "a",
				orgId: "o1",
				updatedAt: 42,
			});
			expect(await ctx.db.get("posts", id)).toMatchObject({ updatedAt: 42 });

			await ctx.dangerouslyPatch("posts", id, { orgId: "o2" });
			expect(await ctx.db.get("posts", id)).toMatchObject({ orgId: "o2" });

			await ctx.dangerouslyReplace("posts", id, {
				title: "Restored",
				slug: "imported",
				authorId: "a",
				orgId: "o3",
				updatedAt: 7,
			});
			expect(await ctx.db.get("posts", id)).toMatchObject({ orgId: "o3", updatedAt: 7 });

			// The next normal write is checked again.
			const frozen = await errorOf(ctx.db.patch("posts", id, { orgId: "o4" } as any));
			expect(frozen?.code).toBe("COLUMN_RULE_ERROR");

			await ctx.db.insert("users", { email: "a@x.com", username: "a" });
			const duplicate = await errorOf(
				ctx.dangerouslyInsert("users", { email: "a@x.com", username: "b" }),
			);
			expect(duplicate?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");
		});
	});

	it("refuses to run detached from ctx", async () => {
		const t = setup();
		const { wrapDb } = postRules();

		await t.run(async (rawCtx) => {
			const { dangerouslyPatch } = wrapDb(rawCtx);
			const error = await errorOf(
				Promise.resolve().then(() =>
					dangerouslyPatch("posts", "x" as GenericId<"posts">, { orgId: "o" }),
				),
			);
			expect(error?.message).toContain("as a method of ctx");
		});
	});
});

describe("wrapDb: ctx.dangerously* with { skipAllRules: true }", () => {
	it("writes exactly what you pass, with no rules, extensions or uniqueness checks", async () => {
		const t = setup();
		let extensionRuns = 0;
		const countRuns = createExtension(schema, (input) => {
			extensionRuns++;
			return input.data;
		});
		const { wrapDb } = verifyConfig(schema, {
			columns: {
				posts: {
					status: { value: "draft" },
					orgId: { frozen: true },
					updatedAt: { value: () => 1, managedByConfigOnly: true },
				},
			},
			uniqueColumn: { users: ["by_email"] },
			extensions: [countRuns],
		});

		await t.run(async (rawCtx) => {
			const ctx = wrapDb(rawCtx);
			const skipAllRules = { skipAllRules: true } as const;
			const id = await ctx.dangerouslyInsert(
				"posts",
				{ title: "Raw", slug: "raw", authorId: "a", orgId: "o1", updatedAt: 42 },
				skipAllRules,
			);
			// No status filled in, and updatedAt kept as passed.
			const inserted = await ctx.db.get("posts", id);
			expect(inserted?.status).toBeUndefined();
			expect(inserted?.updatedAt).toBe(42);

			await ctx.dangerouslyPatch("posts", id, { orgId: "o2" }, skipAllRules);
			expect(await ctx.db.get("posts", id)).toMatchObject({ orgId: "o2", updatedAt: 42 });

			await ctx.dangerouslyReplace("posts", id, { title: "Replaced", slug: "raw", authorId: "a" }, skipAllRules);
			const replaced = await ctx.db.get("posts", id);
			expect(replaced?.orgId).toBeUndefined();
			expect(replaced?.updatedAt).toBeUndefined();

			await ctx.dangerouslyInsert("users", { email: "a@x.com", username: "a" }, skipAllRules);
			await ctx.dangerouslyInsert("users", { email: "a@x.com", username: "b" }, skipAllRules);
			const users = await ctx.db.query("users").collect();
			expect(users).toHaveLength(2);

			expect(extensionRuns).toBe(0);

			// The next normal write is checked again.
			const duplicate = await errorOf(ctx.db.insert("users", { email: "a@x.com", username: "c" }));
			expect(duplicate?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");
			expect(extensionRuns).toBe(1);
		});
	});

	it("refuses to run detached from ctx", async () => {
		const t = setup();
		const { wrapDb } = postRules();

		await t.run(async (rawCtx) => {
			const { dangerouslyInsert } = wrapDb(rawCtx);
			const error = await errorOf(
				Promise.resolve().then(() =>
					dangerouslyInsert("users", { email: "a@x.com", username: "a" }, { skipAllRules: true }),
				),
			);
			expect(error?.message).toContain("as a method of ctx");
		});
	});
});

describe("wrapDb inside a custom mutation, with Triggers outside", () => {
	it("checks handler writes, and triggers see every write, the escape hatches included", async () => {
		const t = setup();

		const id = (await t.mutation(fn("createPost"), {
			title: "Hi",
			slug: "hi",
			orgId: "o1",
		})) as GenericId<"posts">;
		await t.mutation(fn("renamePost"), { id, title: "Hello" });

		const refused = await errorOf(t.mutation(fn("changeOrgId"), { id, orgId: "o2" }));
		expect(refused).toMatchObject({ code: "COLUMN_RULE_ERROR", column: "orgId" });

		await t.mutation(fn("moveOrgOnPurpose"), { id, orgId: "o2" });
		await t.mutation(fn("replacePost"), { id, title: "Replaced", slug: "hi" });

		await t.run(async (ctx) => {
			expect(await ctx.db.get("posts", id)).toMatchObject({
				title: "Replaced",
				orgId: "o2",
				status: "draft",
				updatedAt: 1,
			});
			const comments = await ctx.db
				.query("comments")
				.withIndex("by_post", (q) => q.eq("postId", id))
				.collect();
			// insert, rename, the dangerouslyPatch, the replace: the refused write left nothing.
			expect(comments.map((c) => c.body)).toEqual(["insert", "update", "update", "update"]);
		});

		await t.mutation(fn("deletePost"), { id });
		await t.run(async (ctx) => {
			expect(await ctx.db.get("posts", id)).toBeNull();
		});
	});

	it("runs triggers for writes that skip all rules", async () => {
		const t = setup();
		const id = (await t.mutation(fn("importPostSkippingAllRules"), {
			title: "Raw",
			slug: "raw",
			orgId: "o1",
			updatedAt: 42,
		})) as GenericId<"posts">;

		await t.run(async (ctx) => {
			const post = await ctx.db.get("posts", id);
			expect(post?.status).toBeUndefined();
			expect(post?.updatedAt).toBe(42);
			const comments = await ctx.db
				.query("comments")
				.withIndex("by_post", (q) => q.eq("postId", id))
				.collect();
			expect(comments.map((c) => c.body)).toEqual(["insert"]);
		});
	});

	it("checks writes made inside a trigger", async () => {
		const t = setup();
		const id = (await t.mutation(fn("createPost"), {
			title: "Hi",
			slug: "hi",
			orgId: "o1",
		})) as GenericId<"posts">;

		const error = await errorOf(t.mutation(fn("renamePost"), { id, title: "steal" }));
		expect(error).toMatchObject({ code: "COLUMN_RULE_ERROR", column: "orgId" });

		await t.run(async (ctx) => {
			// The whole mutation rolled back.
			expect(await ctx.db.get("posts", id)).toMatchObject({ title: "Hi", orgId: "o1" });
		});
	});
});
