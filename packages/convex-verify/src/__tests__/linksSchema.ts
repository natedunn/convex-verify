import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/** Schema for the `links` tests: a small blog, plus tables with columns links refuse. */
export default defineSchema({
	profiles: defineTable({
		username: v.string(),
		bio: v.optional(v.string()),
		orgId: v.optional(v.id("orgs")),
		updatedAt: v.optional(v.number()),
	})
		.index("by_orgId", ["orgId"])
		.index("by_username", ["username"]),

	orgs: defineTable({
		name: v.string(),
		ownerProfileId: v.id("profiles"),
	}).index("by_ownerProfileId", ["ownerProfileId"]),

	posts: defineTable({
		title: v.string(),
		slug: v.string(),
		authorProfileId: v.optional(v.id("profiles")),
		updatedAt: v.optional(v.number()),
	})
		// Starts with the link column, which is all a link needs.
		.index("by_authorProfileId_slug", ["authorProfileId", "slug"])
		.index("by_slug", ["slug"]),

	comments: defineTable({
		postId: v.id("posts"),
		authorProfileId: v.optional(v.id("profiles")),
		parentCommentId: v.optional(v.id("comments")),
		text: v.string(),
	})
		.index("by_postId", ["postId"])
		.index("by_authorProfileId", ["authorProfileId"])
		.index("by_parentCommentId", ["parentCommentId"]),

	// A history that outlives its post on purpose, so it is not a link.
	postHistory: defineTable({
		postId: v.id("posts"),
		note: v.string(),
	}).index("by_postId", ["postId"]),

	// Many-to-many through a join table.
	tags: defineTable({ name: v.string() }),
	postTags: defineTable({
		postId: v.id("posts"),
		tagId: v.id("tags"),
	})
		.index("by_postId", ["postId"])
		.index("by_tagId", ["tagId"]),

	// A link column that can be null.
	drafts: defineTable({
		editorId: v.union(v.id("profiles"), v.null()),
	}).index("by_editorId", ["editorId"]),

	// Columns a link must refuse.
	bookmarks: defineTable({
		profileIds: v.array(v.id("profiles")),
		ownerProfileId: v.id("profiles"),
	}),

	// What the Triggers in the tests write to.
	log: defineTable({ entry: v.string() }),
});
