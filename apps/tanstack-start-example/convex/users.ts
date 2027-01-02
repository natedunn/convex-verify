import { query } from "./_generated/server";
import { mutation } from "./functions";
import { ConvexError, v } from "convex/values";
import { verify } from "./verify";

export const createUser = mutation({
	args: {
		email: v.string(),
		name: v.string(),
	},
	handler: async (ctx, args) => {
		// ctx.db.insert checks uniqueColumn too; checking first returns the conflict
		// instead of throwing, so the mutation decides what to do with it.
		const check = await verify.uniqueColumn(ctx, "users", args);
		if (!check.ok) throw new ConvexError(check.errors[0]!);

		const id = await ctx.db.insert("users", args);
		return ctx.db.get("users", id);
	},
});

export const listUsers = query({
	args: {},
	handler: async (ctx) => {
		return ctx.db.query("users").collect();
	},
});

export const updateUser = mutation({
	args: {
		id: v.id("users"),
		email: v.optional(v.string()),
		name: v.optional(v.string()),
	},
	handler: async (ctx, args) => {
		const user = await ctx.db.get("users", args.id);
		if (!user) {
			throw new ConvexError("User not found");
		}
		// Pass the fields, not the whole args: `id` isn't a column.
		const { id, ...fields } = args;
		return await ctx.db.patch("users", id, fields);
	},
});
