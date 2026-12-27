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
		{ from: "profiles", to: "posts", linkColumn: "authorProfileId" },
		{ from: "posts", to: "comments", linkColumn: "postId" },
	],
});

type VerifiedCtx = ReturnType<typeof wrapDb<GenericMutationCtx<DataModel>>>;
export const triggers = new Triggers<DataModel, VerifiedCtx>();

triggers.register("posts", async (ctx, change) => {
	const { title } = change.newDoc ?? change.oldDoc;
	await ctx.db.insert("log", { entry: `post ${title} ${change.operation}` });
});
triggers.register("comments", async (ctx, change) => {
	// A delete made by a trigger: the link checks it too.
	if (change.operation === "insert" && change.newDoc.text === "delete my post") {
		await ctx.db.delete("posts", change.newDoc.postId);
	}
});

const mutation = customMutation(
	rawMutation,
	customCtx((ctx) => wrapDb(ctx, { triggers })),
);
export type MutationCtx = CustomCtx<typeof mutation>;

export const seed = mutation({
	args: {},
	handler: async (ctx) => {
		const profileId = await ctx.db.insert("profiles", { username: "nate" });
		const postId = await ctx.db.insert("posts", { title: "A", slug: "a", authorProfileId: profileId });
		await ctx.db.insert("comments", { postId, text: "hi" });
		await ctx.db.insert("postHistory", { postId, note: "created" });
		return { profileId, postId };
	},
});

/** Deletes a post the way "block" expects: its comments first. */
export const deletePost = mutation({
	args: { id: v.id("posts") },
	handler: async (ctx, { id }) => {
		const comments = await ctx.db
			.query("comments")
			.withIndex("by_postId", (q) => q.eq("postId", id))
			.collect();
		for (const comment of comments) await ctx.db.delete("comments", comment._id);
		await ctx.db.delete("posts", id);
	},
});

export const deletePostOnly = mutation({
	args: { id: v.id("posts") },
	handler: async (ctx, { id }) => {
		await ctx.db.delete("posts", id);
	},
});

export const comment = mutation({
	args: { postId: v.id("posts"), text: v.string() },
	handler: async (ctx, args) => {
		await ctx.db.insert("comments", args);
	},
});

export const brokenComments = query({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, { paginationOpts }) => verify.findBrokenLinks(ctx, "comments", paginationOpts),
});
