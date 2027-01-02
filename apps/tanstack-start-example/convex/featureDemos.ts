import { query } from "./_generated/server";
import { mutation } from "./functions";
import { ConvexError, v } from "convex/values";
import { verify } from "./verify";

export const listDefaultProfiles = query({
	args: {},
	handler: async (ctx) => {
		return ctx.db.query("defaultProfiles").collect();
	},
});

export const createDefaultProfile = mutation({
	args: {
		label: v.string(),
	},
	handler: async (ctx, args) => {
		const id = await ctx.db.insert("defaultProfiles", args);
		return ctx.db.get("defaultProfiles", id);
	},
});

export const previewDefaultProfile = query({
	args: {
		label: v.string(),
	},
	handler: async (ctx, args) => {
		// Runs every rule and extension of the insert without writing: a query can do it.
		const result = await verify.dryRunInsert(ctx, "defaultProfiles", args);
		if (!result.ok) throw new ConvexError(result.errors[0]!);
		return result.data;
	},
});

export const listUniqueEmailUsers = query({
	args: {},
	handler: async (ctx) => {
		return ctx.db.query("uniqueEmailUsers").collect();
	},
});

export const createUniqueEmailUser = mutation({
	args: {
		email: v.string(),
		label: v.string(),
	},
	handler: async (ctx, args) => {
		const id = await ctx.db.insert("uniqueEmailUsers", args);
		return ctx.db.get("uniqueEmailUsers", id);
	},
});

export const listUniquePairEntries = query({
	args: {},
	handler: async (ctx) => {
		return ctx.db.query("uniquePairEntries").collect();
	},
});

export const createUniquePairEntry = mutation({
	args: {
		title: v.string(),
		slug: v.string(),
		teamSlug: v.string(),
	},
	handler: async (ctx, args) => {
		const id = await ctx.db.insert("uniquePairEntries", args);
		return ctx.db.get("uniquePairEntries", id);
	},
});

export const listProtectedDocs = query({
	args: {},
	handler: async (ctx) => {
		return ctx.db.query("protectedDocs").collect();
	},
});

export const createProtectedDoc = mutation({
	args: {
		title: v.string(),
		ownerId: v.string(),
		body: v.optional(v.string()),
	},
	handler: async (ctx, args) => {
		const id = await ctx.db.insert("protectedDocs", args);
		return ctx.db.get("protectedDocs", id);
	},
});

export const safePatchProtectedDoc = mutation({
	args: {
		id: v.id("protectedDocs"),
		title: v.string(),
		ownerId: v.optional(v.string()),
		body: v.optional(v.string()),
	},
	handler: async (ctx, args) => {
		const current = await ctx.db.get("protectedDocs", args.id);
		const sent = {
			title: args.title,
			body: args.body,
			// Only a real change of ownerId is sent, so lockAfterInsert has something to refuse.
			...(args.ownerId && args.ownerId !== current?.ownerId ? { ownerId: args.ownerId } : {}),
		};

		// Throws COLUMN_RULE_ERROR when `sent` changes ownerId: it's in lockAfterInsert.
		// The cast only stands in for untyped input, to show the runtime check. Without
		// it, TypeScript refuses the call (ownerId is typed LockedColumnBlocked). Don't
		// cast around that error in app code.
		await ctx.db.patch("protectedDocs", args.id, sent as { title: string; body?: string });
		return {
			sent,
			doc: await ctx.db.get("protectedDocs", args.id),
		};
	},
});

export const dangerousPatchProtectedDoc = mutation({
	args: {
		id: v.id("protectedDocs"),
		title: v.string(),
		ownerId: v.optional(v.string()),
		body: v.optional(v.string()),
	},
	handler: async (ctx, args) => {
		// Skips lockAfterInsert only: every other rule still runs.
		await ctx.dangerouslyPatch(
			"protectedDocs",
			args.id,
			{
				title: args.title,
				body: args.body,
				...(args.ownerId ? { ownerId: args.ownerId } : {}),
			},
			{ skip: ["lockAfterInsert"] },
		);

		return ctx.db.get("protectedDocs", args.id);
	},
});
