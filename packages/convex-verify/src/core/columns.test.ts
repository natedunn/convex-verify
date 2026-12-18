import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";

import { modules } from "../__tests__/modules";
import schema from "../__tests__/schema";
import { createExtension } from "./plugin";
import { verifyConfig } from "./verifyConfig";

const setup = () => convexTest(schema, modules);
const post = { title: "Hello", slug: "hello", authorId: "author-1" };

/** The ConvexError a call rejected with, or undefined if it didn't reject. */
const errorOf = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(e) => e?.data as { code: string; column: string; message: string } | undefined,
	);

describe("columns: value", () => {
	it("fills a column the caller left out, and the caller's own value wins", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			columns: { posts: { status: { value: "draft" }, views: { value: 0 } } },
		});

		await t.run(async (ctx) => {
			const filled = await ctx.db.get("posts", await wrapDb(ctx).db.insert("posts", post));
			expect(filled).toMatchObject({ status: "draft", views: 0 });

			const own = await ctx.db.get(
				"posts",
				await wrapDb(ctx).db.insert("posts", { ...post, slug: "own", status: "published", views: 7 }),
			);
			expect(own).toMatchObject({ status: "published", views: 7 });
		});
	});

	it("calls a value function with auth and a read-only db, only when it's needed", async () => {
		const t = setup();
		let calls = 0;
		const { wrapDb } = verifyConfig(schema, {
			columns: {
				posts: {
					content: {
						value: async (ctx) => {
							calls++;
							const identity = await ctx.auth.getUserIdentity();
							const others = await ctx.db.query("posts").collect();
							return `${identity?.subject} wrote post #${others.length + 1}`;
						},
					},
				},
			},
		});

		await t.withIdentity({ subject: "user_1" }).run(async (ctx) => {
			const first = await ctx.db.get("posts", await wrapDb(ctx).db.insert("posts", post));
			expect(first?.content).toBe("user_1 wrote post #1");

			await wrapDb(ctx).db.insert("posts", { ...post, slug: "given", content: "my own" });
			expect(calls).toBe(1);
		});
	});

	it("gives value functions a db that can't write, even from untyped code", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			columns: {
				posts: {
					content: {
						value: async (ctx) => {
							await (ctx.db as any).insert("users", { email: "x", username: "x" });
							return "never";
						},
					},
				},
			},
		});

		await t.run(async (ctx) => {
			await expect(wrapDb(ctx).db.insert("posts", post)).rejects.toThrow();
			expect(await ctx.db.query("users").collect()).toEqual([]);
			expect(await ctx.db.query("posts").collect()).toEqual([]);
		});
	});

	it("never applies a plain value on patch: values fill documents, not changes", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			columns: { posts: { status: { value: "draft" } } },
		});

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { ...post, status: "published" });
			await wrapDb(ctx).db.patch("posts", id, { title: "Renamed" });
			expect((await ctx.db.get("posts", id))?.status).toBe("published");
		});
	});

	it("only applies to the table it's configured on", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			columns: { posts: { status: { value: "draft" } } },
		});

		await t.run(async (ctx) => {
			const userId = await wrapDb(ctx).db.insert("users", { email: "a@b.c", username: "a" });
			expect((await ctx.db.get("users", userId))?.status).toBeUndefined();
		});
	});
});

describe("columns: managedByConfigOnly", () => {
	const config = () =>
		verifyConfig(schema, {
			columns: {
				posts: {
					authorId: {
						value: async (ctx) => (await ctx.auth.getUserIdentity())?.subject ?? "system",
						managedByConfigOnly: true,
						frozen: true,
					},
					updatedAt: { value: () => Date.now(), managedByConfigOnly: true },
				},
			},
		});
	const { authorId: _, ...postWithoutAuthor } = post;

	it("is always written from its value on insert", async () => {
		const t = setup();
		const { wrapDb } = config();

		await t.withIdentity({ subject: "user_1" }).run(async (ctx) => {
			const doc = await ctx.db.get("posts", await wrapDb(ctx).db.insert("posts", postWithoutAuthor));
			expect(doc?.authorId).toBe("user_1");
			expect(typeof doc?.updatedAt).toBe("number");
		});
	});

	it("can't be passed on insert, and the error names the escape hatch", async () => {
		const t = setup();
		const { wrapDb } = config();

		await t.run(async (ctx) => {
			const error = await errorOf(wrapDb(ctx).db.insert("posts", { ...post } as any));
			expect(error).toEqual({
				code: "COLUMN_RULE_ERROR",
				column: "authorId",
				message:
					'"authorId" is managedByConfigOnly: only the config writes it, so the caller can\'t pass it. Use ctx.dangerouslyInsert() to set it.',
			});
			expect(await ctx.db.query("posts").collect()).toEqual([]);
		});
	});

	it("is written again on every patch, unless it's frozen", async () => {
		const t = setup();
		const { wrapDb } = config();

		await t.withIdentity({ subject: "user_1" }).run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", postWithoutAuthor);
			await ctx.db.patch("posts", id, { updatedAt: 0 });

			await wrapDb(ctx).db.patch("posts", id, { title: "Renamed" });
			const doc = await ctx.db.get("posts", id);
			expect(doc?.updatedAt).toBeGreaterThan(0);
			expect(doc?.authorId).toBe("user_1");
		});
	});

	it("can't be passed on patch", async () => {
		const t = setup();
		const { wrapDb } = config();

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", postWithoutAuthor);
			const error = await errorOf(wrapDb(ctx).db.patch("posts", id, { updatedAt: 1 } as any));
			expect(error?.message).toBe(
				'"updatedAt" is managedByConfigOnly: only the config writes it, so the caller can\'t pass it. Use ctx.dangerouslyPatch() to set it.',
			);
		});
	});
});

describe("columns: frozen", () => {
	it("can be set on insert but not changed by a patch, not even removed", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			columns: { posts: { orgId: { frozen: true } } },
		});

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { ...post, orgId: "org_1" });

			for (const change of [{ orgId: "org_2" }, { orgId: undefined }]) {
				const error = await errorOf(wrapDb(ctx).db.patch("posts", id, change as any));
				expect(error).toEqual({
					code: "COLUMN_RULE_ERROR",
					column: "orgId",
					message: `"orgId" is frozen: it can't change after insert. Use ctx.dangerouslyPatch() to change it.`,
				});
			}
			expect((await ctx.db.get("posts", id))?.orgId).toBe("org_1");
		});
	});

	it("with a value: filled at insert, then fixed", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			columns: { posts: { status: { value: "private", frozen: true } } },
		});

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", post);
			expect((await ctx.db.get("posts", id))?.status).toBe("private");
			expect(await errorOf(wrapDb(ctx).db.patch("posts", id, { status: "public" } as any))).toMatchObject({
				column: "status",
			});
		});
	});

	it("can't be changed by an extension during a patch either", async () => {
		const t = setup();
		const setsOrg = createExtension(schema, (input) =>
			input.operation === "patch" && input.tableName === "posts"
				? { ...input.data, orgId: "org_from_extension" }
				: input.data,
		);
		const { wrapDb } = verifyConfig(schema, {
			columns: { posts: { orgId: { frozen: true } } },
			extensions: [setsOrg],
		});

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { ...post, orgId: "org_1" });
			const error = await errorOf(wrapDb(ctx).db.patch("posts", id, { title: "Renamed" }));
			expect(error?.message).toBe(
				`"orgId" is frozen: it can't change after insert, but an extension set it during a patch. Use ctx.dangerouslyPatch() to change it.`,
			);
			expect((await ctx.db.get("posts", id))?.title).toBe("Hello");
		});
	});
});

describe("columns: dangerouslyInsert and dangerouslyPatch", () => {
	const config = () =>
		verifyConfig(schema, {
			columns: {
				posts: {
					authorId: { value: "system", managedByConfigOnly: true, frozen: true },
					orgId: { frozen: true },
					updatedAt: { value: () => 1000, managedByConfigOnly: true },
				},
			},
			uniqueColumn: { posts: ["by_slug"] },
		});

	it("dangerouslyInsert writes managed columns you pass, and fills the ones you leave out", async () => {
		const t = setup();
		const { wrapDb } = config();

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).dangerouslyInsert("posts", { ...post, authorId: "imported_author" });
			expect(await ctx.db.get("posts", id)).toMatchObject({
				authorId: "imported_author",
				updatedAt: 1000,
			});
		});
	});

	it("dangerouslyPatch changes frozen and managed columns, and still runs uniqueness checks", async () => {
		const t = setup();
		const { wrapDb } = config();
		const { authorId: _, ...postWithoutAuthor } = post;

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("posts", { ...postWithoutAuthor, orgId: "org_1" });
			await wrapDb(ctx).db.insert("posts", { ...postWithoutAuthor, slug: "taken" });

			await wrapDb(ctx).dangerouslyPatch("posts", id, { orgId: "org_2", authorId: "fixed_author", updatedAt: 5 });
			expect(await ctx.db.get("posts", id)).toMatchObject({
				orgId: "org_2",
				authorId: "fixed_author",
				updatedAt: 5,
			});

			// A managed column you leave out is still written from its value.
			await wrapDb(ctx).dangerouslyPatch("posts", id, { title: "Renamed" });
			expect((await ctx.db.get("posts", id))?.updatedAt).toBe(1000);

			const conflict = await errorOf(wrapDb(ctx).dangerouslyPatch("posts", id, { slug: "taken" }));
			expect(conflict?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");
		});
	});
});

describe("verify.columns and config.columns", () => {
	it("applies the rules without writing, with or without ctx", async () => {
		const t = setup();
		const { verify, config } = verifyConfig(schema, {
			columns: {
				posts: {
					status: { value: "draft" },
					updatedAt: { value: () => 1000, managedByConfigOnly: true },
				},
			},
		});

		expect(config.columns).toEqual({
			posts: { status: { value: "draft" }, updatedAt: { value: expect.any(Function), managedByConfigOnly: true } },
		});

		// Without ctx, a value function can't run.
		const noCtx = await errorOf(verify.columns("posts", post));
		expect(noCtx?.message).toBe(
			'"updatedAt" has a value function, which needs ctx. Call verify.columns({ ctx, tableName, operation, data }) instead of verify.columns(tableName, data).',
		);

		await t.run(async (ctx) => {
			const data = await verify.columns({ ctx, tableName: "posts", operation: "insert", schema, data: post });
			expect(data).toEqual({ ...post, status: "draft", updatedAt: 1000 });
			expect(await ctx.db.query("posts").collect()).toEqual([]);
		});
	});

	it("short form works with static values", async () => {
		const { verify } = verifyConfig(schema, {
			columns: { posts: { status: { value: "draft" } } },
		});
		expect(await verify.columns("posts", post)).toEqual({ ...post, status: "draft" });
	});
});
