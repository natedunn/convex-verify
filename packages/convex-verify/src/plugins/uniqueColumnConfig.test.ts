import { convexTest } from "convex-test";
import { describe, it, expect } from "vitest";
import { ConvexError } from "convex/values";
import type { UniqueColumnErrorData } from "../core/types";
import { verifyConfig } from "../core/verifyConfig";
import schema from "../__tests__/schema";
import { modules } from "../__tests__/modules";

describe("uniqueColumnConfig", () => {
	describe("insert operations", () => {
		it("allows insert when no duplicate exists", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueColumn: {
					users: ["by_email"],
				},
			});

			await t.run(async (ctx) => {
				const id = await wrapDb(ctx).db.insert("users", {
					email: "alice@example.com",
					username: "alice",
				});
				expect(id).toBeDefined();
			});
		});

		it("supports direct verifier calls with partial data", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb, verify } = verifyConfig(schema, {
				uniqueColumn: {
					users: ["by_email", "by_username"],
				},
			});

			await t.run(async (ctx) => {
				await wrapDb(ctx).db.insert("users", {
					email: "alice@example.com",
					username: "alice",
				});

				const checked = await verify.uniqueColumn(ctx, "users", {
					email: "bob@example.com",
				});

				expect(checked).toEqual({ ok: true });
			});
		});

		it("throws error when duplicate email exists on insert", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueColumn: {
					users: ["by_email"],
				},
			});

			// Insert first user
			await t.run(async (ctx) => {
				await wrapDb(ctx).db.insert("users", {
					email: "alice@example.com",
					username: "alice",
				});
			});

			// Try to insert duplicate
			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.insert("users", {
						email: "alice@example.com",
						username: "alice2",
					})
				).rejects.toThrowError(/already exists/);
			});
		});

		it("allows insert with different email values", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueColumn: {
					users: ["by_email"],
				},
			});

			await t.run(async (ctx) => {
				await wrapDb(ctx).db.insert("users", {
					email: "alice@example.com",
					username: "alice",
				});

				// Different email should work
				const id = await wrapDb(ctx).db.insert("users", {
					email: "bob@example.com",
					username: "bob",
				});
				expect(id).toBeDefined();
			});
		});

		it("validates multiple unique columns", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueColumn: {
					users: ["by_email", "by_username"],
				},
			});

			await t.run(async (ctx) => {
				await wrapDb(ctx).db.insert("users", {
					email: "alice@example.com",
					username: "alice",
				});
			});

			// Same email should fail
			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.insert("users", {
						email: "alice@example.com",
						username: "different",
					})
				).rejects.toThrowError(/already exists/);
			});

			// Same username should also fail
			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.insert("users", {
						email: "different@example.com",
						username: "alice",
					})
				).rejects.toThrowError(/already exists/);
			});
		});
	});

	describe("patch operations", () => {
		it("allows patch when updating same document with same value", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueColumn: {
					users: ["by_email"],
				},
			});

			let userId: any;
			await t.run(async (ctx) => {
				userId = await wrapDb(ctx).db.insert("users", {
					email: "alice@example.com",
					username: "alice",
				});
			});

			// Patch same user with same email (should work)
			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.patch("users", userId, { email: "alice@example.com" })
				).resolves.not.toThrow();
			});
		});

		it("allows patch to change email to new unique value", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueColumn: {
					users: ["by_email"],
				},
			});

			let userId: any;
			await t.run(async (ctx) => {
				userId = await wrapDb(ctx).db.insert("users", {
					email: "alice@example.com",
					username: "alice",
				});
			});

			// Change to new email should work
			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.patch("users", userId, { email: "newalice@example.com" })
				).resolves.not.toThrow();
			});
		});

		it("throws error when patching to existing email of another user", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueColumn: {
					users: ["by_email"],
				},
			});

			let aliceId: any;
			await t.run(async (ctx) => {
				aliceId = await wrapDb(ctx).db.insert("users", {
					email: "alice@example.com",
					username: "alice",
				});
				await wrapDb(ctx).db.insert("users", {
					email: "bob@example.com",
					username: "bob",
				});
			});

			// Try to change Alice's email to Bob's email
			await t.run(async (ctx) => {
				await expect(
					wrapDb(ctx).db.patch("users", aliceId, { email: "bob@example.com" })
				).rejects.toThrowError(/already exists/);
			});
		});
	});

	describe("conflict details", () => {
		it("puts the existing row's id and the column in the error data", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueColumn: {
					users: ["by_email"],
				},
			});

			const existingId = await t.run(async (ctx) =>
				wrapDb(ctx).db.insert("users", {
					email: "alice@example.com",
					username: "alice",
				})
			);

			const error = await t.run(async (ctx) =>
				wrapDb(ctx)
					.db.insert("users", {
						email: "alice@example.com",
						username: "alice2",
					})
					.then(
						() => null,
						(e: unknown) => {
							expect(e).toBeInstanceOf(ConvexError);
							return (e as ConvexError<UniqueColumnErrorData>).data;
						}
					)
			);

			expect(error).toMatchObject({
				code: "UNIQUE_COLUMN_VERIFICATION_ERROR",
				tableName: "users",
				index: "by_email",
				column: "email",
				existingId,
			});
		});
	});

	describe("tables without config", () => {
		it("allows operations on tables without unique column config", async () => {
			const t = convexTest(schema, modules);

			const { wrapDb } = verifyConfig(schema, {
				uniqueColumn: {
					users: ["by_email"],
				},
			});

			// Posts table has no uniqueColumn config, should work freely
			await t.run(async (ctx) => {
				const id = await wrapDb(ctx).db.insert("posts", {
					title: "Test Post",
					slug: "test-post",
					authorId: "author123",
				});
				expect(id).toBeDefined();

				// Duplicate slug should be allowed since no config
				const id2 = await wrapDb(ctx).db.insert("posts", {
					title: "Another Post",
					slug: "test-post", // Same slug
					authorId: "author123",
				});
				expect(id2).toBeDefined();
			});
		});
	});

	describe("verify.uniqueColumn", () => {
		it("checks without writing, returns every conflict, and takes a ctx that only reads", async () => {
			const t = convexTest(schema, modules);
			const { wrapDb, verify } = verifyConfig(schema, {
				uniqueColumn: { users: ["by_email", "by_username"] },
			});

			await t.run(async (ctx) => {
				const userId = await wrapDb(ctx).db.insert("users", { email: "alice@example.com", username: "alice" });
				// A query's ctx: only db reads.
				const reader = { db: ctx.db };

				expect(await verify.uniqueColumn(reader, "users", { email: "bob@example.com", username: "bob" })).toEqual({ ok: true });
				expect(await verify.uniqueColumn(reader, "users", { email: "alice@example.com", username: "alice" })).toEqual({
					ok: false,
					errors: [
						expect.objectContaining({ code: "UNIQUE_COLUMN_VERIFICATION_ERROR", column: "email", existingId: userId }),
						expect.objectContaining({ code: "UNIQUE_COLUMN_VERIFICATION_ERROR", column: "username", existingId: userId }),
					],
				});
				// With an id: a patch of that row doesn't conflict with itself.
				expect(await verify.uniqueColumn(reader, "users", userId, { username: "alice" })).toEqual({ ok: true });
				expect(await ctx.db.query("users").collect()).toHaveLength(1);
			});
		});
	});
});
