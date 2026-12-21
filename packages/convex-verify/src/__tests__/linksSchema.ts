import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/** Schema for the `links` tests: a small blog, plus tables with columns links refuse. */
export default defineSchema({
	profiles: defineTable({
		username: v.string(),
		avatarUrl: v.optional(v.string()),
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
		// Optional, so a post can outlive its author.
		authorProfileId: v.optional(v.id("profiles")),
		// Copies of the author's profile.
		authorUsername: v.optional(v.string()),
		authorAvatarUrl: v.optional(v.string()),
		// Not a copy: links never touch it.
		originalAuthorName: v.optional(v.string()),
		updatedAt: v.optional(v.number()),
	})
		// Starts with the link column, which is all a link needs.
		.index("by_authorProfileId_slug", ["authorProfileId", "slug"])
		.index("by_authorUsername", ["authorUsername"])
		.index("by_authorUsername_slug", ["authorUsername", "slug"])
		.index("by_slug", ["slug"]),

	comments: defineTable({
		postId: v.id("posts"),
		authorProfileId: v.optional(v.id("profiles")),
		parentCommentId: v.optional(v.id("comments")),
		text: v.string(),
		authorUsername: v.optional(v.string()),
		parentText: v.optional(v.string()),
		// A copy of the post's own link column.
		postAuthorId: v.optional(v.id("profiles")),
	})
		.index("by_postId", ["postId"])
		.index("by_authorProfileId", ["authorProfileId"])
		.index("by_parentCommentId", ["parentCommentId"]),

	// Many-to-many through a join table, with a required link and a required copy.
	tags: defineTable({ name: v.string() }),
	postTags: defineTable({
		postId: v.id("posts"),
		tagId: v.id("tags"),
		tagName: v.string(),
	})
		.index("by_postId", ["postId"])
		.index("by_tagId", ["tagId"]),

	// A link column that can be null.
	drafts: defineTable({
		editorId: v.union(v.id("profiles"), v.null()),
		editorName: v.optional(v.string()),
		requiredName: v.string(),
	}).index("by_editorId", ["editorId"]),

	// Columns a link must refuse.
	bookmarks: defineTable({
		profileIds: v.array(v.id("profiles")),
		ownerProfileId: v.id("profiles"),
	}),

	// What the Triggers in the tests write to.
	log: defineTable({ entry: v.string() }),
});
