# Start a new app with convex-verify

This guide covers an app with no data you need to keep. If the app already has data or direct `ctx.db` writes, use [existing-project.md](existing-project.md).

## 1. Install

```bash
npm install convex-verify convex-helpers
```

`convex-helpers` provides the custom mutation that wraps `ctx.db` once for every mutation.

It needs `convex` 1.34.1 or later.

## 2. Pick a rule for each column

Go through each table and decide:

| The column... | Rule |
| --- | --- |
| has a starting value (`status: "draft"`) | Nothing: the caller passes it. Or, when callers must never choose it, `protectFromCaller` + an extension that writes it |
| comes from the server, never the caller (the signed-in author, `updatedAt`) | `protectFromCaller`, plus an extension that writes it |
| identifies or owns the row and never changes (`authorId`, `orgId`) | `lockAfterInsert` (plus `protectFromCaller` and an extension if the server sets it) |
| must not repeat (email, username) | `uniqueColumn`, on a one-field index |
| must not repeat within a scope (slug per author, name per org) | `uniqueRow`, on an index of the scope fields plus the column |
| needs cleaning before it's stored or compared (trim, lowercase) | an extension |
| holds the id of a row in another table | a link: see [SKILL.md](../SKILL.md#links) |

convex-verify never writes a value on its own: the caller passes it, or an extension you write returns it. Extensions are the only place it writes data.

You don't need a `createdAt` column: Convex sets `_creationTime` on every document.

## 3. Schema: add the indexes the uniqueness rules use

```ts
// convex/schema.ts
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
	users: defineTable({
		tokenIdentifier: v.string(),
		email: v.string(),
		name: v.string(),
	})
		.index("by_token", ["tokenIdentifier"])
		.index("by_email", ["email"]),

	posts: defineTable({
		authorId: v.id("users"),
		slug: v.string(),
		title: v.string(),
		status: v.union(v.literal("draft"), v.literal("published")),
		updatedAt: v.number(),
	}).index("by_author_slug", ["authorId", "slug"]),
});
```

`by_token` also lets the extension find the signed-in user.

## 4. `convex/verify.ts`: the config

```ts
// convex/verify.ts
import { createExtension, verifyConfig, type ExtensionCtx } from "convex-verify";
import { ConvexError } from "convex/values";

import type { DataModel } from "./_generated/dataModel";
import schema from "./schema";

async function signedInTokenIdentifier(ctx: ExtensionCtx) {
	const identity = await ctx.auth.getUserIdentity();
	if (!identity) throw new ConvexError({ code: "NOT_SIGNED_IN", message: "Sign in first." });
	return identity.tokenIdentifier;
}

async function signedInUserId(ctx: ExtensionCtx<DataModel>) {
	const tokenIdentifier = await signedInTokenIdentifier(ctx);
	const user = await ctx.db
		.query("users")
		.withIndex("by_token", (q) => q.eq("tokenIdentifier", tokenIdentifier))
		.unique();
	if (!user) throw new ConvexError({ code: "NO_USER", message: "Create your profile first." });
	return user._id;
}

// Extensions run before the uniqueness checks, so the check sees the lowercased email.
const lowercaseEmail = createExtension(schema, (input) => {
	if (input.tableName !== "users" || input.data.email === undefined) return input.data;
	return { ...input.data, email: input.data.email.trim().toLowerCase() };
});

// The columns the server writes. Extensions get a read-only ctx: `auth`, and a `db` that can only read.
const serverColumns = createExtension(schema, async (input) => {
	if (input.tableName === "users" && input.operation === "insert") {
		return { ...input.data, tokenIdentifier: await signedInTokenIdentifier(input.ctx) };
	}
	if (input.tableName === "posts") {
		const updatedAt = Date.now();
		if (input.operation === "insert") {
			return { ...input.data, authorId: await signedInUserId(input.ctx), updatedAt };
		}
		return { ...input.data, updatedAt };
	}
	return input.data;
});

export const { wrapDb, verify } = verifyConfig(schema, {
	// Callers can't pass these: serverColumns writes them.
	protectFromCaller: {
		users: ["tokenIdentifier"],
		posts: ["authorId", "updatedAt"],
	},
	// Set on insert, then nobody changes them, extensions included.
	lockAfterInsert: {
		users: ["tokenIdentifier"],
		posts: ["authorId"],
	},
	uniqueColumn: {
		users: ["by_token", "by_email"],
	},
	uniqueRow: {
		posts: ["by_author_slug"],
	},
	extensions: [lowercaseEmail, serverColumns],
});
```

Notes:

- An extension takes a single `input` parameter, so TypeScript narrows `data` by `tableName` and `operation`. On insert, `data` is typed as the whole document, but a protected column isn't in it until an extension writes it: don't read one from `input.data`.
- Type a helper's `ctx` as `ExtensionCtx` when it only uses `auth`, and as `ExtensionCtx<DataModel>` when it reads tables.
- On a replace, locked columns are carried over from the stored row, so `serverColumns` only sets `authorId` on insert.
- If a row holds the id of a row in another table, add a link: see [SKILL.md](../SKILL.md#links).
- A Convex file can export plain functions like these: only exports wrapped in `query`, `mutation` or `action` become API functions.

## 5. `convex/functions.ts`: wrap `ctx.db` once

```ts
// convex/functions.ts
import { type CustomCtx, customCtx, customMutation } from "convex-helpers/server/customFunctions";
import {
	internalMutation as rawInternalMutation,
	mutation as rawMutation,
} from "./_generated/server";
import { wrapDb } from "./verify";

export const mutation = customMutation(rawMutation, customCtx(wrapDb));
export const internalMutation = customMutation(rawInternalMutation, customCtx(wrapDb));

/** Use this in helper functions instead of MutationCtx from ./_generated/server. */
export type MutationCtx = CustomCtx<typeof mutation>;
```

If the app uses convex-helpers Triggers, use the version in [SKILL.md](../SKILL.md#with-triggers) instead. Add the ESLint rules from the README's "ESLint" section, so a raw `mutation` import is an error.

## 6. Write with `ctx.db`

```ts
// convex/users.ts
import { v } from "convex/values";

import { mutation } from "./functions";

export const createProfile = mutation({
	args: { email: v.string(), name: v.string() },
	// tokenIdentifier comes from the extension, so it isn't an argument.
	handler: (ctx, args) => ctx.db.insert("users", args),
});
```

```ts
// convex/posts.ts
import { ConvexError, v } from "convex/values";

import { mutation } from "./functions";

export const create = mutation({
	args: { slug: v.string(), title: v.string() },
	// authorId and updatedAt come from the extension.
	handler: (ctx, args) => ctx.db.insert("posts", { ...args, status: "draft" }),
});

export const publish = mutation({
	args: { id: v.id("posts") },
	handler: async (ctx, { id }) => {
		// convex-verify doesn't check who may edit a row: do that yourself.
		const post = await ctx.db.get("posts", id);
		const identity = await ctx.auth.getUserIdentity();
		const author = post && (await ctx.db.get("users", post.authorId));
		if (!author || author.tokenIdentifier !== identity?.tokenIdentifier) {
			throw new ConvexError({ code: "FORBIDDEN", message: "Only the author can publish." });
		}
		// The extension writes updatedAt again.
		await ctx.db.patch("posts", id, { status: "published" });
	},
});
```

The arguments' types follow from the rules. `ctx.db.insert("posts", { slug, title, authorId })` is a TypeScript error, because `authorId` is in `protectFromCaller`. So is forwarding an `args` object that contains `authorId`: blocked columns are typed `ProtectedColumnBlocked` / `LockedColumnBlocked`, which no value fits.

To show a form's errors before it submits, a query can call `verify.dryRunInsert(ctx, "posts", value)`: it runs every rule and extension, writes nothing, and returns `{ ok: true, data }` or `{ ok: false, errors }`.

## 7. Handle the errors on the client

```ts
// src/errors.ts (client)
import { ConvexError } from "convex/values";

export function messageFor(error: unknown) {
	if (error instanceof ConvexError && error.data?.code === "UNIQUE_ROW_VERIFICATION_ERROR") {
		return "You already have a post with that slug.";
	}
	return "Something went wrong.";
}
```

The other codes are listed in [SKILL.md](../SKILL.md#errors).

## Test it

With [convex-test](https://docs.convex.dev/testing/convex-test) and Vitest (`environment: "edge-runtime"`, `server.deps.inline: ["convex-test"]`):

```ts
// convex/posts.test.ts
/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";

import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

test("posts get their author, and slugs are unique per author", async () => {
	const t = convexTest(schema, modules);
	const alice = t.withIdentity({ tokenIdentifier: "alice" });
	await alice.mutation(api.users.createProfile, { email: "Alice@Example.com", name: "Alice" });

	const id = await alice.mutation(api.posts.create, { slug: "hello", title: "Hello" });
	const post = await t.run((ctx) => ctx.db.get("posts", id));
	expect(post).toMatchObject({ status: "draft", slug: "hello" });
	expect(post?.authorId).toBeDefined();

	await expect(alice.mutation(api.posts.create, { slug: "hello", title: "Again" })).rejects.toThrow(
		/unique/i,
	);
});

test("emails are unique after lowercasing", async () => {
	const t = convexTest(schema, modules);
	await t.withIdentity({ tokenIdentifier: "a" }).mutation(api.users.createProfile, { email: "A@x.com", name: "A" });
	await expect(
		t.withIdentity({ tokenIdentifier: "b" }).mutation(api.users.createProfile, { email: "a@X.com", name: "B" }),
	).rejects.toThrow(/unique/i);
});
```

Add one test per rule. Write the data that should be refused and assert the error.

## Checklist

- [ ] Every index named in `uniqueColumn` and `uniqueRow` is in the schema.
- [ ] Every mutation comes from `./functions`: `rg -n "(mutation|internalMutation|MutationCtx).*_generated/server" convex/` finds only `functions.ts`.
- [ ] The typecheck passes with no casts on `ctx.db` arguments.
- [ ] A test exists for each rule.
