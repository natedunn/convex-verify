import { convexTest } from "convex-test";
import { describe, it, expect } from "vitest";
import { ConvexError } from "convex/values";
import type { UniqueRowErrorData } from "../core/types";
import { verifyConfig } from "../core/verifyConfig";
import schema from "../__tests__/schema";
import { modules } from "../__tests__/modules";

describe("uniqueRowConfig", () => {
	describe("insert operations", () => {
		it("allows insert when no duplicate row exists", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueRow: {
					posts: ["by_author_slug"],
				},
			});

			await t.run(async (ctx) => {
				const id = await wrapDb(ctx).db.insert("posts", {
					title: "My First Post",
					slug: "my-first-post",
					authorId: "author123",
				});
				expect(id).toBeDefined();
			});
		});

		it("allows same slug for different authors", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueRow: {
					posts: ["by_author_slug"],
				},
			});

			await t.run(async (ctx) => {
				await wrapDb(ctx).db.insert("posts", {
					title: "First Author Post",
					slug: "hello-world",
					authorId: "author1",
				});

				// Same slug, different author - should work
				const id = await wrapDb(ctx).db.insert("posts", {
					title: "Second Author Post",
					slug: "hello-world",
					authorId: "author2",
				});
				expect(id).toBeDefined();
			});
		});

		it("throws error when duplicate author+slug combination exists", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueRow: {
					posts: ["by_author_slug"],
				},
			});

			await t.run(async (ctx) => {
				await wrapDb(ctx).db.insert("posts", {
					title: "Original Post",
					slug: "my-post",
					authorId: "author123",
				});
			});

			// Same author + same slug should fail
			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.insert("posts", {
						title: "Duplicate Post",
						slug: "my-post",
						authorId: "author123",
					})
				).rejects.toThrowError(/already has a row/);
			});
		});

		it("treats empty strings as real composite index values", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueRow: {
					posts: ["by_author_slug"],
				},
			});

			await t.run(async (ctx) => {
				await wrapDb(ctx).db.insert("posts", {
					title: "Original Post",
					slug: "",
					authorId: "author123",
				});
			});

			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.insert("posts", {
						title: "Duplicate Empty Slug",
						slug: "",
						authorId: "author123",
					})
				).rejects.toThrowError(/already has a row/);
			});
		});

		it("allows different slugs for same author", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueRow: {
					posts: ["by_author_slug"],
				},
			});

			await t.run(async (ctx) => {
				await wrapDb(ctx).db.insert("posts", {
					title: "First Post",
					slug: "first-post",
					authorId: "author123",
				});

				// Same author, different slug - should work
				const id = await wrapDb(ctx).db.insert("posts", {
					title: "Second Post",
					slug: "second-post",
					authorId: "author123",
				});
				expect(id).toBeDefined();
			});
		});
	});

	describe("patch operations", () => {
		it("allows patch that does not create duplicate", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueRow: {
					posts: ["by_author_slug"],
				},
			});

			let postId: any;
			await t.run(async (ctx) => {
				postId = await wrapDb(ctx).db.insert("posts", {
					title: "My Post",
					slug: "my-post",
					authorId: "author123",
				});
			});

			// Patch title only (doesn't affect uniqueness)
			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.patch("posts", postId, { title: "Updated Title" })
				).resolves.not.toThrow();
			});
		});

		it("allows patch to change slug to unique value", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueRow: {
					posts: ["by_author_slug"],
				},
			});

			let postId: any;
			await t.run(async (ctx) => {
				postId = await wrapDb(ctx).db.insert("posts", {
					title: "My Post",
					slug: "old-slug",
					authorId: "author123",
				});
			});

			// Change slug to new unique value
			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.patch("posts", postId, { slug: "new-slug" })
				).resolves.not.toThrow();
			});
		});

		it("throws error when patch would create duplicate row", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueRow: {
					posts: ["by_author_slug"],
				},
			});

			let firstPostId: any;
			await t.run(async (ctx) => {
				firstPostId = await wrapDb(ctx).db.insert("posts", {
					title: "First Post",
					slug: "first-post",
					authorId: "author123",
				});
				await wrapDb(ctx).db.insert("posts", {
					title: "Second Post",
					slug: "second-post",
					authorId: "author123",
				});
			});

			// Try to change first post's slug to match second post
			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.patch("posts", firstPostId, { slug: "second-post" })
				).rejects.toThrowError(/already has a row/);
			});
		});

		it("allows patch with same values on same document", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueRow: {
					posts: ["by_author_slug"],
				},
			});

			let postId: any;
			await t.run(async (ctx) => {
				postId = await wrapDb(ctx).db.insert("posts", {
					title: "My Post",
					slug: "my-post",
					authorId: "author123",
				});
			});

			// Patch with same slug value (updating same document)
			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.patch("posts", postId, { slug: "my-post", title: "New Title" })
				).resolves.not.toThrow();
			});
		});
	});

	describe("conflict details", () => {
		it("puts the existing row's id and the index in the error data", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueRow: {
					posts: ["by_author_slug"],
				},
			});

			const existingId = await t.run(async (ctx) =>
				wrapDb(ctx).db.insert("posts", {
					title: "Original Post",
					slug: "my-post",
					authorId: "author123",
				})
			);

			const error = await t.run(async (ctx) =>
				wrapDb(ctx)
					.db.insert("posts", {
						title: "Duplicate Post",
						slug: "my-post",
						authorId: "author123",
					})
					.then(
						() => null,
						(e: unknown) => {
							expect(e).toBeInstanceOf(ConvexError);
							return (e as ConvexError<UniqueRowErrorData>).data;
						}
					)
			);

			expect(error).toMatchObject({
				code: "UNIQUE_ROW_VERIFICATION_ERROR",
				tableName: "posts",
				index: "by_author_slug",
				columns: ["authorId", "slug"],
				existingId,
			});
		});
	});

	describe("tables without config", () => {
		it("allows operations on tables without uniqueRow config", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueRow: {
					posts: ["by_author_slug"],
				},
			});

			// Users table has no uniqueRow config
			await t.run(async (ctx) => {
				const id1 = await wrapDb(ctx).db.insert("users", {
					email: "alice@example.com",
					username: "alice",
				});
				expect(id1).toBeDefined();

				// Duplicate data allowed since no uniqueRow config
				const id2 = await wrapDb(ctx).db.insert("users", {
					email: "alice@example.com",
					username: "alice",
				});
				expect(id2).toBeDefined();
			});
		});
	});

	describe("verify.uniqueRow", () => {
		it("checks without writing, and a patch of the row doesn't conflict with itself", async () => {
			const t = convexTest(schema, modules);
			const { wrapDb, verify } = verifyConfig(schema, { uniqueRow: { posts: ["by_author_slug"] } });

			await t.run(async (ctx) => {
				const postId = await wrapDb(ctx).db.insert("posts", { title: "Original", slug: "original", authorId: "author123" });
				const reader = { db: ctx.db };

				expect(await verify.uniqueRow(reader, "posts", { slug: "second", authorId: "author123" })).toEqual({ ok: true });
				expect(await verify.uniqueRow(reader, "posts", { slug: "original", authorId: "author123" })).toEqual({
					ok: false,
					errors: [
						expect.objectContaining({
							code: "UNIQUE_ROW_VERIFICATION_ERROR",
							columns: ["authorId", "slug"],
							existingId: postId,
						}),
					],
				});
				expect(await verify.uniqueRow(reader, "posts", postId, { slug: "original" })).toEqual({ ok: true });
			});
		});
	});
});
