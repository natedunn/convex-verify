# convex-verify

Drop in and composable utilities for validating, transforming, and protecting writes in your Convex database.

## Features

- **Type-safe writes** - Full TypeScript inference for your schema
- **Verified `ctx.db`** - `ctx.db.insert/patch/replace/delete` run the rules; you keep writing plain Convex code, Triggers included
- **Column rules** - Give columns a value, let only the config write them, or freeze them after insert
- **Unique constraints** - Enforce unique rows and columns using your indexes
- **Links** - Keep copied columns in sync across tables, and say what a delete does to the rows that point at it
- **Extensible** - Create your own validation and mutation extensions

## Installation

```bash
pnpm add convex-verify
npm install convex-verify
bun add convex-verify
```

**Peer Dependencies:**

- `convex` >= 1.34.1 (tested with 1.34.1 and 1.51.2)

To wrap `ctx.db` once for every mutation, also install [convex-helpers](https://www.npmjs.com/package/convex-helpers) (tested with 0.1.140) for its custom mutations. convex-verify doesn't import it, and works without it.

## Using with AI agents

convex-verify ships an [agent skill](https://github.com/natedunn/convex-verify/tree/main/packages/convex-verify/skills/convex-verify) for coding agents (Claude Code, Codex, Cursor, Antigravity and others). It has step-by-step guides for three cases: starting a new app, adding convex-verify to an existing app with data, and upgrading from 1.x.

```bash
npx skills add natedunn/convex-verify   # install it from GitHub
npx skills sync                          # or link the copy in node_modules, which matches your installed version
```

An agent without skills support can read `node_modules/convex-verify/skills/convex-verify/SKILL.md` directly.

## Quick Start

### 1. Declare the rules

```ts
// convex/verify.ts
import { verifyConfig, type ColumnValueCtx } from "convex-verify";
import { ConvexError } from "convex/values";

import schema from "./schema";

export const { wrapDb, verify, config } = verifyConfig(schema, {
	columns: {
		posts: {
			status: { value: "draft" },
			views: { value: 0 },
			authorId: { value: signedInUserId, managedByConfigOnly: true, frozen: true },
			updatedAt: { value: () => Date.now(), managedByConfigOnly: true },
		},
	},

	uniqueRow: {
		posts: ["by_author_slug"],
	},

	uniqueColumn: {
		users: ["by_email", "by_username"],
	},
});

async function signedInUserId(ctx: ColumnValueCtx) {
	const identity = await ctx.auth.getUserIdentity();
	if (!identity) throw new ConvexError("Not signed in");
	return identity.subject;
}
```

### 2. Wrap `ctx.db` once

`wrapDb(ctx)` returns the ctx with a `db` whose `insert`, `patch`, `replace` and `delete` run the rules. Put it in a custom mutation, and every write in your handlers goes through convex-verify:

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

### 3. Write with `ctx.db`, as usual

```ts
// convex/posts.ts
import { v } from "convex/values";
import { mutation } from "./functions";

export const createPost = mutation({
	args: { title: v.string(), slug: v.string() },
	handler: async (ctx, args) => {
		// status and views have a value, so they're optional.
		// authorId and updatedAt are written by the config: you can't pass them.
		return await ctx.db.insert("posts", { title: args.title, slug: args.slug });
	},
});

export const updatePost = mutation({
	args: { id: v.id("posts"), title: v.string() },
	handler: async (ctx, args) => {
		// updatedAt is written again automatically.
		await ctx.db.patch("posts", args.id, {
			title: args.title,
			// authorId: "someone_else", // TypeScript error, and a runtime error from untyped code
		});
	},
});
```

Without convex-helpers, wrap the ctx at the top of each handler instead: `const verified = wrapDb(ctx)`, then write with `verified.db.insert(...)`.

---

## The verified ctx

What `wrapDb(ctx)` returns, and so what a handler gets from a mutation in `./functions`:

| On `ctx`                                     | What it does                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `ctx.db.insert` / `patch` / `replace`        | Writes through the rules: column rules, then extensions, then links, then uniqueness checks       |
| `ctx.db.delete`                              | Checks that the id belongs to the named table, then applies each link's `onDelete`                |
| `ctx.db.get` / `query` / `normalizeId` / `system` | Convex's own reads                                                                           |
| `ctx.dangerouslyInsert` / `Patch` / `Replace` | Escape hatch: may also set `managedByConfigOnly` and `frozen` columns. Everything else still runs. With `{ skipAllRules: true }`, Convex's own write: convex-verify is skipped entirely |

- **Writes take the table name.** `ctx.db.patch("posts", id, value)`; the old id-only forms are refused.
- **The escape hatches are on `ctx`, not `ctx.db`,** because db wrappers such as Triggers rebuild `ctx.db` with only Convex's methods. They write through `ctx.db`, so Triggers see them. Call them as methods of `ctx`, not destructured. See [Escape hatches](#escape-hatches).
- **Helper functions** take `MutationCtx` from `./functions`. A helper typed with Convex's own `MutationCtx` still accepts the verified ctx, but inside it TypeScript checks writes as Convex's; the rules still run.
- **Extensions** get a ctx whose `db` is the verified one, so a write an extension makes is checked too. It doesn't go through Triggers.
- **Writes on one `ctx` run one at a time,** in the order you call them, even inside a `Promise.all`. So two inserts of the same unique value in one `Promise.all` can't both pass.
- **A raw `mutation` from `./_generated/server` skips the rules,** like any unwrapped `ctx.db`. See [ESLint](#eslint) to keep mutations on the verified ctx.

### With Triggers

With [convex-helpers Triggers](https://github.com/get-convex/convex-helpers#triggers), pass them to `wrapDb`. Triggers then fire for every write, including the ones [links](#links) make. Writes made in trigger handlers are checked too, and trigger handlers get the verified types:

```ts
// convex/functions.ts
import { type CustomCtx, customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
import type { DataModel } from "./_generated/dataModel";
import {
	type MutationCtx as ConvexMutationCtx,
	internalMutation as rawInternalMutation,
	mutation as rawMutation,
} from "./_generated/server";
import { wrapDb } from "./verify";

/** The ctx once convex-verify wraps the db. Triggers use it, so trigger handlers get it too. */
type VerifiedCtx = ReturnType<typeof wrapDb<ConvexMutationCtx>>;

export const triggers = new Triggers<DataModel, VerifiedCtx>();

// wrapDb applies the triggers itself: don't call triggers.wrapDB as well.
const verified = customCtx((ctx: ConvexMutationCtx) => wrapDb(ctx, { triggers }));

export const mutation = customMutation(rawMutation, verified);
export const internalMutation = customMutation(rawInternalMutation, verified);

/** Use this in helper functions instead of MutationCtx from ./_generated/server. */
export type MutationCtx = CustomCtx<typeof mutation>;
```

### ESLint

These rules keep mutations on the verified ctx, and make each escape hatch carry a reason:

```js
// eslint.config.js (with typescript-eslint)
{
	files: ["convex/**/*.ts"],
	ignores: ["convex/_generated/**", "convex/functions.ts"],
	rules: {
		// Mutations and helpers use the verified ctx from ./functions.
		"no-restricted-imports": ["error", {
			patterns: [{
				group: ["**/_generated/server"],
				importNames: ["mutation", "internalMutation", "MutationCtx"],
				message: "Import mutation, internalMutation and MutationCtx from convex/functions.ts: their ctx.db runs convex-verify.",
			}],
		}],
		// Each escape hatch needs a disable comment that says why.
		"no-restricted-properties": ["error",
			...["dangerouslyInsert", "dangerouslyPatch", "dangerouslyReplace"].map((property) => ({
				object: "ctx",
				property,
				message: "Escape hatch: it skips managedByConfigOnly and frozen, or every rule with { skipAllRules: true }. Add an eslint-disable comment with the reason.",
			})),
		],
	},
}
```

---

## API Reference

### `verifyConfig(schema, config)`

Main configuration function. It accepts inline schema-aware config and returns `wrapDb` plus a direct `verify` registry.

```ts
const { wrapDb, verify, config } = verifyConfig(schema, {
  columns?: {
    posts?: { status?: { value: "draft" }; authorId?: { frozen: true } };
  },
  uniqueRow?: {
    posts?: ["by_author_slug"];
  },
  uniqueColumn?: {
    users?: ["by_email", "by_username"];
  },
  links?: [
    { from: "profiles", to: "posts", linkColumn: "authorProfileId", onDelete: "cascade" },
  ],
  extensions?: Extension[],
});
```

#### Returns

| Function/Value | Description                                                                   |
| -------------- | ----------------------------------------------------------------------------- |
| `wrapDb`       | Wraps a mutation ctx so `ctx.db` runs the rules (see [The verified ctx](#the-verified-ctx)) |
| `verify`       | Direct verifier functions for the configured rules, plus `findViolations` (see [Finding existing duplicates](#finding-existing-duplicates)) and, with `links`, the audits in [Existing data](#existing-data) |
| `config`       | Passive typed snapshot of the built-in config that was passed in              |

---

## `columns`

Rules for single columns, typed from your schema. Each column gets one way to give it a value, plus two yes/no flags:

```ts
const { wrapDb } = verifyConfig(schema, {
	columns: {
		posts: {
			status: { value: "draft" },
			visibility: { value: "private", frozen: true },
			orgId: { frozen: true },
			authorId: { value: signedInUserId, managedByConfigOnly: true, frozen: true },
			updatedAt: { value: () => Date.now(), managedByConfigOnly: true },
		},
	},
});
```

| Rule                        | What it does                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `value`                     | The column's value, static or a function. On insert it's used when the caller leaves the column out.             |
| `managedByConfigOnly: true` | The caller can never pass the column. Its `value` is written on insert and again on every patch.                 |
| `frozen: true`              | Nobody can change the column after insert. It always wins, so `managedByConfigOnly` + `frozen` is written once. |

What each write does:

- **`ctx.db.insert`** fills every column with a `value` that the caller left out (or passed as `undefined`, like a JavaScript default parameter). `managedByConfigOnly` columns always get their value.
- **`ctx.db.patch`** never fills plain values: values fill documents, not changes. It writes `managedByConfigOnly` columns again, unless they're `frozen`.
- **`ctx.db.replace`** writes a whole document over an existing one, as in plain Convex: fields you leave out are removed. It takes the same input as `insert` and fills values the same way. `frozen` columns can't be passed and keep their stored value (their `value` never runs again), and `managedByConfigOnly` columns that aren't frozen are written again, as on a patch. So leaving a column out only removes it when it has no rule.
- **Passing a column a rule blocks** is a TypeScript error, and a `ConvexError` with code `COLUMN_RULE_ERROR` from untyped code. Nothing is stripped silently. The error names the rule and the escape hatch, e.g. `"orgId" is frozen: it can't change after insert. Use ctx.dangerouslyPatch() to change it.` On a patch, passing a frozen column as `undefined` counts as a change too, since it would remove the field.

### Value functions

A `value` can be a function, sync or async. It gets `ctx` with `auth` (who is signed in) and a `db` it can only read (`get`, `query`, `normalizeId`, `system`). It can't write anything: what it returns is the value for its own column.

```ts
import type { ColumnValueCtx } from "convex-verify";

async function signedInUserId(ctx: ColumnValueCtx) {
	const identity = await ctx.auth.getUserIdentity();
	if (!identity) throw new ConvexError("Not signed in");
	return identity.subject;
}
```

A plain `value` function only runs when the caller left the column out, so its reads only happen when needed. A `managedByConfigOnly` column's function runs on every insert, and on every patch unless the column is frozen.

### Types

- `managedByConfigOnly` columns are blocked in `ctx.db.insert`, `ctx.db.patch` and `ctx.db.replace`, and `frozen` columns in `ctx.db.patch` and `ctx.db.replace`. A blocked column is typed `ManagedColumnBlocked` or `FrozenColumnBlocked`, which no value fits. So passing one is a type error, even inside a forwarded object or a spread like `ctx.db.patch("posts", id, args)`. The one gap is a literal `undefined`, which TypeScript allows on an optional key: on a patch the runtime still refuses it.
- Columns with a `value` are optional in `ctx.db.insert` and `ctx.db.replace`.
- Each `value` is checked against the column's type, and `managedByConfigOnly` without a `value` is a type error (nothing could ever write the column).

### Escape hatches

`ctx.dangerouslyInsert()`, `ctx.dangerouslyPatch()` and `ctx.dangerouslyReplace()` are on the verified `ctx`. They write through `ctx.db`, so Triggers still see them.

**By default** they let you pass `managedByConfigOnly` and `frozen` columns. Nothing else is lifted: extensions, links and uniqueness checks still run, and [copies](#copies) can't be passed. Columns you leave out are handled as in `ctx.db.insert`, `ctx.db.patch` and `ctx.db.replace`. `dangerouslyInsert()` fills them from their `value`. `dangerouslyPatch()` and `dangerouslyReplace()` still rewrite `managedByConfigOnly` columns that aren't frozen, such as `updatedAt`, so pass the stored value to keep it. `dangerouslyReplace()` keeps a frozen column you leave out; pass it as `undefined` to remove it.

```ts
// Import a post and keep its original author and timestamp.
await ctx.dangerouslyInsert("posts", { ...imported, authorId: imported.authorId, updatedAt: imported.updatedAt });

// Move a post to another org on purpose.
await ctx.dangerouslyPatch("posts", id, { orgId: newOrgId });

// Restore a post from a backup, exactly as it was.
const { _id, _creationTime, ...saved } = backup;
await ctx.dangerouslyReplace("posts", id, saved);
```

**With `{ skipAllRules: true }`** they skip convex-verify entirely: no column rules, no extensions, no links, no uniqueness checks. They take Convex's own input types, so nothing is filled in and every required column must be passed. Only your Triggers and Convex's schema validation still apply, unless the schema sets [`schemaValidation: false`](#schemavalidation-false). Use it for maintenance code the rules get in the way of: a cron or migration has no signed-in user for a value function or an ownership check to read, and shouldn't bump `updatedAt` on every row it touches.

```ts
// Backfill views on old posts without bumping updatedAt.
await ctx.dangerouslyPatch("posts", post._id, { views: 0 }, { skipAllRules: true });
```

| You want to…                                                       | Use                                     |
| ------------------------------------------------------------------ | --------------------------------------- |
| Set a protected column, but keep values, extensions and uniqueness | `ctx.dangerouslyPatch(table, id, value)` |
| Write exactly what you pass, as if convex-verify weren't there     | `ctx.dangerouslyPatch(table, id, value, { skipAllRules: true })` |

Use them for rare, deliberate exceptions: seeding, imports, migrations, restoring backups, admin fixes. A product feature that routinely changes a frozen column is a sign the column shouldn't be frozen.

`ctx.db.patch`, `ctx.db.replace` and the `dangerously*` methods check that the id belongs to the table you pass, and they write with Convex's table-checked `ctx.db.patch(tableName, id, value)` and `ctx.db.replace(tableName, id, value)`.

### Direct Verifier Calls

`verify.columns` applies the rules and returns the data without writing it:

```ts
const draft = await verify.columns({ ctx, tableName: "posts", operation: "insert", schema, data });
```

The short form `verify.columns("posts", data)` is an insert without `ctx`, so it only works when the values it needs are static.

---

## `uniqueRow`

Enforces uniqueness across multiple columns using composite indexes (two or more fields). Useful for things like "unique slug per author" or "unique name per organization". For a single column, use `uniqueColumn`.

### Usage

```ts
const { verify } = verifyConfig(schema, {
	uniqueRow: {
		posts: ["by_author_slug"], // Unique author + slug combination
		projects: ["by_org_name"], // Unique org + name combination
	},
});
```

### What counts as a conflict

On an insert, every other row with the same values is a conflict. On a patch or replace, the row you're writing doesn't conflict with itself; every other row with the same values does. There's nothing to configure: a row is the same document only when its `_id` is the written id. This applies to `uniqueColumn` too.

### Missing and `null` values

A row is only checked when every field of the index has a value. Rows with a missing (`undefined`) or `null` field never conflict, like SQL's `NULLS DISTINCT`. To treat missing and `null` as ordinary values, set `queryExistingWithNullish`:

```ts
const { wrapDb } = verifyConfig(schema, {
	uniqueRow: {
		// At most one team per org without a name
		teams: [{ index: "by_org_name", queryExistingWithNullish: true }],
	},
});
```

A patch that doesn't touch any field of the index skips the check, since it can't change whether the row is unique.

---

## `uniqueColumn`

Enforces uniqueness on single columns using one-field indexes. Useful for email addresses, usernames, slugs, etc. For a combination of fields, use `uniqueRow`.

### Usage

```ts
const { verify } = verifyConfig(schema, {
	uniqueColumn: {
		users: ["by_email", "by_username"],
		organizations: ["by_slug"],
	},
});
```

The checked column is the index's field, read from your schema, so the index can have any name. Nested fields work too:

```ts
users: defineTable({
	email: v.string(),
	externalId: v.string(),
	profile: v.object({ handle: v.string() }),
})
	.index("by_email", ["email"]) // checks `email`
	.index("by_clerk", ["externalId"]) // checks `externalId`
	.index("by_handle", ["profile.handle"]), // checks the nested `profile.handle`
```

TypeScript only accepts one-field indexes here (and indexes with two or more fields in `uniqueRow`). Convex's built-in `by_id` and `by_creation_time` indexes can't be used for uniqueness rules.

`uniqueColumn` has no options, so each entry is just an index name.

### Direct Verifier Calls

```ts
await verify.uniqueColumn(ctx, "users", {
	email: "alice@example.com",
});
```

Patch checks use the document id:

```ts
await verify.uniqueColumn(ctx, "users", userId, {
	username: "alice",
});
```

Direct uniqueness verifier calls may use partial data. Only configured unique fields present in the payload are checked.

---

## `links`

A link says that rows in one table (`to`) point at a row in another (`from`) through an id column. It does two things for you:

- **Synced copies.** Keep the author's name on each post, so a list needs no extra read per post, and have a rename update every post.
- **Delete rules.** Say what happens to the posts when the profile is deleted, so nothing points at a row that's gone.

```ts
// convex/schema.ts
posts: defineTable({
	title: v.string(),
	// Optional, so a post can outlive its author.
	authorProfileId: v.optional(v.id("profiles")),
	// Copies of the author's profile.
	authorUsername: v.optional(v.string()),
	authorAvatarUrl: v.optional(v.string()),
}).index("by_author", ["authorProfileId"]),
```

```ts
// convex/verify.ts
export const { wrapDb, verify } = verifyConfig(schema, {
	links: [
		{
			from: "profiles",
			to: "posts",
			linkColumn: "authorProfileId",
			copy: { username: "authorUsername", avatarUrl: "authorAvatarUrl" },
			onDelete: { set: { authorUsername: "[deleted user]", authorAvatarUrl: undefined } },
		},
		{ from: "posts", to: "comments", linkColumn: "postId", onDelete: "cascade" },
		{ from: "comments", to: "comments", linkColumn: "parentCommentId", onDelete: "cascade" },
	],
});
```

Then write as usual:

```ts
// authorUsername and authorAvatarUrl are filled from the profile. You can't pass them.
const postId = await ctx.db.insert("posts", { title: "Hi", authorProfileId: profileId });

// Every post of this profile now says "nated".
await ctx.db.patch("profiles", profileId, { username: "nated" });

// The posts stay, with authorUsername "[deleted user]" and no link or avatar.
await ctx.db.delete("profiles", profileId);
```

| Option          | What it does                                                                                       |
| --------------- | -------------------------------------------------------------------------------------------------- |
| `from`          | The table the link points at                                                                       |
| `to`            | The table that holds the link column                                                               |
| `linkColumn`    | A `v.id(from)` column on `to`, optional or not. The schema needs an index that starts with it       |
| `copy`          | `{ fromColumn: toColumn }`: columns to copy and keep in sync                                       |
| `onDelete`      | Required: `"cascade"`, `"block"` or `{ set: { ... } }`                                             |
| `maxDependents` | Refuse a change that reaches more than this many `to` rows through the link                        |

Inserting a row whose link points at a row that doesn't exist throws `LINK_TARGET_MISSING`. So does changing the link to one.

### Copies

- **A copy always matches the row it's linked to, and is empty when the link is empty.** It's filled on insert, filled again when the link column changes, and rewritten when the source changes.
- **Nobody writes a copy directly.** It's blocked in the types (`CopyColumnBlocked`), and refused at runtime with `LINK_COPY_COLUMN`, in the `dangerously*` methods too. Change the source instead.
- **Want a snapshot?** To keep the author's name as it was when the post was written, use a normal column and set it yourself. Links never touch columns they don't copy into.
- **Copying doesn't edit the row.** When a rename rewrites 500 posts, only the copy columns are written. The posts' column rules, extensions and uniqueness checks don't run, so `updatedAt` keeps the time of the last real edit. Your Triggers do fire.
- **One hop.** A copy can't be the source of another copy: copy from the original table instead.
- A copy column has the same type as its source, and is optional when the link can be empty. It can't have a `columns` rule or be in a uniqueness index. Put the link column in that index instead: it doesn't change when the source is renamed.

### When a row is deleted

| `onDelete`      | What happens to the `to` rows                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------------------------- |
| `"cascade"`     | Deleted too, and then their own links' `onDelete` runs                                                               |
| `"block"`       | The whole delete is refused while any exist (`LINK_DELETE_BLOCKED`)                                                  |
| `{ set: {…} }`  | Kept. The link column is emptied, and each copy gets the value you list. `set` must list every copy: `undefined` empties it |

- **A delete continues only through rows that are deleted.** Above, deleting a profile keeps its posts, so their comments stay. Deleting a post deletes its comments, and the replies to them.
- **A row reached through two links:** `"block"` wins over `"cascade"`, which wins over `set`.
- **Loops:** tables that cascade into each other in a circle are refused when the config is built. A table that links to itself, like replies, is fine. Each row is handled once.
- **It's all or nothing.** The whole delete is planned before anything is written, so a refused delete changes nothing, even when you catch the error.

There's no `dangerouslyDelete`: a delete that skips its links is how broken links appear.

### Keeping data after a delete

`set` writes only the values you list, so a link can't keep the author's real name once the profile is gone. That's on purpose: a copy always matches its source, so a copy with no source is a mistake the audits can find. When you want to keep data, use the primitive that says what you mean:

| You want                                                                  | Use                                                                                       |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| The value as it was when the row was written, like a name on an invoice    | A normal column you fill in yourself. Links never touch it, and it doesn't follow renames |
| The author's name to stay on their posts after they leave                 | Don't delete the profile: deactivate it. The link stays, so the copies still follow it    |
| The profile deleted, and the name kept                                     | Save the name to a normal column, then delete, in the same mutation                       |

```ts
// Deactivate instead of deleting: the posts keep the name, and lose the avatar.
await ctx.db.patch("profiles", profileId, { deactivatedAt: Date.now(), avatarUrl: undefined });
```

To make sure nobody deletes a profile that still has posts, give the link `onDelete: "block"`.

```ts
// Keep the name in a normal column (formerAuthorName: v.optional(v.string())), then delete.
const posts = await ctx.db
	.query("posts")
	.withIndex("by_author", (q) => q.eq("authorProfileId", profileId))
	.collect();
for (const post of posts) {
	await ctx.db.patch("posts", post._id, { formerAuthorName: post.authorUsername });
}
await ctx.db.delete("profiles", profileId);
```

It's one mutation, so if the delete is refused, the names aren't saved either.

### Many-to-many

An array of ids can't be a link column, because [Convex can't index into arrays](https://stack.convex.dev/relationship-structures-let-s-talk-about-schemas). Use a join table with one row per pair, and a link for each side:

```ts
postTags: defineTable({ postId: v.id("posts"), tagId: v.id("tags"), tagName: v.string() })
	.index("by_post", ["postId"])
	.index("by_tag", ["tagId"]),
```

```ts
links: [
	{ from: "posts", to: "postTags", linkColumn: "postId", onDelete: "cascade" },
	{ from: "tags", to: "postTags", linkColumn: "tagId", copy: { name: "tagName" }, onDelete: "cascade" },
],
```

### What links cost

| Write                                | Extra work                                                                  |
| ------------------------------------ | --------------------------------------------------------------------------- |
| Insert, or a change of the link      | 1 read per link                                                             |
| A change to a copied column          | 1 read of the row, 1 query per link, and 1 write per row whose copy changes |
| A change to any other column         | Nothing                                                                     |
| Delete                               | 1 query per link for each deleted row, and 1 write per row deleted or set   |

All of it runs in your mutation, so it has to fit [Convex's limits](https://docs.convex.dev/production/state/limits): 16,000 documents written, 32,000 read and 4,096 queries. convex-verify counts the rows first and throws `LINK_LIMIT_EXCEEDED` before it writes anything if they don't fit in what's left. With Triggers, each linked row in a table that has triggers adds one or two reads of its own.

So a link fits when a row has up to a few thousand dependents, and the copied columns change rarely. Otherwise:

- **Don't copy columns that change often,** such as a "last seen" time. Every change rewrites every dependent.
- **For a row with very many dependents,** store only the id and read the row when you need it, or delete its dependents in scheduled batches first.

For TypeScript, links are cheap to check: 600 links on a 600-table schema add about a second. Editor suggestions inside `links` slow down once a config has hundreds of them.

### Links and Triggers

Pass your Triggers to `wrapDb`, as in [With Triggers](#with-triggers): `wrapDb(ctx, { triggers })`. They then fire for the rows links write and delete too, so an aggregate or audit log stays right.

If the app already cascades or copies in a trigger, remove that code when you add the link. Keeping both is safe, but does the work twice.

### Existing data

Links only act on writes that go through the verified `ctx.db`. Rows from before the link, dashboard edits, `npx convex import`, plain Convex mutations and `{ skipAllRules: true }` skip them. Three functions on `verify` find and fix what those leave:

| Function                                          | What it does                                                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `verify.findStale(ctx, table, paginationOpts)`       | Lists copies that don't match: `{ id, column, linkColumn, expected, actual }`                            |
| `verify.findBrokenLinks(ctx, table, paginationOpts)` | Lists links to rows that don't exist: `{ id, linkColumn, from, missingId }`                              |
| `verify.repairCopies(ctx, table, doc)`               | Rewrites one row's copies. It never applies `onDelete`, so a broken link is left for you to decide about |

The first two are read-only and return Convex's own pagination result, like [`findViolations`](#finding-existing-duplicates): call one once per Convex function, and expect empty pages. Each reads the page, plus one read per linked row it finds there.

```ts
// convex/audit.ts
export const stalePosts = internalQuery({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, { paginationOpts }) => verify.findStale(ctx, "posts", paginationOpts),
});
```

To fill the copies of a whole table, for example right after adding a link, run `repairCopies` over it with the [migrations component](https://www.convex.dev/components/migrations):

```ts
// convex/migrations.ts
export const fillPostCopies = migrations.define({
	table: "posts",
	migrateOne: (ctx, post) => verify.repairCopies(ctx, "posts", post),
});
```

A copy you've just added to the schema has to be `v.optional(...)` until this has run.

**Changing a `set` value later,** say from `"[deleted user]"` to `"[removed]"`? Rows deleted before still hold the old value, so `findStale` reports them and `repairCopies` empties them. To give them the new value, rewrite it in a migration with `ctx.dangerouslyPatch(table, id, value, { skipAllRules: true })`.

---

## Finding existing duplicates

A uniqueness rule only checks new writes. Rows that were duplicates before you added the rule stay in the table. An insert of a duplicated value is refused, and so is a patch that touches an indexed field of a duplicated row, until you resolve it.

`verify.findViolations(ctx, table, index, paginationOpts)` lists them. It reads the index in order and compares each row with the one before, so it needs no lookup per row, only one per page. You can run it before you turn a rule on:

```ts
// convex/audit.ts
import { paginationOptsValidator } from "convex/server";
import { internalQuery } from "./_generated/server";
import { verify } from "./verify";

export const emailDuplicates = internalQuery({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, { paginationOpts }) =>
		verify.findViolations(ctx, "users", "by_email", paginationOpts),
});
```

It returns Convex's own pagination result. Each item in `page` is a row whose values equal an older row's:

```ts
{ id: "k57…", existingId: "k12…", values: { email: "sam@example.com" } }
```

`existingId` is the oldest row with those values, so a value held by three rows gives two violations that point at the same row, even when they land on different pages.

### Only audit an index that's meant to be unique

`findViolations` accepts any index you defined on the table, because the rule may not exist yet. TypeScript refuses unknown indexes and Convex's built-in ones, but it can't know which values are meant to be unique. On an index like `by_status`, almost every row counts as a violation. Audit only the indexes you have in `uniqueColumn` or `uniqueRow`, or are about to add there.

### Auditing the whole table

This action pages through the index and stops once it has at least 100 violations, so the wrong index can't produce an endless list:

```ts
// convex/audit.ts
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import type { FindViolationsResult, UniqueViolation } from "convex-verify";

// npx convex run audit:auditEmails
export const auditEmails = internalAction({
	args: {},
	handler: async (ctx): Promise<{ violations: UniqueViolation<"users">[]; checkedAll: boolean }> => {
		const violations: UniqueViolation<"users">[] = [];
		let cursor: string | null = null;
		let numItems = 1000;
		for (;;) {
			const result: FindViolationsResult<"users"> = await ctx.runQuery(
				internal.audit.emailDuplicates,
				{ paginationOpts: { cursor, numItems } },
			);
			// Convex read too much data to finish this page: read it again, smaller.
			if (result.pageStatus === "SplitRequired" && numItems > 1) {
				numItems = Math.ceil(numItems / 2);
				continue;
			}
			violations.push(...result.page);
			// Stop early: a long list usually means this index isn't meant to be unique.
			if (result.isDone || violations.length >= 100) {
				return { violations, checkedAll: result.isDone };
			}
			cursor = result.continueCursor;
		}
	},
});
```

When `checkedAll` is `false`, there may be more: resolve these and run it again.

### Showing duplicates in an admin UI

The result works with Convex's `usePaginatedQuery`. The hook needs a public query, and the results contain real values such as emails, so check who's asking first:

```ts
// convex/admin.ts
import { paginationOptsValidator } from "convex/server";
import { query } from "./_generated/server";
import { requireAdmin } from "./auth"; // your app's own check
import { verify } from "./verify";

export const emailDuplicates = query({
	args: { paginationOpts: paginationOptsValidator },
	handler: async (ctx, { paginationOpts }) => {
		await requireAdmin(ctx);
		return await verify.findViolations(ctx, "users", "by_email", paginationOpts);
	},
});
```

`numItems` is how many rows to check, so a page can be empty while later pages have duplicates. Only say there are none once `status` is `"Exhausted"`:

```tsx
import { usePaginatedQuery } from "convex/react";
import { useEffect } from "react";
import { api } from "../convex/_generated/api";

export function EmailDuplicates() {
	const { results, status, loadMore } = usePaginatedQuery(
		api.admin.emailDuplicates,
		{},
		{ initialNumItems: 100 },
	);

	// Keep checking until something turns up or every row is checked.
	useEffect(() => {
		if (results.length === 0 && status === "CanLoadMore") loadMore(100);
	}, [results.length, status, loadMore]);

	if (results.length === 0) {
		return <p>{status === "Exhausted" ? "No duplicates found" : "Checking…"}</p>;
	}
	return (
		<>
			<ul>
				{results.map((row) => (
					<li key={row.id}>
						{String(row.values.email)}: {row.id} repeats {row.existingId}
					</li>
				))}
			</ul>
			{status === "CanLoadMore" && <button onClick={() => loadMore(100)}>Check more</button>}
		</>
	);
}
```

### Good to know

- **Missing and `null` values** are skipped, like the rule. Pass `{ ...paginationOpts, queryExistingWithNullish: true }` to compare them. The default follows the index's `uniqueRow` entry, so the audit matches the rule.
- **It only reports.** Fix what it finds with a migration, after deciding how: merge the rows, rename one, or archive one.
- **One call per Convex function.** It calls Convex's `.paginate()`, which Convex allows once per query or mutation.
- **`pageStatus: "SplitRequired"` means the page may be incomplete**, because Convex read too much data. `usePaginatedQuery` handles it. In your own loop, read the page again with a smaller `numItems`, as the action above does.
- **It compares stored values.** If you add a normalizing extension (lowercase, trim), normalize the existing rows first, or `A@x.com` and `a@x.com` won't be reported.

---

## Bulk writes

There's no `insertMany`. A loop over `ctx.db.insert` in one mutation already does what it would:

```ts
// convex/users.ts
import { v } from "convex/values";
import { internalMutation } from "./functions";

const userRow = v.object({ email: v.string(), username: v.string() });

export const insertUsers = internalMutation({
	args: { rows: v.array(userRow) },
	handler: async (ctx, { rows }) => {
		for (const row of rows) {
			await ctx.db.insert("users", row);
		}
	},
});
```

- **All or nothing.** A mutation is one transaction. If any row fails a rule, or is a duplicate, no row is written.
- **Duplicates inside the batch are caught.** Each row's uniqueness check sees the rows inserted before it in the same mutation, in a `Promise.all` too.
- **A batch that's too big fails cleanly.** Convex allows 4,096 index reads per mutation. Past that, Convex throws `Too many index ranges read in a single function execution` and writes nothing.

### What a row costs

Each verified insert reads the database once for each `uniqueColumn` and `uniqueRow` index on its table. Value functions, extensions and Triggers add their own reads. `users` above has two unique indexes, so one mutation fits about 2,000 rows. Without convex-verify, the same insert reads nothing.

### Bigger jobs: batch and reschedule

For more rows than one mutation fits, insert until the read budget runs low, then schedule the same mutation with the rest. This is Convex's own pattern, and it works unchanged on the verified `ctx.db`:

```ts
// convex/users.ts
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./functions";

const userRow = v.object({ email: v.string(), username: v.string() });

export const importUsers = internalMutation({
	args: { rows: v.array(userRow) },
	handler: async (ctx, { rows }) => {
		let inserted = 0;
		for (const row of rows) {
			const { databaseQueries } = await ctx.meta.getTransactionMetrics();
			if (databaseQueries.remaining < 100) break;
			await ctx.db.insert("users", row);
			inserted++;
		}
		if (inserted < rows.length) {
			await ctx.scheduler.runAfter(0, internal.users.importUsers, { rows: rows.slice(inserted) });
		}
	},
});
```

Keep the margin (`100` here) above what one row reads, counting your value functions, extensions and Triggers.

Each batch commits on its own, so the job is no longer all or nothing. A duplicate in the third batch stops the job and leaves the first two batches written.

### Writes that skip convex-verify

`npx convex import`, the dashboard's data editor, and any mutation that doesn't use the wrapped ctx write straight to the database. No values are filled, no column rule or link runs, and nothing is checked for uniqueness. When the rules matter, import through a mutation like the ones above.

---

## Migrations

convex-verify checks each write. Convex's schema says what a document may hold. To change a column, change the schema the Convex way, and choose on purpose which `ctx.db` the migration writes through.

### Changing a column's type

Widen, migrate, then narrow. Don't turn off `schemaValidation` to get a change through: see [below](#schemavalidation-false).

1. **Widen** the validator so it accepts the old and the new value, for example `v.union(v.string(), v.number())`, or `v.optional(...)` for a new column. Deploy, and change the code that writes the column to write the new value.
2. **Migrate** the old rows with the [migrations component](https://www.convex.dev/components/migrations), below.
3. **Narrow** the validator to the new value. On a big table, stage it first (Convex 1.47 or later): Convex checks the existing rows in the background while the wide validator stays enforced. Once `npx convex deploy --dry-run` reports it validated, move it into `defineTable`. See Convex's [staged validators](https://docs.convex.dev/database/schemas#staged-validators).

```ts
// convex/schema.ts, step 3 on a big table
posts: defineTable({
	title: v.string(),
	views: v.union(v.string(), v.number()),
}).staged({ views: v.number() }),
```

The types follow the validator in `defineTable`, not the staged one, and so do convex-verify's rules. A uniqueness rule can't name a [staged index](https://docs.convex.dev/database/reading-data/indexes/#staged-indexes) either: it isn't in the schema's types until it's enabled, as in Convex's own `withIndex`.

### Which `ctx.db` a migration writes through

The migrations component runs `migrateOne` in an internal mutation, and writes the patch it returns with `ctx.db.patch`. The `internalMutation` you give it decides whether convex-verify runs:

| Migrations                                                          | `migrateOne`'s `ctx.db`, and the patch it returns                |
| ------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `new Migrations<DataModel>(components.migrations)`                  | Convex's own. No convex-verify rule runs, like `{ skipAllRules: true }` |
| `new Migrations<DataModel>(components.migrations, { internalMutation })`, with `internalMutation` from `./functions` | Verified. Every rule runs, as in your other mutations           |

```ts
// convex/migrations.ts
import { Migrations } from "@convex-dev/migrations";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { internalMutation } from "./functions";

// Writes skip convex-verify.
export const migrations = new Migrations<DataModel>(components.migrations);

// Writes run convex-verify.
export const verifiedMigrations = new Migrations<DataModel>(components.migrations, { internalMutation });

export const viewsToNumbers = migrations.define({
	table: "posts",
	migrateOne: (ctx, post) => (typeof post.views === "string" ? { views: Number(post.views) } : undefined),
});
```

**Most migrations should skip the rules.** Reshaping a column, backfilling and fixing old data aren't edits by a user. Through the rules, a managed column like `updatedAt` would be rewritten on every row, a frozen column couldn't change, and a value function would find nobody signed in.

**Use the verified one when the writes must behave like your app's own,** for example a migration that renames usernames, where every post that copies the name has to follow. Each batch is one mutation, so the rows a link changes count towards that batch's limits. Lower the migration's `batchSize` if it throws `LINK_LIMIT_EXCEEDED`.

**After a migration that skipped the rules,** check what it may have broken:

- It changed a column in a unique index: run [`findViolations`](#finding-existing-duplicates) on that index.
- It changed a link column or a column that a link copies: run [`findBrokenLinks` and `findStale`](#existing-data), and [`repairCopies`](#existing-data) to fix the copies.

### `schemaValidation: false`

convex-verify's rules don't depend on it: they run the same with it on or off. What you lose is Convex checking every write against the schema, which is what catches the writes TypeScript can't see:

- code that uses `as any`, and mutations that take `v.any()` arguments
- `{ skipAllRules: true }` writes, and migrations that skip the rules, which nothing else checks
- dashboard edits and `npx convex import`

A bad value in a copied column also spreads to every row that copies it. Leave schema validation on, and change columns with the steps above.

---

## Upgrading from 1.x

The [upgrade guide](https://github.com/natedunn/convex-verify/tree/main/packages/convex-verify/skills/convex-verify/references/upgrade-from-1x.md) walks through it step by step, including the 1.0 wrapper API (`uniqueRowConfig(...)`, `plugins`, `createValidatePlugin`). It's written for agents but reads fine for people.

`columns` replaces `defaultValues` and `protectedColumns`:

| 1.x                                                           | 2.x                                                                                |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `defaultValues: { posts: { status: "draft" } }`               | `columns: { posts: { status: { value: "draft" } } }`                               |
| `defaultValues: () => ({ posts: { createdAt: Date.now() } })` | `columns: { posts: { createdAt: { value: () => Date.now() } } }`                   |
| `protectedColumns: { posts: ["authorId"] }`                   | `columns: { posts: { authorId: { frozen: true } } }`                               |
| `verify.defaultValues("posts", data)`                         | `verify.columns("posts", data)` (static values) or `verify.columns({ ctx, ... })` |
| `verify.protectedColumns(...)`                                | Removed: `ctx.db.patch` refuses frozen columns itself                              |

Behaviour changes to check:

- **Writes go through `ctx.db`.** 1.x returned `insert(ctx, ...)` and `patch(ctx, ...)` helpers; 2.x returns `wrapDb`. Set up `convex/functions.ts` as in the [Quick Start](#quick-start), import `mutation` from it, and turn `insert(ctx, "posts", data)` into `ctx.db.insert("posts", data)` and `patch(ctx, "posts", id, data)` into `ctx.db.patch("posts", id, data)`. `dangerouslyPatch(ctx, ...)` becomes `ctx.dangerouslyPatch(...)`.
- **`onFail` is removed.** It only existed on the helpers. A uniqueness `ConvexError` now carries the conflict in its `data` (`tableName`, `index`, the column or columns, and `existingId`): see [Error Handling](#error-handling).
- **A patch throws instead of stripping.** In 1.x a protected column passed to `patch()` was silently removed, and `onFail` got `editableColumn`. In 2.x it's a `COLUMN_RULE_ERROR`. Code that relied on the stripping should stop sending the column, or use `ctx.dangerouslyPatch()`. TypeScript flags these calls, forwarded objects included.
- **A default now applies when the caller passes `undefined` explicitly**, like a JavaScript default parameter.
- **A function default ran for the whole config;** a `value` function runs per column, and only when it's needed.
- **New:** [`links`](#links), `managedByConfigOnly` (columns only the config writes, such as `updatedAt` or the signed-in author), `ctx.db.replace` through the rules, and the escape hatches `ctx.dangerouslyInsert()` / `ctx.dangerouslyReplace()`, with `{ skipAllRules: true }` to skip every rule. In 1.x a `ctx.db.replace` skipped every rule. Extensions now also get `operation: "replace"`, with the whole document as `data`.

Uniqueness fixes that can refuse writes that 1.x allowed:

- **`uniqueColumn` reads the checked field from the index definition**, not the index name minus `by_`. An index like `by_userEmail` on `email` enforced nothing in 1.x.
- **`uniqueColumn` only takes one-field indexes, and `uniqueRow` only takes indexes with two or more fields.** A compound index in `uniqueColumn` used to enforce its first field, or nothing if its name didn't match that field.
- **Convex's `by_id` and `by_creation_time` indexes are rejected** in both.
- **`queryExistingWithNullish` (a `uniqueRow` option) works now.** In 1.x it did nothing.
- **`identifiers` is removed.** In 1.x a row that matched any listed field counted as the same document, so a duplicate could get in (two users with one email, because they shared a `clerkId`). Now only the row being patched counts. Delete the option, and write `uniqueColumn` entries as plain index names.
- **Rows that are already duplicates raise a uniqueness error** when a write touches the indexed fields.
- **A patch with an id from another table throws `ID_TABLE_MISMATCH_ERROR`.** In 1.x it patched that other document. Direct `verify.uniqueRow` / `verify.uniqueColumn` calls check the id too.

Check every unique field for existing duplicates with [`verify.findViolations`](#finding-existing-duplicates), and resolve them.

The 1.0 wrapper helpers (`defaultValuesConfig`, `protectedColumnsConfig`, `uniqueRowConfig`, `uniqueColumnConfig`) are gone. Pass plain objects instead.

---

## Custom Extensions

Custom extensions let you add your own validation and transformation logic that runs during `ctx.db.insert`, `ctx.db.patch` and `ctx.db.replace`.

### Use Cases

- **Authorization checks** - Verify the user has permission to create/modify a document
- **Data validation** - Check that values meet business rules (e.g., positive numbers, valid URLs)
- **Cross-field validation** - Ensure fields are consistent with each other
- **Normalization / sanitization** - Lowercase emails, trim slugs, clean incoming strings
- **External validation** - Check against external APIs or services
- **Audit logging** - Log operations before they complete

### Limitations

- Extensions run **after** the column rules have been applied
- Extensions **cannot modify types** - they can change runtime data, but not the TypeScript types
- Extensions may **return modified data** - use this to sanitize, normalize, or enrich payloads
- Custom extensions from `extensions: []` run **before** built-in `uniqueRow` / `uniqueColumn` configs
- Extensions may write `managedByConfigOnly` columns (they're part of the config), but not change `frozen` ones during a patch or replace: that's a `COLUMN_RULE_ERROR`. Use `ctx.dangerouslyPatch()` or `ctx.dangerouslyReplace()` for that
- Extension errors should use `ConvexError` for proper error handling on the client

### Execution Order

Custom extensions always run before built-in uniqueness checks.

- `ctx.db.insert`: column rules → custom `extensions` → copies filled → `uniqueRow` → `uniqueColumn`
- `ctx.db.patch`: column rules → custom `extensions` → frozen check → copies filled → `uniqueRow` → `uniqueColumn` → rows that copy from this one
- `ctx.db.replace`: column rules (frozen columns carried over) → custom `extensions` → frozen check → copies filled → `uniqueRow` → `uniqueColumn` → rows that copy from this one
- `ctx.db.delete`: each link's `onDelete`. Column rules and extensions don't run
- `ctx.dangerouslyInsert()` / `ctx.dangerouslyPatch()` / `ctx.dangerouslyReplace()`: the same, with `managedByConfigOnly` and `frozen` lifted
- The same with `{ skipAllRules: true }`: none of it

Column rules are a preprocessing step, not an entry in the custom `extensions` array.

### Creating an Extension

Use `createExtension`. For schema-aware typing in the callback, pass the schema as the first argument:

```ts
import { createExtension } from "convex-verify";
import { ConvexError } from "convex/values";

const normalizeEmail = createExtension(schema, (input) => {
	if (input.tableName !== "users") {
		return input.data;
	}

	if (input.operation === "insert") {
		return {
			...input.data,
			email: input.data.email.toLowerCase().trim(),
		};
	}

	return {
		...input.data,
		...(input.data.email !== undefined && {
			email: input.data.email.toLowerCase().trim(),
		}),
	};
});
```

Use a single `input` parameter instead of destructuring when you want narrowing.
That lets TypeScript narrow `data` from both `tableName` and `operation`: a whole document on `"insert"` and `"replace"`, only the changed fields on `"patch"`.

### Extension Context

Your extension function receives:

```ts
type ExtensionInput = {
	ctx: GenericMutationCtx; // The mutation ctx; its db is the verified one
	tableName: string; // Table being operated on
	operation: "insert" | "patch" | "replace";
	patchId?: GenericId; // Document ID (patch and replace)
	schema: SchemaDefinition; // Schema reference
	data: unknown; // The data so far: column rules and earlier extensions have run
};
```

### Example: Required Fields

```ts
const requiredFields = createExtension(schema, (input) => {
	if (input.tableName !== "posts" || input.operation === "patch") {
		return input.data;
	}

	for (const field of ["title", "content"] as const) {
		if (!input.data[field]) {
			throw new ConvexError({
				code: "VALIDATION_ERROR",
				message: `Missing required field: ${field}`,
			});
		}
	}

	return input.data;
});
```

### Example: Async Authorization Check

```ts
const ownership = createExtension(schema, async (input) => {
	if (input.tableName !== "posts" || input.operation !== "patch") {
		return input.data;
	}

	const doc = await input.ctx.db.get(input.tableName, input.patchId);
	const identity = await input.ctx.auth.getUserIdentity();

	if (doc?.authorId !== identity?.subject) {
		throw new ConvexError({
			code: "UNAUTHORIZED",
			message: "You don't have permission to edit this document",
		});
	}

	return input.data;
});
```

### Using Custom Extensions

Add extensions to the `extensions` array in your config:

```ts
const { wrapDb } = verifyConfig(schema, {
	extensions: [requiredFields, ownership],
});
```

---

## Error Handling

### Uniqueness conflicts

A uniqueness error carries the conflict in its `data`: the table, the index, the column (`uniqueColumn`) or columns (`uniqueRow`), and `existingId`, the row that already has the value. Catch it to react, for example to return the existing row:

```ts
import { ConvexError } from "convex/values";
import type { UniqueColumnErrorData } from "convex-verify";

try {
	return await ctx.db.insert("users", { email, username });
} catch (error) {
	if (error instanceof ConvexError && error.data.code === "UNIQUE_COLUMN_VERIFICATION_ERROR") {
		const { existingId } = error.data as UniqueColumnErrorData;
		if (existingId) return ctx.db.normalizeId("users", existingId);
	}
	throw error;
}
```

An uncaught error reaches the client with this `data`, like any `ConvexError`.

### Error Types

The built-in rules throw `ConvexError` with these codes:

- `COLUMN_RULE_ERROR` - A column rule refused the write (`data.column` names the column)
- `UNIQUE_ROW_VERIFICATION_ERROR` - Duplicate row detected (`data` has `tableName`, `index`, `columns`, `existingId`)
- `UNIQUE_COLUMN_VERIFICATION_ERROR` - Duplicate column value detected (`data` has `tableName`, `index`, `column`, `existingId`)
- `LINK_COPY_COLUMN` - The write passed a copy column (`data.column`); change the row it's copied from instead
- `LINK_TARGET_MISSING` - A link points at a row that doesn't exist (`data.column` is the link column)
- `LINK_DELETE_BLOCKED` - Rows still point at the deleted row through a `"block"` link (`data.link` is `{ from, to, linkColumn }`)
- `LINK_LIMIT_EXCEEDED` - The change reaches more linked rows than fit in this mutation, or than `maxDependents`. Nothing was written
- `ID_TABLE_MISMATCH_ERROR` - A patch, replace or delete was given an id from a different table

---

## TypeScript

This library provides full type inference:

- `ctx.db.insert` makes columns with a `value` optional and blocks `managedByConfigOnly` columns
- `ctx.db.patch` and `ctx.db.replace` block `frozen` and `managedByConfigOnly` columns, including in forwarded objects
- An id from another table is reported as the wrong id, as in Convex's own `ctx.db.patch`
- Copy columns of a link are blocked in every write
- All configs are type-checked against your schema
- Index names are validated against your schema's indexes

---

## License

MIT
