/**
 * Convex functions for the links tests: a custom mutation with links and
 * convex-helpers Triggers, set up as the README shows it.
 */
import { type CustomCtx, customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
import {
	type DataModelFromSchemaDefinition,
	type GenericMutationCtx,
	type MutationBuilder,
	mutationGeneric,
	paginationOptsValidator,
	type QueryBuilder,
	queryGeneric,
} from "convex/server";
import { v } from "convex/values";

import { verifyConfig } from "../core/verifyConfig";
import schema from "./linksSchema";

type DataModel = DataModelFromSchemaDefinition<typeof schema>;
const rawMutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const query = queryGeneric as QueryBuilder<DataModel, "public">;

export const { wrapDb, verify } = verifyConfig(schema, {
	links: [
		{
			from: "profiles",
			to: "posts",
			linkColumn: "authorProfileId",
			copy: { username: "authorUsername" },
			onDelete: "cascade",
		},
		{ from: "posts", to: "comments", linkColumn: "postId", onDelete: "cascade" },
		{ from: "comments", to: "comments", linkColumn: "parentCommentId", onDelete: "cascade" },
	],
});

type VerifiedCtx = ReturnType<typeof wrapDb<GenericMutationCtx<DataModel>>>;
export const triggers = new Triggers<DataModel, VerifiedCtx>();

// Every change to a linked row leaves a line, as an aggregate would count it.
triggers.register("posts", async (ctx, change) => {
	const { title, authorUsername } = change.newDoc ?? change.oldDoc;
	await ctx.db.insert("log", { entry: `post ${title} ${change.operation} ${authorUsername}` });
});
triggers.register("comments", async (ctx, change) => {
	const { text } = change.newDoc ?? change.oldDoc;
	await ctx.db.insert("log", { entry: `comment ${text} ${change.operation}` });
	// A write to a linked row, made by a trigger of another one.
	if (change.operation === "insert" && text === "delete my post") {
		await ctx.db.delete("posts", change.newDoc.postId);
	}
});
// The app's own rules for a deleted profile, from before it used links.
triggers.register("profiles", async (ctx, change) => {
	if (change.operation !== "delete") return;
	const { bio } = change.oldDoc;
	if (bio !== "app cascade" && bio !== "hand over") return;
	const posts = await ctx.db
		.query("posts")
		.withIndex("by_authorProfileId_slug", (q) => q.eq("authorProfileId", change.id))
		.collect();
	const heir = bio === "hand over" ? await ctx.db.insert("profiles", { username: "heir" }) : null;
	for (const post of posts) {
		if (heir) await ctx.db.patch("posts", post._id, { authorProfileId: heir });
		else await ctx.db.delete("posts", post._id);
	}
});

const mutation = customMutation(
	rawMutation,
	customCtx((ctx) => wrapDb(ctx, { triggers })),
);
export type MutationCtx = CustomCtx<typeof mutation>;

export const seed = mutation({
	args: { bio: v.optional(v.string()) },
	handler: async (ctx, { bio }) => {
		const profileId = await ctx.db.insert("profiles", { username: "nate", bio });
		const postId = await ctx.db.insert("posts", { title: "A", slug: "a", authorProfileId: profileId });
		await ctx.db.insert("posts", { title: "B", slug: "b", authorProfileId: profileId });
		const comment = await ctx.db.insert("comments", { postId, text: "hi" });
		await ctx.db.insert("comments", { postId, text: "reply", parentCommentId: comment });
		return { profileId, postId };
	},
});

export const rename = mutation({
	args: { id: v.id("profiles"), usernames: v.array(v.string()) },
	handler: async (ctx, { id, usernames }) => {
		await Promise.all(usernames.map((username) => ctx.db.patch("profiles", id, { username })));
	},
});

export const deleteProfile = mutation({
	args: { id: v.id("profiles") },
	handler: async (ctx, { id }) => {
		await ctx.db.delete("profiles", id);
		return (await ctx.meta.getTransactionMetrics()).databaseQueries.used;
	},
});

export const comment = mutation({
	args: { postId: v.id("posts"), text: v.string() },
	handler: async (ctx, args) => {
		await ctx.db.insert("comments", args);
	},
});

export const stalePosts = query({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, { paginationOpts }) => verify.findStale(ctx, "posts", paginationOpts),
});

export const brokenPosts = query({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, { paginationOpts }) => verify.findBrokenLinks(ctx, "posts", paginationOpts),
});
