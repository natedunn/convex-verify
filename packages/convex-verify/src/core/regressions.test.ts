import { convexTest } from "convex-test";
import { GenericId } from "convex/values";
import { describe, expect, it } from "vitest";

import { modules } from "../__tests__/modules";
import schema from "../__tests__/schema";
import { verifyConfig } from "./verifyConfig";

describe("uniqueColumn", () => {
	it("reads the column from the index definition, not the index name", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			uniqueColumn: { users: ["by_external_id"] },
		});

		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("users", {
				email: "a@example.com",
				username: "a",
				clerkId: "user_123",
			});

			await expect(
				wrapDb(ctx).db.insert("users", {
					email: "b@example.com",
					username: "b",
					clerkId: "user_123",
				}),
			).rejects.toThrow(/clerkId/);
		});
	});

	it("reports a uniqueness error when duplicates already exist", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			uniqueColumn: { users: ["by_email"] },
		});

		await t.run(async (ctx) => {
			// Duplicates written before the rule existed.
			await ctx.db.insert("users", { email: "dup@example.com", username: "one" });
			await ctx.db.insert("users", { email: "dup@example.com", username: "two" });

			const error = await wrapDb(ctx).db.insert("users", {
				email: "dup@example.com",
				username: "three",
			}).catch((e) => e);

			expect(error?.data?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");
		});
	});

	it("rejects a patch onto a value held by another row even if this row also holds it", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			uniqueColumn: { users: ["by_email"] },
		});

		await t.run(async (ctx) => {
			const first = await ctx.db.insert("users", { email: "dup@example.com", username: "one" });
			await ctx.db.insert("users", { email: "dup@example.com", username: "two" });

			const error = await wrapDb(ctx).db.patch("users", first, { email: "dup@example.com" }).catch(
				(e) => e,
			);
			expect(error?.data?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");
		});
	});
});

describe("uniqueColumn (review fixes)", () => {
	it("rejects a compound index at runtime, pointing to uniqueRow", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			uniqueColumn: { teams: ["by_org_name"] } as any,
		});

		await t.run(async (ctx) => {
			const error = await wrapDb(ctx).db.insert("teams", { orgId: "org1", name: "a" }).catch((e) => e);
			expect(error?.data?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");
			expect(error?.data?.message).toMatch(/uniqueRow/);
		});
	});

	it("enforces an index on a nested field", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			uniqueColumn: { users: ["by_profile_handle"] },
		});

		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("users", { email: "a@x.com", username: "a", profile: { handle: "sam" } });
			const other = await wrapDb(ctx).db.insert("users", {
				email: "b@x.com",
				username: "b",
				profile: { handle: "lee" },
			});

			const insertError = await wrapDb(ctx).db.insert("users", {
				email: "c@x.com",
				username: "c",
				profile: { handle: "sam" },
			}).catch((e) => e);
			expect(insertError?.data?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");

			const patchError = await wrapDb(ctx).db.patch("users", other, {
				profile: { handle: "sam" },
			}).catch((e) => e);
			expect(patchError?.data?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");

			// Untouched nested field: allowed.
			await wrapDb(ctx).db.patch("users", other, { username: "bee" });
		});
	});

	it("treats every matching row as a conflict on insert", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, { uniqueColumn: { users: ["by_email"] } });

		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("users", { email: "a@x.com", username: "a", clerkId: "c1" });
			// Same clerkId: still a second row with the same email, so a conflict.
			const error = await wrapDb(ctx).db.insert("users", {
				email: "a@x.com",
				username: "a2",
				clerkId: "c1",
			}).catch((e) => e);
			expect(error?.data?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");
		});
	});

	it("on patch, only the patched row counts as the same document", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, { uniqueColumn: { users: ["by_email"] } });

		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("users", { email: "a@x.com", username: "a", clerkId: "c1" });
			const other = await wrapDb(ctx).db.insert("users", { email: "b@x.com", username: "b", clerkId: "c1" });

			// Sharing clerkId with the row that holds the email doesn't make it the same document.
			const error = await wrapDb(ctx).db.patch("users", other, { email: "a@x.com", clerkId: "c1" }).catch(
				(e) => e,
			);
			expect(error?.data?.code).toBe("UNIQUE_COLUMN_VERIFICATION_ERROR");

			// Writing its own value back is fine.
			await wrapDb(ctx).db.patch("users", other, { email: "b@x.com" });
		});
	});
});

describe("uniqueRow", () => {
	it("on patch, a row sharing other fields is still a conflict", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, { uniqueRow: { posts: ["by_author_slug"] } });

		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("posts", { title: "One", slug: "hello", authorId: "alice" });
			const second = await wrapDb(ctx).db.insert("posts", { title: "Two", slug: "world", authorId: "alice" });

			const error = await wrapDb(ctx).db.patch("posts", second, { authorId: "alice", slug: "hello" }).catch(
				(e) => e,
			);
			expect(error?.data?.code).toBe("UNIQUE_ROW_VERIFICATION_ERROR");

			await wrapDb(ctx).db.patch("posts", second, { authorId: "alice", slug: "world", title: "Two!" });
		});
	});

	it("enforces an index that includes a nested field", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			uniqueRow: { teams: ["by_org_code"] },
		});

		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("teams", { orgId: "org1", meta: { code: "A" } });
			const other = await wrapDb(ctx).db.insert("teams", { orgId: "org1", meta: { code: "B" } });

			const insertError = await wrapDb(ctx).db.insert("teams", { orgId: "org1", meta: { code: "A" } }).catch(
				(e) => e,
			);
			expect(insertError?.data?.code).toBe("UNIQUE_ROW_VERIFICATION_ERROR");

			// Patch touches only the nested part; orgId comes from the stored document.
			const patchError = await wrapDb(ctx).db.patch("teams", other, { meta: { code: "A" } }).catch((e) => e);
			expect(patchError?.data?.code).toBe("UNIQUE_ROW_VERIFICATION_ERROR");
		});
	});

	it("reports a wrong-table id from a direct verifier call as a verification error", async () => {
		const t = convexTest(schema, modules);
		const { verify } = verifyConfig(schema, {
			uniqueRow: { teams: ["by_org_name"] },
		});

		await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { email: "a@x.com", username: "a" });
			const error = await verify
				.uniqueRow(ctx, "teams", userId as unknown as GenericId<"teams">, { name: "x" })
				.catch((e) => e);
			expect(error?.data?.code).toBe("ID_TABLE_MISMATCH_ERROR");
		});
	});

	it("allows a patch that unsets an optional index field", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			uniqueRow: { teams: ["by_org_name"] },
		});

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("teams", { orgId: "org1", name: "core" });
			await wrapDb(ctx).db.patch("teams", id, { name: undefined });
			expect((await ctx.db.get("teams", id))?.name).toBeUndefined();
		});
	});

	it("treats missing values as distinct by default", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			uniqueRow: { teams: ["by_org_name"] },
		});

		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("teams", { orgId: "org1" });
			await wrapDb(ctx).db.insert("teams", { orgId: "org1" });
		});
	});

	it("treats missing values as equal with queryExistingWithNullish", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			uniqueRow: {
				teams: [{ index: "by_org_name", queryExistingWithNullish: true }],
			},
		});

		await t.run(async (ctx) => {
			await wrapDb(ctx).db.insert("teams", { orgId: "org1" });
			const error = await wrapDb(ctx).db.insert("teams", { orgId: "org1" }).catch((e) => e);
			expect(error?.data?.code).toBe("UNIQUE_ROW_VERIFICATION_ERROR");

			const other = await wrapDb(ctx).db.insert("teams", { orgId: "org1", name: "named" });
			const patchError = await wrapDb(ctx).db.patch("teams", other, { name: undefined }).catch(
				(e) => e,
			);
			expect(patchError?.data?.code).toBe("UNIQUE_ROW_VERIFICATION_ERROR");
		});
	});

	it("still detects a conflict when the first index match is the document being patched", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			uniqueRow: { posts: ["by_author_slug"] },
		});

		await t.run(async (ctx) => {
			const first = await ctx.db.insert("posts", { title: "a", slug: "s", authorId: "x" });
			await ctx.db.insert("posts", { title: "b", slug: "s", authorId: "x" });

			const error = await wrapDb(ctx).db.patch("posts", first, { slug: "s", authorId: "x" }).catch(
				(e) => e,
			);
			expect(error?.data?.code).toBe("UNIQUE_ROW_VERIFICATION_ERROR");
		});
	});
});

describe("columns", () => {
	it("uses a value when the caller passes undefined explicitly", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			columns: { posts: { status: { value: "draft" } } },
		});

		await t.run(async (ctx) => {
			const maybeStatus: string | undefined = undefined;
			const id = await wrapDb(ctx).db.insert("posts", {
				title: "t",
				slug: "s",
				authorId: "a",
				status: maybeStatus,
			});
			expect((await ctx.db.get("posts", id))?.status).toBe("draft");
		});
	});
});

describe("patch", () => {
	it("refuses an id that belongs to a different table", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {});

		await t.run(async (ctx) => {
			const postId = await ctx.db.insert("posts", { title: "t", slug: "s", authorId: "a" });
			const wrongId = postId as unknown as GenericId<"users">;

			const patchError = await wrapDb(ctx).db.patch("users", wrongId, { status: "x" }).catch((e) => e);
			expect(patchError?.data?.code).toBe("ID_TABLE_MISMATCH_ERROR");
			const dangerousError = await wrapDb(ctx).dangerouslyPatch("users", wrongId, { status: "x" }).catch(
				(e) => e,
			);
			expect(dangerousError?.data?.code).toBe("ID_TABLE_MISMATCH_ERROR");
			expect((await ctx.db.get("posts", postId))?.status).toBeUndefined();
		});
	});
});

describe("value shapes", () => {
	it("writes object, record, array and v.any() values", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, {
			columns: {
				settings: {
					meta: { value: { role: "member", level: 1 } },
					limits: { value: { seats: 5 } },
					labels: { value: ["new"] },
					extra: { value: { anything: [1, "two"] } },
				},
			},
		});

		await t.run(async (ctx) => {
			const id = await wrapDb(ctx).db.insert("settings", { title: "Settings" });
			expect(await ctx.db.get("settings", id)).toMatchObject({
				meta: { role: "member", level: 1 },
				limits: { seats: 5 },
				labels: ["new"],
				extra: { anything: [1, "two"] },
			});
		});
	});
});

describe("patch of a missing document", () => {
	it("fails with Convex's own error, not a uniqueness error", async () => {
		const t = convexTest(schema, modules);
		const { wrapDb } = verifyConfig(schema, { uniqueRow: { posts: ["by_author_slug"] } });

		await t.run(async (ctx) => {
			const id = await ctx.db.insert("posts", { title: "t", slug: "s", authorId: "a" });
			await ctx.db.delete("posts", id);

			// Only slug is passed, so the check would need the stored authorId.
			const error = await wrapDb(ctx).db.patch("posts", id, { slug: "new" }).catch((e) => e);
			expect(error).toBeInstanceOf(Error);
			expect(error?.data?.code).not.toBe("UNIQUE_ROW_VERIFICATION_ERROR");
		});
	});
});

describe("direct uniqueness calls", () => {
	it("refuse an empty patch id", async () => {
		const t = convexTest(schema, modules);
		const { verify } = verifyConfig(schema, { uniqueColumn: { users: ["by_email"] } });

		await t.run(async (ctx) => {
			const error = await verify
				.uniqueColumn(ctx, "users", "" as GenericId<"users">, { email: "a@x.com" })
				.catch((e) => e);
			expect(error?.data?.code).toBe("ID_TABLE_MISMATCH_ERROR");
		});
	});
});

