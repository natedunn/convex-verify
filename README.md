# convex-verify

A data integrity checker for Convex writes. Declare the rules once, typed from your schema, and `ctx.db` refuses any write that breaks them.

convex-verify checks; it doesn't write for you. The data a write stores is what your code passed, plus what your [extensions](#extensions) return. Extensions are the one place that writes, and you write them.

## Features

- **Verified `ctx.db`**: `ctx.db.insert/patch/replace/delete` run the rules, and you keep writing plain Convex code, Triggers included
- **Column rules**: keep a column out of callers' hands (`protectFromCaller`), or lock it after insert (`lockAfterInsert`)
- **Unique constraints**: unique rows and columns, using your indexes
- **Links**: refuse an id that points at a missing row, and a delete that would leave rows pointing at nothing
- **Checks without a write**: dry runs, direct uniqueness checks, and audits of the data already there
- **Extensions**: your own checks and transforms, run inside every write
- **Type-safe**: every rule is checked against your schema, and blocked columns are TypeScript errors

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

convex-verify ships an [agent skill](https://github.com/natedunn/convex-verify/tree/main/packages/convex-verify/skills/convex-verify) for coding agents (Claude Code, Codex, Cursor, Antigravity and others). It has step-by-step guides for starting a new app, adding convex-verify to an existing app with data, and upgrading from 1.x or 2.x.

```bash
npx skills add natedunn/convex-verify   # install it from GitHub
npx skills sync                          # or link the copy in node_modules, which matches your installed version
```

An agent without skills support can read `node_modules/convex-verify/skills/convex-verify/SKILL.md` directly.

## Quick Start

### 1. Declare the rules

```ts
// convex/verify.ts
import { createExtension, verifyConfig } from "convex-verify";
import { ConvexError } from "convex/values";

import schema from "./schema";

// The signed-in user writes a post, and every write stamps updatedAt.
const stampPosts = createExtension(schema, async (input) => {
	if (input.tableName !== "posts") return input.data;
	const updatedAt = Date.now();
	if (input.operation === "insert") {
		const identity = await input.ctx.auth.getUserIdentity();
		if (!identity) throw new ConvexError("Not signed in");
		return { ...input.data, authorId: identity.subject, updatedAt };
	}
	return { ...input.data, updatedAt };
});

export const { wrapDb, verify } = verifyConfig(schema, {
	// Callers can't pass these: the extension writes them.
	protectFromCaller: { posts: ["authorId", "updatedAt"] },
	// Set on insert, then nobody changes them, extensions included.
	lockAfterInsert: { posts: ["authorId", "orgId"] },

	uniqueRow: { posts: ["by_author_slug"] },
	uniqueColumn: { users: ["by_email", "by_username"] },

	extensions: [stampPosts],
});
```

`authorId` is in both lists, so it's written once, by the extension, and never changes.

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
	args: { title: v.string(), slug: v.string(), orgId: v.string() },
	handler: async (ctx, args) => {
		// authorId and updatedAt are written by the extension: you can't pass them.
		return await ctx.db.insert("posts", args);
	},
});

export const updatePost = mutation({
	args: { id: v.id("posts"), title: v.string() },
	handler: async (ctx, args) => {
		await ctx.db.patch("posts", args.id, {
			title: args.title,
			// orgId: "another_org", // TypeScript error, and a COLUMN_RULE_ERROR from untyped code
		});
	},
});
```

Without convex-helpers, wrap the ctx at the top of each handler instead. The handler's own ctx comes from Convex's `mutation`:

```ts
// convex/posts.ts
import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { wrapDb } from "./verify";

export const createPost = mutation({
	args: { title: v.string(), slug: v.string(), orgId: v.string() },
	handler: async (rawCtx, args) => {
		const ctx = wrapDb(rawCtx);
		return await ctx.db.insert("posts", args);
	},
});
```

Every mutation file then imports from `./_generated/server`, so the [ESLint](#eslint) rule that keeps mutations on the verified ctx doesn't fit this setup.

---

## The verified ctx

What `wrapDb(ctx)` returns, and so what a handler gets from a mutation in `./functions`:

| On `ctx`                                          | What it does                                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `ctx.db.insert` / `patch` / `replace`             | Writes through the rules: column rules, extensions, links, then uniqueness                       |
| `ctx.db.delete`                                   | Checks that the id belongs to the named table, then refuses it while a link has rows pointing at the row |
| `ctx.db.get` / `query` / `normalizeId` / `system` | Convex's own reads                                                                               |
| `ctx.dangerouslyInsert` / `Patch` / `Replace`     | Escape hatches: the same write with the rules you name skipped, or every rule with `{ skipAllRules: true }`. See [Escape hatches](#escape-hatches) |

- **Writes take the table name.** `ctx.db.patch("posts", id, value)`; the old id-only forms are refused.
- **The escape hatches are on `ctx`, not `ctx.db`,** because db wrappers such as Triggers rebuild `ctx.db` with only Convex's methods. They write through `ctx.db`, so Triggers see them. Call them as methods of `ctx`, not destructured.
- **Helper functions** take `MutationCtx` from `./functions`. A helper typed with Convex's own `MutationCtx` still accepts the verified ctx, but inside it TypeScript checks writes as Convex's; the rules still run.
- **Writes on one `ctx` run one at a time,** in the order you call them, even inside a `Promise.all`. Each write checks uniqueness before it writes, so two inserts of the same unique value started together could otherwise both pass the check. Reads aren't queued.
- **A raw `mutation` from `./_generated/server` skips the rules,** like any unwrapped `ctx.db`. See [ESLint](#eslint) to keep mutations on the verified ctx.

### Where the unwrapped ctx comes from

`wrapDb` replaces `ctx.db`, and the verified ctx doesn't keep the original: there's no `ctx.rawDb`. The unwrapped ctx is the one Convex gives you:

- **`mutation` and `internalMutation` from `./_generated/server`.** `convex/functions.ts` wraps them, and is the one file the [ESLint](#eslint) rule lets import them.
- **convex-test's `t.run`.** Call `wrapDb(ctx)` to test through the rules, and use `ctx.db` to set up rows the rules would refuse.
- **Inside a verified handler there isn't one.** To write without the rules, use an [escape hatch](#escape-hatches) with `{ skipAllRules: true }`: it writes through `ctx.db`, so Triggers still fire, and it shows up in review. Code that should skip convex-verify altogether, such as a migration, gets Convex's own mutation instead: see [Which `ctx.db` a migration writes through](#which-ctxdb-a-migration-writes-through).

### With Triggers

With [convex-helpers Triggers](https://github.com/get-convex/convex-helpers#triggers), pass them to `wrapDb`. Triggers then fire for every write. Writes made in trigger handlers are checked too, and trigger handlers get the verified types:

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

### Extensions or Triggers?

Both run your code on writes. They do different jobs:

|                      | Extension                                                     | Trigger (convex-helpers)                                      |
| -------------------- | ------------------------------------------------------------- | ------------------------------------------------------------- |
| Runs                 | Before the write, inside the rules                            | After the write                                               |
| Gets                 | The row about to be written                                   | The change: the old and new document                          |
| Can change           | Only that row: what it returns is what gets written           | Any row, through its own `ctx.db` writes (which are checked)  |
| Its `ctx.db`         | Read-only                                                     | The verified db                                               |
| Use it for           | Normalizing, stamping columns, refusing a write               | Denormalized counts, logs, keeping other tables in step       |

So `updatedAt` belongs in an extension, and a post's comment count in a trigger. A trigger can't clean up before a link checks a delete: it runs after the delete was already refused. See [Cleaning up before a delete](#cleaning-up-before-a-delete).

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
				message: "Escape hatch: it skips the rules it names, or every rule with { skipAllRules: true }. Add an eslint-disable comment with the reason.",
			})),
		],
	},
}
```

---

## API Reference

### `verifyConfig(schema, config)`

```ts
const { wrapDb, verify } = verifyConfig(schema, {
  protectFromCaller?: { posts?: ["authorId", "updatedAt"] },
  lockAfterInsert?: { posts?: ["orgId"] },
  uniqueRow?: { posts?: ["by_author_slug"] },
  uniqueColumn?: { users?: ["by_email", "by_username"] },
  links?: [{ from: "profiles", to: "posts", linkColumn: "authorProfileId" }],
  extensions?: [createExtension(schema, fn)],
});
```

Every key is checked against your schema: an unknown option, table, column or index is a TypeScript error, and a runtime error from untyped code when `verifyConfig` runs.

| Returns  | Description                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------- |
| `wrapDb` | Wraps a mutation ctx so `ctx.db` runs the rules (see [The verified ctx](#the-verified-ctx))       |
| `verify` | Checks without a write: [dry runs](#dry-runs), [`uniqueColumn` / `uniqueRow`](#checking-uniqueness-directly) if configured, [`findViolations`](#finding-existing-duplicates), and [`findBrokenLinks`](#existing-data) with `links` |

### Order of a write

Every rule of a write runs before the write, in this order. The first that fails throws, and nothing is written.

1. **`protectFromCaller`**: the caller passed a protected column
2. **`lockAfterInsert`** on what the caller passed (patch, replace)
3. **`extensions`**, in array order
4. **`protectFromCaller`** again (insert, replace): each protected column the schema requires is there, so an extension wrote it
5. **`lockAfterInsert`** on what the extensions returned (patch, replace)
6. **`links`**: each link column the write sets points at a row that exists
7. **`uniqueRow`**, then **`uniqueColumn`**
8. the write

`ctx.db.delete` checks the id's table and the links that point at the table, then deletes.

---

## Column rules

Two lists of columns, typed from your schema:

```ts
const { wrapDb } = verifyConfig(schema, {
	protectFromCaller: { posts: ["authorId", "updatedAt"] },
	lockAfterInsert: { posts: ["authorId", "orgId"] },
	extensions: [stampPosts],
});
```

| Rule                | What it means                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| `protectFromCaller` | Callers can't pass the column, on any write. An extension writes it.                              |
| `lockAfterInsert`   | The column is set on insert, then nobody changes it, extensions included.                         |
| both                | An extension sets it on insert, and it never changes: a row's author, its creation time.         |

What each write does:

| | `ctx.db.insert` | `ctx.db.patch` | `ctx.db.replace` |
| --- | --- | --- | --- |
| `protectFromCaller` | Refused from the caller; optional in the type, since an extension writes it | Refused from the caller | Refused from the caller |
| `lockAfterInsert` | Set by the caller or an extension | Refused, from the caller or an extension, even as `undefined` (that would remove it) | Keeps its stored value. Refused from the caller, even unchanged; an extension may not change it |

- **Nothing is stripped silently.** A blocked column is a TypeScript error, and a `ConvexError` with code `COLUMN_RULE_ERROR` from untyped code. The error names the rule and the way around it, e.g. `posts.orgId is in lockAfterInsert: it can't change after insert. Leave it out. To change it anyway, use ctx.dangerouslyPatch(..., { skip: ["lockAfterInsert"] }).`
- **On insert and replace, `undefined` counts as left out.** On a patch it removes the field, so it counts as a change.
- **`ctx.db.replace` removes the fields you leave out,** as in plain Convex, except locked columns, which it carries over. A protected column that isn't locked is removed unless an extension writes it.
- **A required protected column must come from an extension.** Only an extension can write it, so if it's still missing after the extensions ran on an insert or replace, the write is refused with `COLUMN_RULE_ERROR` (`rule: "protectFromCaller"`), e.g. `posts.authorId is required and in protectFromCaller, so an extension must write it, but it's still missing after the extensions ran on this insert.` Convex would refuse the write too, but its missing-field error points at the write, not at the extension. "Required" comes from the schema: an optional column isn't checked, and in a union table only a column every member requires is. A patch isn't checked, since it doesn't write a whole document.
- **A rule never writes a value.** Defaults, timestamps and the signed-in author come from an [extension](#extensions), or from the caller.

### Types

A blocked column stays in the input type, as `ProtectedColumnBlocked` or `LockedColumnBlocked`, which no value fits. So passing one is a type error, even inside a forwarded object or a spread like `ctx.db.patch("posts", id, args)`. The one gap is a literal `undefined`, which TypeScript allows on an optional key: on a patch, the runtime still refuses it for a locked column.

### Escape hatches

`ctx.dangerouslyInsert()`, `ctx.dangerouslyPatch()` and `ctx.dangerouslyReplace()` are on the verified `ctx`. They write through `ctx.db`, so Triggers still see them. The last argument says which rules to skip, and is required:

```ts
// Move a post to another org on purpose. Everything else still runs.
await ctx.dangerouslyPatch("posts", id, { orgId: newOrgId }, { skip: ["lockAfterInsert"] });

// Import a post with its original author and timestamp, without the extension restamping them.
await ctx.dangerouslyInsert("posts", imported, { skip: ["protectFromCaller", "extensions"] });

// Backfill views on old posts: Convex's own write, as if convex-verify weren't there.
await ctx.dangerouslyPatch("posts", post._id, { views: 0 }, { skipAllRules: true });
```

| Option                  | What it skips                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `{ skip: [...] }`       | The rules you name: `"protectFromCaller"`, `"lockAfterInsert"`, `"extensions"`, `"links"`, `"uniqueRow"`, `"uniqueColumn"`. The rest run, and the types lift only the named column rules. |
| `{ skipAllRules: true }` | All of convex-verify. It takes Convex's own input types, so every required column must be passed. Only your Triggers and Convex's schema validation still apply, unless the schema sets [`schemaValidation: false`](#schemavalidation-false). |

- **A column in both lists needs both skipped** to change it: `{ skip: ["protectFromCaller", "lockAfterInsert"] }`. That includes removing it with `undefined` on a replace: with only `"lockAfterInsert"` skipped, it keeps its stored value.
- **An extension still runs** unless you skip `"extensions"`. An extension that stamps `updatedAt` stamps it on an import too.
- **`dangerouslyReplace` with `lockAfterInsert` skipped** keeps a locked column you leave out. Pass it as `undefined` to remove it.
- **There's no `dangerouslyDelete`.** A delete that links refuse needs its dependents cleaned up first.

Use them for rare, deliberate exceptions: seeds, imports, migrations, restoring backups, admin fixes. `{ skipAllRules: true }` is for maintenance code the rules get in the way of: a cron or migration has no signed-in user for an extension to read. A product feature that routinely changes a locked column is a sign the column shouldn't be locked.

`ctx.db.patch`, `ctx.db.replace`, `ctx.db.delete` and the escape hatches check that the id belongs to the table you pass, and write with Convex's table-checked `ctx.db.patch(tableName, id, value)` and friends.

---

## `uniqueRow`

Enforces uniqueness across multiple columns using indexes with two or more fields. Useful for things like "unique slug per author" or "unique name per organization". For a single column, use `uniqueColumn`.

```ts
const { wrapDb } = verifyConfig(schema, {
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

```ts
const { wrapDb } = verifyConfig(schema, {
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

TypeScript only accepts one-field indexes here (and indexes with two or more fields in `uniqueRow`), and `verifyConfig` throws on the wrong shape from untyped code. Convex's built-in `by_id` and `by_creation_time` indexes can't be used for uniqueness rules. `uniqueColumn` has no options, so each entry is just an index name.

---

## `links`

A link says that rows in one table (`to`) point at a row in another (`from`) through an id column. It checks two things on every write, and never writes a row itself:

- **The row it points at exists.** A write whose link column points at a row that doesn't exist is refused with `LINK_TARGET_MISSING`.
- **Nothing is left pointing at a deleted row.** Deleting a row that rows still point at is refused with `LINK_DELETE_BLOCKED`.

What happens to the rows that point at a deleted row (delete them, move them, keep them) is your app's code. The link checks that your code did it.

```ts
// convex/schema.ts
posts: defineTable({
	title: v.string(),
	authorProfileId: v.id("profiles"),
}).index("by_author", ["authorProfileId"]),
comments: defineTable({
	postId: v.id("posts"),
	text: v.string(),
}).index("by_post", ["postId"]),
```

```ts
// convex/verify.ts
export const { wrapDb, verify } = verifyConfig(schema, {
	links: [
		{ from: "profiles", to: "posts", linkColumn: "authorProfileId" },
		{ from: "posts", to: "comments", linkColumn: "postId" },
	],
});
```

Then write as usual:

```ts
// Refused with LINK_TARGET_MISSING if the profile doesn't exist.
const postId = await ctx.db.insert("posts", { title: "Hi", authorProfileId: profileId });

// Refused with LINK_DELETE_BLOCKED while the post has comments.
await ctx.db.delete("posts", postId);

// Delete what points at it first, then the post.
const comments = await ctx.db
	.query("comments")
	.withIndex("by_post", (q) => q.eq("postId", postId))
	.collect();
for (const comment of comments) await ctx.db.delete("comments", comment._id);
await ctx.db.delete("posts", postId);
```

| Option       | What it does                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------- |
| `from`       | The table the link points at                                                                  |
| `to`         | The table that holds the link column                                                          |
| `linkColumn` | A `v.id(from)` column on `to`, optional or not. The schema needs an index that starts with it |

- **Inserts check every link column; a patch checks the link columns it sets.** An empty or `null` link column is fine.
- **A row may point at itself,** as a reply thread's first comment might. That doesn't block its own delete.
- **Rows meant to outlive what they point at** (history kept for undo, an audit log) aren't a link: leave the column unlinked, or copy what you need into a plain column.
- **`{ skip: ["links"] }` and `{ skipAllRules: true }`** skip the target check on an escape hatch write. Nothing skips the delete check, since there's no `dangerouslyDelete`.

### Cleaning up before a delete

A link never deletes or changes other rows, so you write that part, in the same mutation and before the delete:

- **A few dependents:** delete or relink them in the mutation, as above. Put it in a helper (`deletePost(ctx, postId)`) so every caller does the same.
- **Many dependents:** Convex allows 16,000 writes per mutation, so delete them in [scheduled batches](#bulk-writes) and delete the parent in the last one. The link refuses the parent until the batches are done, so a batch that stops early can't leave rows pointing at nothing.
- **Convex-helpers Triggers run after the write,** so a trigger can't clean up before the link checks the delete. Clean up in the mutation.

### Many-to-many

An array of ids can't be a link column, because [Convex can't index into arrays](https://stack.convex.dev/relationship-structures-let-s-talk-about-schemas). Use a join table with one row per pair, and a link for each side:

```ts
postTags: defineTable({ postId: v.id("posts"), tagId: v.id("tags") })
	.index("by_post", ["postId"])
	.index("by_tag", ["tagId"]),
```

```ts
links: [
	{ from: "posts", to: "postTags", linkColumn: "postId" },
	{ from: "tags", to: "postTags", linkColumn: "tagId" },
],
```

### What links cost

| Write                                          | Extra work                                                    |
| ---------------------------------------------- | ------------------------------------------------------------- |
| Insert, or a patch or replace that sets a link | 1 read per link column it sets                                |
| A patch that doesn't set a link column         | Nothing                                                       |
| Delete                                         | 1 query per link that points at the table, reading at most 102 rows |

For TypeScript, links are cheap to check: 600 links on a 600-table schema add well under a second.

### Existing data

Links only check writes that go through the verified `ctx.db`. Rows from before the link, dashboard edits, `npx convex import`, plain Convex mutations and `{ skipAllRules: true }` skip them. `verify.findBrokenLinks` finds what those leave:

| Function                                             | What it does                                                                                 |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `verify.findBrokenLinks(ctx, table, paginationOpts)` | Lists rows whose link points at a row that doesn't exist: `{ id, linkColumn, from, missingId }` |

It's read-only and returns Convex's own pagination result, like [`findViolations`](#finding-existing-duplicates): call it once per Convex function, and expect empty pages. It reads the page, plus one read per row it points at.

```ts
// convex/audit.ts
export const brokenComments = internalQuery({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, { paginationOpts }) => verify.findBrokenLinks(ctx, "comments", paginationOpts),
});
```

In tests, run it over every linked table after each test: it catches cleanup a function forgot, in every test and not only the link tests.

---

## Checks without a write

### Dry runs

`verify.dryRunInsert`, `dryRunPatch`, `dryRunReplace` and `dryRunDelete` run everything the write would, and write nothing. They take a query's ctx or a mutation's (anything with `auth` and a `db` that reads), so a form can ask before it submits:

```ts
// convex/posts.ts
import { v } from "convex/values";
import { query } from "./_generated/server";
import { verify } from "./verify";

export const checkNewPost = query({
	args: { title: v.string(), slug: v.string(), orgId: v.string() },
	handler: (ctx, args) => verify.dryRunInsert(ctx, "posts", args),
});
```

A dry run returns the data the write would store, after extensions, or every error it found:

```ts
{ ok: true, data: { title: "Hi", slug: "hi", orgId: "org_1", authorId: "user_1", updatedAt: 1767225600000 } }
{ ok: false, errors: [{ code: "UNIQUE_ROW_VERIFICATION_ERROR", message: "posts already has a row with …", existingId: "k12…", … }] }
```

- **It collects every error,** where the write throws the first. A protected column and a duplicate slug come back together.
- **An extension that throws a `ConvexError` stops the dry run,** since the checks after it need its data. It comes back as `EXTENSION_ERROR`, with the extension's own error in `data`.
- **It takes `{ skip: [...] }`,** like the escape hatches, to ask what a `dangerously*` write would do.
- **`dryRunDelete(ctx, table, id)`** says whether a link would refuse the delete.
- **An id from another table** comes back as `ID_TABLE_MISMATCH_ERROR` in `errors`.

The result is only true at the moment it's read. The write checks again: two users can both see a slug as free, and the second write is still refused.

### Checking uniqueness directly

With `uniqueColumn` or `uniqueRow` configured, `verify.uniqueColumn` and `verify.uniqueRow` check one rule, and return `{ ok: true }` or `{ ok: false, errors }`. They take a query's ctx or a mutation's, and partial data: only the configured unique fields in it are checked.

```ts
// Is this email free?
const result = await verify.uniqueColumn(ctx, "users", { email: "alice@example.com" });
if (!result.ok) return { taken: true, errors: result.errors };

// Would renaming this user conflict? Pass the id: the row doesn't conflict with itself.
await verify.uniqueColumn(ctx, "users", userId, { username: "alice" });
```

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

Each verified insert reads the database once for each `uniqueColumn` and `uniqueRow` index on its table, and once per link column it sets. Extensions and Triggers add their own reads. `users` above has two unique indexes, so one mutation fits about 2,000 rows. Without convex-verify, the same insert reads nothing.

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

Keep the margin (`100` here) above what one row reads, counting your extensions and Triggers.

Each batch commits on its own, so the job is no longer all or nothing. A duplicate in the third batch stops the job and leaves the first two batches written.

### Writes that skip convex-verify

`npx convex import`, the dashboard's data editor, and any mutation that doesn't use the wrapped ctx write straight to the database. No extension, column rule or link runs, and nothing is checked for uniqueness. When the rules matter, import through a mutation like the ones above.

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

**Most migrations should skip the rules.** Reshaping a column, backfilling and fixing old data aren't edits by a user. Through the rules, an extension that stamps `updatedAt` would rewrite it on every row, a locked column couldn't change, and an extension that reads the signed-in user would find nobody.

**Use the verified one when the writes must behave like your app's own,** for example a migration that must be refused when a link points at a row that doesn't exist.

**After a migration that skipped the rules,** check what it may have broken:

- It changed a column in a unique index: run [`findViolations`](#finding-existing-duplicates) on that index.
- It changed a link column or deleted rows: run [`findBrokenLinks`](#existing-data) on the tables that link to them.

### `schemaValidation: false`

convex-verify's rules don't depend on it: they run the same with it on or off, including the check that a required protected column was written. What you lose is Convex checking every write against the schema, which is what catches the writes TypeScript can't see:

- code that uses `as any`, and mutations that take `v.any()` arguments
- `{ skipAllRules: true }` writes, and migrations that skip the rules, which nothing else checks
- dashboard edits and `npx convex import`

---

## Upgrading

The step-by-step guides are written for agents but read fine for people:

- [From 2.x](https://github.com/natedunn/convex-verify/tree/main/packages/convex-verify/skills/convex-verify/references/upgrade-from-2x.md)
- [From 1.x](https://github.com/natedunn/convex-verify/tree/main/packages/convex-verify/skills/convex-verify/references/upgrade-from-1x.md), including the 1.0 wrapper API (`uniqueRowConfig(...)`, `plugins`, `createValidatePlugin`)

### From 2.x to 3.0

3.0 makes convex-verify a checker: it refuses writes and reports problems, and only your extensions write data. `columns`, which filled values, and the link options that wrote rows are gone.

| 2.x                                                       | 3.0                                                                                       |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `columns: { posts: { status: { value: "draft" } } }`      | The caller passes `status`, or an extension writes it and `status` goes in `protectFromCaller` |
| `{ value: fn, managedByConfigOnly: true }`                | `protectFromCaller: { posts: ["col"] }`, plus an extension that writes it                |
| `{ frozen: true }`                                        | `lockAfterInsert: { posts: ["col"] }`                                                     |
| `{ value: fn, managedByConfigOnly: true, frozen: true }`  | The column in both lists, plus an extension that writes it on insert                      |
| `ColumnValueCtx` in a value function                      | `input.ctx` in the extension: the same `auth` and read-only `db`                          |
| `verify.columns(...)`                                     | `verify.dryRunInsert(ctx, table, value)` (or `dryRunPatch` / `dryRunReplace`)             |
| `ctx.dangerouslyPatch(table, id, value)`                  | `ctx.dangerouslyPatch(table, id, value, { skip: ["lockAfterInsert"] })`: name the rules   |
| `onDelete: "block"`                                       | Remove it: every link refuses the delete                                                  |
| `onDelete: "allow"`                                       | Remove the link: rows meant to outlive their target aren't a link                         |
| `await verify.uniqueColumn(...)` throws                   | It returns `{ ok, errors }`: throw `new ConvexError(result.errors[0]!)` to keep the old behaviour |
| `const { config } = verifyConfig(...)`                    | Removed: keep the object in a variable if you need it                                     |
| `convex-verify/core`, `convex-verify/utils`               | `convex-verify`, the only entry point                                                     |
| `createExtension<typeof schema>(fn)`                      | `createExtension(schema, fn)`                                                             |

Behaviour changes to check:

- **Extensions get a read-only `ctx.db`.** They change the row being written, and nothing else. An extension that wrote other rows becomes a Trigger, or code in the mutation.
- **A protected column on a replace** is removed unless an extension writes it. A 2.x `managedByConfigOnly` column was rewritten from its `value`.
- **A wrong index shape in `uniqueColumn` or `uniqueRow` throws when `verifyConfig` runs,** not on the first write.
- **Uniqueness errors always carry the conflict:** `tableName`, `index`, `column` or `columns`, and `existingId` are no longer optional.
- **A replace of a row that doesn't exist** throws a `ConvexError` with code `DOCUMENT_NOT_FOUND_ERROR`, not a plain `Error`.
- **A required protected column no extension wrote** is a `COLUMN_RULE_ERROR` before the write, instead of Convex's missing-field error.

---

## Extensions

Extensions are your own code inside every write. **They're the only place convex-verify writes data:** an extension gets the row about to be written and returns it, changed or not. What it returns is what the rules check next, and what gets written.

- **Normalize:** lowercase an email, trim a slug. They run before uniqueness, so `A@x.com` and `a@x.com` conflict.
- **Stamp columns:** `updatedAt`, the signed-in author, a default status. Put them in `protectFromCaller` so callers can't pass them.
- **Refuse a write:** throw a `ConvexError`, for a business rule or an authorization check.

An extension changes only the row being written: its `ctx.db` can only read (`get`, `query`, `normalizeId`, `system`). To write other rows, use a [Trigger](#extensions-or-triggers) or the mutation itself.

### Creating an extension

```ts
import { createExtension } from "convex-verify";

const normalizeEmail = createExtension(schema, (input) => {
	if (input.tableName !== "users") return input.data;
	if (input.operation === "patch") {
		return input.data.email === undefined
			? input.data
			: { ...input.data, email: input.data.email.toLowerCase().trim() };
	}
	return { ...input.data, email: input.data.email.toLowerCase().trim() };
});
```

Take a single `input` parameter instead of destructuring, so TypeScript narrows `data` from `tableName` and `operation`: a whole document on `"insert"` and `"replace"`, only the changed fields on `"patch"`. `createExtension(fn)`, without the schema, makes one that works on any table, with `data` typed `unknown`.

On insert and replace, `data` is typed as the whole document, but protected columns aren't in it until an extension writes them: `createExtension` can't see the config. Don't read a protected column from `input.data` on insert.

### What an extension gets

```ts
type ExtensionInput = {
	ctx: { auth: Auth; db: GenericDatabaseReader }; // who is signed in, and a db that can only read
	tableName: string;
	operation: "insert" | "patch" | "replace";
	patchId?: GenericId; // the written row's id, on patch and replace
	getStoredDocument?: () => Promise<Doc>; // the row before this write, on patch and replace
	schema: SchemaDefinition;
	data: unknown; // the row so far: what the caller passed, after earlier extensions
};
```

On a replace, `data` is the whole new document, with locked columns already carried over.

**`input.getStoredDocument()`** returns the row as stored before this write, typed by table. A patch's `data` holds only the changed fields, so this is how an extension sees the rest: `{ ...(await input.getStoredDocument()), ...input.data }` is the row after the patch, as far as the extensions so far have it (a key patched to `undefined` removes that field). It reads on the first call only, and every extension of the write shares that read; on a replace the row is already loaded, so it costs nothing. The row is frozen, all the way down, since the rules check against it (a replace's locked columns): changing it throws a `TypeError`, so spread it instead, as in `{ ...stored, title }`. A spread copies only the outer object: nested arrays and objects stay frozen, in what you return too, so copy one to change it (`labels: [...stored.labels, "x"]`). TypeScript catches `stored.title = ...`, but not a change to a nested value, which only throws when it runs. An extension that doesn't call it reads nothing. It throws a `ConvexError` with code `DOCUMENT_NOT_FOUND_ERROR` if the row doesn't exist. On insert there's no stored row, and it's `undefined`.

### Example: refusing a write

```ts
const ownership = createExtension(schema, async (input) => {
	if (input.tableName !== "posts" || input.operation === "insert") return input.data;

	const post = await input.getStoredDocument();
	const identity = await input.ctx.auth.getUserIdentity();
	if (post.authorId !== identity?.subject) {
		throw new ConvexError({ code: "UNAUTHORIZED", message: "You can't edit this post." });
	}
	return input.data;
});
```

### Order

Extensions run in array order, after the caller's column rules and before links and uniqueness (see [Order of a write](#order-of-a-write)). A `lockAfterInsert` check runs again on what they return, so an extension can't change a locked column either. `{ skip: ["extensions"] }` on an escape hatch or a dry run leaves them out.

```ts
const { wrapDb } = verifyConfig(schema, {
	extensions: [normalizeEmail, ownership],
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
		return ctx.db.normalizeId("users", existingId);
	}
	throw error;
}
```

An uncaught error reaches the client with this `data`, like any `ConvexError`. To ask first instead of catching, use a [dry run](#dry-runs) or a [direct check](#checking-uniqueness-directly).

### Error codes

A write throws a `ConvexError` with one of these codes; a dry run or direct check returns them in `errors`. Each has a `message`, and the type `VerifyErrorData` covers them all.

- `COLUMN_RULE_ERROR` - A column rule refused the write (`data` has `rule`, `tableName`, `column`)
- `UNIQUE_ROW_VERIFICATION_ERROR` - Duplicate row detected (`data` has `tableName`, `index`, `columns`, `existingId`)
- `UNIQUE_COLUMN_VERIFICATION_ERROR` - Duplicate column value detected (`data` has `tableName`, `index`, `column`, `existingId`)
- `LINK_TARGET_MISSING` - A link points at a row that doesn't exist, or at an id from another table (`data.column` is the link column)
- `LINK_DELETE_BLOCKED` - Rows still point at the deleted row through a link (`data.link` is `{ from, to, linkColumn }`)
- `ID_TABLE_MISMATCH_ERROR` - A patch, replace or delete was given an id from a different table (`data.tableName` is the table named)
- `DOCUMENT_NOT_FOUND_ERROR` - A replace, a dry run of a patch, replace or delete, or `getStoredDocument()` named a row that doesn't exist (`data` has `tableName`, `id`). A plain patch of a missing row fails with Convex's own error.
- `EXTENSION_ERROR` - Dry runs only: an extension threw a `ConvexError`, kept in `data.data`. A real write throws the extension's own error.

---

## TypeScript

- `ctx.db.insert` blocks `protectFromCaller` columns and leaves them optional, since an extension writes them
- `ctx.db.patch` and `ctx.db.replace` block protected and locked columns, including in forwarded objects and spreads
- The escape hatches lift only the column rules their `skip` names
- An id from another table is reported as the wrong id, as in Convex's own `ctx.db.patch`
- Every config is checked against your schema: tables, columns, indexes and links

---

## License

MIT
