import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * Test schema with tables and indexes for testing all features.
 * This schema is used by convex-test to mock the database.
 */
export default defineSchema({
	users: defineTable({
		email: v.string(),
		username: v.string(),
		name: v.optional(v.string()),
		status: v.optional(v.string()),
		clerkId: v.optional(v.string()),
		profile: v.optional(v.object({ handle: v.string() })),
	})
		.index("by_email", ["email"])
		.index("by_username", ["username"])
		// Index name intentionally does not match the column name.
		.index("by_external_id", ["clerkId"])
		// Index on a nested field.
		.index("by_profile_handle", ["profile.handle"]),

	posts: defineTable({
		title: v.string(),
		slug: v.string(),
		authorId: v.string(),
		content: v.optional(v.string()),
		status: v.optional(v.string()),
		views: v.optional(v.number()),
		orgId: v.optional(v.string()),
		updatedAt: v.optional(v.number()),
	})
		.index("by_slug", ["slug"])
		.index("by_author_slug", ["authorId", "slug"]),

	comments: defineTable({
		postId: v.string(),
		authorId: v.string(),
		body: v.string(),
		likes: v.optional(v.number()),
	}).index("by_post", ["postId"]),

	teams: defineTable({
		orgId: v.string(),
		name: v.optional(v.string()),
		meta: v.optional(v.object({ code: v.string() })),
	})
		.index("by_org_name", ["orgId", "name"])
		.index("by_org_code", ["orgId", "meta.code"]),

	// Columns whose values are objects, records, arrays and `v.any()`.
	settings: defineTable({
		title: v.string(),
		meta: v.object({ role: v.string(), level: v.number() }),
		limits: v.record(v.string(), v.number()),
		labels: v.array(v.string()),
		extra: v.any(),
	}),

	// A union table: each member has its own columns.
	events: defineTable(
		v.union(
			v.object({ kind: v.literal("click"), x: v.number(), createdBy: v.optional(v.string()) }),
			v.object({ kind: v.literal("view"), page: v.string(), createdBy: v.optional(v.string()) }),
		),
	),
});
