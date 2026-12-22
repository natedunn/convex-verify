import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";

import { modules } from "../__tests__/modules";
import schema from "../__tests__/schema";
import { createExtension } from "./plugin";
import { verifyConfig } from "./verifyConfig";

const setup = () => convexTest(schema, modules);

/** The ConvexError a call rejected with, or undefined if it didn't reject. */
const errorOf = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(e) => (e?.data ?? { message: e?.message }) as { code?: string; column?: string; message: string },
	);

/** posts: status has a value, orgId is frozen, authorId is set once by the config, updatedAt every write. */
const postRules = () => {
	let clock = 0;
	let authorCalls = 0;
	const rules = verifyConfig(schema, {
		columns: {
			posts: {
				status: { value: "draft" },
				orgId: { frozen: true },
				authorId: {
					value: () => {
						authorCalls++;
						return "author-1";
					},
					managedByConfigOnly: true,
					frozen: true,
				},
				updatedAt: { value: () => ++clock, managedByConfigOnly: true },
			},
		},
	});
	return { ...rules, authorCalls: () => authorCalls };
};

describe("replace", () => {
	it("removes what you leave out, fills values, rewrites managed columns and keeps frozen ones", async () => {
		const t = setup();
		const { wrapDb, authorCalls } = postRules();

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", {
				title: "Hello",
				slug: "hello",
				orgId: "org_1",
				content: "body",
				status: "published",
			});
			expect(await ctx.db.get("posts", id)).toMatchObject({ authorId: "author-1", updatedAt: 1 });

			await wrapDb(ctx).db.replace("posts", id, { title: "New", slug: "hello" });

			const doc = await ctx.db.get("posts", id);
			expect(doc).toMatchObject({
				title: "New",
				slug: "hello",
				status: "draft",
				orgId: "org_1",
				authorId: "author-1",
				updatedAt: 2,
			});
			expect(doc).not.toHaveProperty("content");
			// A frozen column's value never runs again.
			expect(authorCalls()).toBe(1);
		});
	});

	it("refuses frozen and managed columns, even unchanged, and names dangerouslyReplace", async () => {
		const t = setup();
		const { wrapDb } = postRules();

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { title: "Hello", slug: "hello", orgId: "org_1" });

			const frozen = await errorOf(
				wrapDb(ctx).db.replace("posts", id, { title: "x", slug: "hello", orgId: "org_1" } as any),
			);
			expect(frozen).toMatchObject({ code: "COLUMN_RULE_ERROR", column: "orgId" });
			expect(frozen?.message).toContain("dangerouslyReplace()");

			const managed = await errorOf(
				wrapDb(ctx).db.replace("posts", id, { title: "x", slug: "hello", updatedAt: 5 } as any),
			);
			expect(managed).toMatchObject({ code: "COLUMN_RULE_ERROR", column: "updatedAt" });
			expect(managed?.message).toContain("dangerouslyReplace()");

			// `undefined` means "not given", as on insert: the frozen column is kept.
			await wrapDb(ctx).db.replace("posts", id, { title: "x", slug: "hello", orgId: undefined });
			expect(await ctx.db.get("posts", id)).toMatchObject({ orgId: "org_1" });
		});
	});

	it("gives extensions operation 'replace' and the whole document, and refuses frozen changes from them", async () => {
		const t = setup();
		const seen: unknown[] = [];
		let moveOrg = false;
		const record = createExtension(schema, (input) => {
			if (input.tableName === "posts" && input.operation === "replace") {
				seen.push({ patchId: input.patchId, data: input.data });
				return moveOrg ? { ...input.data, orgId: "org_2" } : input.data;
			}
			return input.data;
		});
		const { wrapDb } = verifyConfig(schema, {
			columns: { posts: { orgId: { frozen: true } } },
			extensions: [record],
		});

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", {
				title: "Hello",
				slug: "hello",
				authorId: "a",
				orgId: "org_1",
			});

			await wrapDb(ctx).db.replace("posts", id, { title: "New", slug: "hello", authorId: "a" });
			expect(seen).toEqual([
				{ patchId: id, data: { title: "New", slug: "hello", authorId: "a", orgId: "org_1" } },
			]);

			moveOrg = true;
			const error = await errorOf(
				wrapDb(ctx).db.replace("posts", id, { title: "New", slug: "hello", authorId: "a" }),
			);
			expect(error).toMatchObject({ code: "COLUMN_RULE_ERROR", column: "orgId" });
			expect(error?.message).toContain("an extension changed it during a replace");
		});
	});

	it("checks uniqueness on the whole new document, without merging in the stored one", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			uniqueRow: { teams: ["by_org_name"] },
			uniqueColumn: { users: ["by_email"] },
		});

		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("teams", { orgId: "o1", name: "x" });
			const b = await wrapDb(ctx).db.insert("teams", { orgId: "o1", name: "y" });

			// name is left out, so it's removed: nothing to compare, no conflict.
			await wrapDb(ctx).db.replace("teams", b, { orgId: "o1" });
			expect(await ctx.db.get("teams", b)).not.toHaveProperty("name");

			const rowError = await errorOf(wrapDb(ctx).db.replace("teams", b, { orgId: "o1", name: "x" }));
			expect(rowError?.code).toBe("UNIQUE_ROW_VERIFICATION_ERROR");

			const alice = await wrapDb(ctx).db.insert("users", { email: "a@x.com", username: "a" });
			const bob = await wrapDb(ctx).db.insert("users", { email: "b@x.com", username: "b" });

			const columnError = await errorOf(
				wrapDb(ctx).db.replace("users", bob, { email: "a@x.com", username: "b" }),
			);
			expect(columnError?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");

			// Its own values are fine.
			await wrapDb(ctx).db.replace("users", alice, { email: "a@x.com", username: "alice" });
		});
	});

	it("rejects an id from another table, and a document that's gone", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {});

		await t.run(async (ctx) => {
			const user = await wrapDb(ctx).db.insert("users", { email: "a@x.com", username: "a" });
			const mismatch = await errorOf(
				wrapDb(ctx).db.replace("posts", user as any, { title: "x", slug: "x", authorId: "a" }),
			);
			expect(mismatch?.code).toBe("ID_TABLE_MISMATCH_ERROR");

			const post = await wrapDb(ctx).db.insert("posts", { title: "x", slug: "x", authorId: "a" });
			await ctx.db.delete("posts", post);
			const gone = await errorOf(wrapDb(ctx).db.replace("posts", post, { title: "x", slug: "x", authorId: "a" }));
			expect(gone?.message).toContain("there is no document in [posts]");
		});
	});
});

describe("dangerouslyReplace", () => {
	it("writes frozen and managed columns, keeps frozen ones left out, and removes them on purpose with undefined", async () => {
		const t = setup();
		const { wrapDb } = postRules();

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { title: "Hello", slug: "hello", orgId: "org_1" });

			await wrapDb(ctx).dangerouslyReplace("posts", id, {
				title: "Restored",
				slug: "hello",
				orgId: "org_2",
				authorId: "author-2",
				updatedAt: 99,
			});
			expect(await ctx.db.get("posts", id)).toMatchObject({
				orgId: "org_2",
				authorId: "author-2",
				updatedAt: 99,
			});

			// Left out: frozen columns keep their stored value, managed ones are written again.
			await wrapDb(ctx).dangerouslyReplace("posts", id, { title: "Again", slug: "hello" });
			expect(await ctx.db.get("posts", id)).toMatchObject({
				orgId: "org_2",
				authorId: "author-2",
				updatedAt: 2,
			});

			await wrapDb(ctx).dangerouslyReplace("posts", id, { title: "Again", slug: "hello", orgId: undefined });
			expect(await ctx.db.get("posts", id)).not.toHaveProperty("orgId");
		});
	});

	it("still runs uniqueness checks", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			uniqueColumn: { users: ["by_email"] },
		});

		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("users", { email: "a@x.com", username: "a" });
			const bob = await wrapDb(ctx).db.insert("users", { email: "b@x.com", username: "b" });
			const error = await errorOf(
				wrapDb(ctx).dangerouslyReplace("users", bob, { email: "a@x.com", username: "b" }),
			);
			expect(error?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");
		});
	});
});
