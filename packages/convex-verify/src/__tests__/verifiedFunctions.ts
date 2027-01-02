/**
 * Convex functions for the verified-db tests: a custom mutation whose ctx.db
 * runs the rules, with convex-helpers Triggers, as the README sets it up.
 */
import { type CustomCtx, customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
import {
	type DataModelFromSchemaDefinition,
	type GenericMutationCtx,
	type MutationBuilder,
	mutationGeneric,
} from "convex/server";
import { v } from "convex/values";

import { createExtension } from "../core/plugin";
import { verifyConfig } from "../core/verifyConfig";
import schema from "./schema";

type DataModel = DataModelFromSchemaDefinition<typeof schema>;
const rawMutation = mutationGeneric as MutationBuilder<DataModel, "public">;

// The extension writes updatedAt; callers can't.
const setUpdatedAt = createExtension(schema, (input) =>
	input.tableName === "posts" ? { ...input.data, updatedAt: 1 } : input.data,
);

export const { wrapDb } = verifyConfig(schema, {
	protectFromCaller: { posts: ["updatedAt"] },
	lockAfterInsert: { posts: ["orgId"] },
	uniqueColumn: { users: ["by_email"] },
	extensions: [setUpdatedAt],
});

/** The ctx once the db is wrapped. Triggers are typed with it, so trigger handlers get it too. */
type VerifiedCtx = ReturnType<typeof wrapDb<GenericMutationCtx<DataModel>>>;

export const triggers = new Triggers<DataModel, VerifiedCtx>();

// Every change to a post leaves a comment, so tests can see the trigger ran.
triggers.register("posts", async (ctx, change) => {
	const post = change.newDoc ?? change.oldDoc;
	await ctx.db.insert("comments", {
		postId: change.id,
		authorId: post.authorId,
		body: change.operation,
	});
	// A write made inside a trigger is checked as well: orgId is locked.
	if (change.operation === "update" && change.newDoc.title === "steal") {
		await ctx.db.patch("posts", change.id, { orgId: "stolen" } as any);
	}
});

const mutation = customMutation(
	rawMutation,
	customCtx((ctx) => wrapDb(ctx, { triggers })),
);

/** Helper functions take this instead of Convex's MutationCtx. */
export type MutationCtx = CustomCtx<typeof mutation>;

const createPostWith = (ctx: MutationCtx, args: { title: string; slug: string; orgId: string }) =>
	ctx.db.insert("posts", { ...args, authorId: "author-1" });

export const createPost = mutation({
	args: { title: v.string(), slug: v.string(), orgId: v.string() },
	handler: (ctx, args) => createPostWith(ctx, args),
});

export const renamePost = mutation({
	args: { id: v.id("posts"), title: v.string() },
	handler: (ctx, args) => ctx.db.patch("posts", args.id, { title: args.title }),
});

export const changeOrgId = mutation({
	args: { id: v.id("posts"), orgId: v.string() },
	// Untyped on purpose: the runtime refuses it too.
	handler: (ctx, args) => ctx.db.patch("posts", args.id, { orgId: args.orgId } as any),
});

export const moveOrgOnPurpose = mutation({
	args: { id: v.id("posts"), orgId: v.string() },
	handler: (ctx, args) =>
		ctx.dangerouslyPatch("posts", args.id, { orgId: args.orgId }, { skip: ["lockAfterInsert"] }),
});

export const importPostSkippingAllRules = mutation({
	args: { title: v.string(), slug: v.string(), orgId: v.string(), updatedAt: v.number() },
	handler: (ctx, args) =>
		ctx.dangerouslyInsert("posts", { ...args, authorId: "author-1" }, { skipAllRules: true }),
});

export const replacePost = mutation({
	args: { id: v.id("posts"), title: v.string(), slug: v.string() },
	handler: (ctx, args) =>
		ctx.db.replace("posts", args.id, { title: args.title, slug: args.slug, authorId: "author-1" }),
});

export const deletePost = mutation({
	args: { id: v.id("posts") },
	handler: (ctx, args) => ctx.db.delete("posts", args.id),
});
