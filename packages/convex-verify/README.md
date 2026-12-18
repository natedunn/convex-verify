# convex-verify

Drop in and composable utilities for validating, transforming, and protecting writes in your Convex database.

## Features

- **Type-safe writes** - Full TypeScript inference for your schema
- **Verified `ctx.db`** - In a custom mutation, `ctx.db.insert/patch/replace` run the rules, with convex-helpers Triggers too
- **Column rules** - Give columns a value, let only the config write them, or freeze them after insert
- **Unique constraints** - Enforce unique rows and columns using your indexes
- **Extensible** - Create your own validation and mutation extensions

## Installation

```bash
pnpm add convex-verify
npm install convex-verify
bun add convex-verify
```

**Peer Dependencies:**

- `convex` >= 1.34.1 (tested with 1.34.1 and 1.51.2)

For the [verified `ctx.db`](#verified-ctxdb) in custom mutations, also install [convex-helpers](https://www.npmjs.com/package/convex-helpers) (tested with 0.1.140). convex-verify doesn't import it.

## Using with AI agents

convex-verify ships an [agent skill](https://github.com/natedunn/convex-verify/tree/main/packages/convex-verify/skills/convex-verify) for coding agents (Claude Code, Codex, Cursor, Antigravity and others). It has step-by-step guides for three cases: starting a new app, adding convex-verify to an existing app with data, and upgrading from 1.x.

```bash
npx skills add natedunn/convex-verify   # install it from GitHub
npx skills sync                          # or link the copy in node_modules, which matches your installed version
```

An agent without skills support can read `node_modules/convex-verify/skills/convex-verify/SKILL.md` directly.

## Quick Start

```ts
import { verifyConfig, type ColumnValueCtx } from "convex-verify";
import { ConvexError } from "convex/values";

import schema from "./schema";

export const { wrapDb, insert, patch, replace, dangerouslyInsert, dangerouslyPatch, dangerouslyReplace, verify, config } = verifyConfig(
	schema,
	{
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
	},
);

async function signedInUserId(ctx: ColumnValueCtx) {
	const identity = await ctx.auth.getUserIdentity();
	if (!identity) throw new ConvexError("Not signed in");
	return identity.subject;
}
```

Use the returned helpers in mutations:

```ts
import { insert, patch } from "./verify";

export const createPost = mutation({
	args: { title: v.string(), content: v.string() },
	handler: async (ctx, args) => {
		// status and views have a value, so they're optional.
		// authorId and updatedAt are written by the config: you can't pass them.
		return await insert(ctx, "posts", {
			title: args.title,
			content: args.content,
		});
	},
});

export const updatePost = mutation({
	args: { id: v.id("posts"), title: v.string() },
	handler: async (ctx, args) => {
		// updatedAt is written again automatically.
		await patch(ctx, "posts", args.id, {
			title: args.title,
			// authorId: "someone_else", // TypeScript error, and a runtime error from untyped code
		});
	},
});
```

And use the returned verifier surface directly when you need schema-aware built-in checks outside the insert/patch helpers:

```ts
await verify.uniqueRow(ctx, "posts", {
	title: "Hello",
	slug: "hello",
	authorId: "author-1",
});

config.uniqueRow.posts; // typed configured options
```

---

## Verified `ctx.db`

`wrapDb(ctx)` returns the ctx with a `db` whose `insert`, `patch` and `replace` run the rules, typed like the helpers. Use it in a custom mutation, and every write in your handlers goes through convex-verify without importing anything:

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

// convex-verify inside, Triggers outside: writes made inside triggers are checked too.
const verified = customCtx((ctx: ConvexMutationCtx) => triggers.wrapDB(wrapDb(ctx)));

export const mutation = customMutation(rawMutation, verified);
export const internalMutation = customMutation(rawInternalMutation, verified);

/** Use this in helper functions instead of MutationCtx from ./_generated/server. */
export type MutationCtx = CustomCtx<typeof mutation>;
```

Then define mutations with `mutation` from `./functions`:

```ts
// convex/posts.ts
import { v } from "convex/values";
import { mutation } from "./functions";

export const updatePost = mutation({
	args: { id: v.id("posts"), title: v.string() },
	handler: async (ctx, args) => {
		// The rules run here: updatedAt is written again, authorId can't be passed.
		await ctx.db.patch("posts", args.id, { title: args.title });
	},
});

export const transferPost = mutation({
	args: { id: v.id("posts"), authorId: v.id("users") },
	handler: async (ctx, args) => {
		// Check that the caller may do this first: convex-verify doesn't check who may write.
		// eslint-disable-next-line no-restricted-properties -- an admin moves a post to another author on purpose
		await ctx.dangerouslyPatch("posts", args.id, { authorId: args.authorId });
	},
});
```

- **Writes take the table name.** `ctx.db.patch("posts", id, value)`; the old id-only forms are refused. `ctx.db.delete` checks that the id belongs to the named table.
- **The escape hatches are on `ctx`:** `ctx.dangerouslyInsert()`, `ctx.dangerouslyPatch()` and `ctx.dangerouslyReplace()`. They aren't on `ctx.db`, because db wrappers such as Triggers rebuild `ctx.db` with only Convex's methods. They write through `ctx.db`, so Triggers see them. Call them as methods of `ctx`, not destructured.
- **Order with Triggers:** convex-verify inside, Triggers outside (`triggers.wrapDB(wrapDb(ctx))`), as above. Writes made in trigger handlers are checked too, and trigger handlers get the verified types.
- **Helper functions** take `MutationCtx` from `./functions`. A helper typed with Convex's own `MutationCtx` still accepts the verified ctx, but inside it TypeScript checks writes as Convex's; the rules still run.
- **Extensions** get a ctx whose `db` is the verified one, so a write an extension makes is checked too. It doesn't go through Triggers.
- **`onFail`** isn't available on `ctx.db`; catch the `ConvexError` instead.
- **Without convex-helpers,** wrap the ctx yourself: `const verifiedCtx = wrapDb(ctx)` at the top of a handler.
- **A raw `mutation` from `./_generated/server` skips the rules,** like a direct `ctx.db` call. These ESLint rules keep mutations on the verified ctx, and make each escape hatch carry a reason:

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
				message: "Escape hatch: it skips managedByConfigOnly and frozen. Add an eslint-disable comment with the reason.",
			})),
		],
	},
}
```

The `insert`, `patch` and `replace` helpers below run the same rules, for code that can't use a custom mutation.

---

## API Reference

### `verifyConfig(schema, config)`

Main configuration function. It accepts inline schema-aware config and returns typed mutation helpers plus a direct `verify` registry.

```ts
const { wrapDb, insert, patch, replace, dangerouslyInsert, dangerouslyPatch, dangerouslyReplace, verify, config } = verifyConfig(schema, {
  columns?: {
    posts?: { status?: { value: "draft" }; authorId?: { frozen: true } };
  },
  uniqueRow?: {
    posts?: ["by_author_slug"];
  },
  uniqueColumn?: {
    users?: ["by_email", "by_username"];
  },
  extensions?: Extension[],
});
```

#### Returns

| Function/Value      | Description                                                                       |
| ------------------- | --------------------------------------------------------------------------------- |
| `wrapDb`            | Wraps a mutation ctx so `ctx.db` runs the rules (see [Verified `ctx.db`](#verified-ctxdb)) |
| `insert`            | Insert with column rules applied, then extensions and uniqueness checks           |
| `patch`             | Patch with column rules applied, then extensions and uniqueness checks            |
| `replace`           | Replace a whole document, like `ctx.db.replace`; frozen columns keep their value  |
| `dangerouslyInsert` | Insert that may also set `managedByConfigOnly` columns                            |
| `dangerouslyPatch`  | Patch that may also set `frozen` and `managedByConfigOnly` columns                |
| `dangerouslyReplace`| Replace that may also set `frozen` and `managedByConfigOnly` columns              |
| `verify`            | Built-in verifier functions for configured features only                          |
| `config`            | Passive typed snapshot of the built-in config that was passed in                  |

---

## `columns`

Rules for single columns, typed from your schema. Each column gets one way to give it a value, plus two yes/no flags:

```ts
const { insert, patch } = verifyConfig(schema, {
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

- **`insert`** fills every column with a `value` that the caller left out (or passed as `undefined`, like a JavaScript default parameter). `managedByConfigOnly` columns always get their value.
- **`patch`** never fills plain values: values fill documents, not changes. It writes `managedByConfigOnly` columns again, unless they're `frozen`.
- **`replace`** writes a whole document over an existing one, like Convex's `ctx.db.replace`: fields you leave out are removed. It takes the same input as `insert` and fills values the same way. `frozen` columns can't be passed and keep their stored value (their `value` never runs again), and `managedByConfigOnly` columns that aren't frozen are written again, as on a patch. So leaving a column out only removes it when it has no rule.
- **Passing a column a rule blocks** is a TypeScript error, and a `ConvexError` with code `COLUMN_RULE_ERROR` from untyped code. Nothing is stripped silently. The error names the rule and the escape hatch, e.g. `"orgId" is frozen: it can't change after insert. Use dangerouslyPatch() to change it.` On a patch, passing a frozen column as `undefined` counts as a change too, since it would remove the field.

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

- `managedByConfigOnly` columns are blocked in `insert()`, `patch()` and `replace()`, and `frozen` columns in `patch()` and `replace()`. A blocked column is typed `ManagedColumnBlocked` or `FrozenColumnBlocked`, which no value fits. So passing one is a type error, even inside a forwarded object or a spread like `patch(ctx, "posts", id, args)`. The one gap is a literal `undefined`, which TypeScript allows on an optional key: on a patch the runtime still refuses it.
- Columns with a `value` are optional in `insert()` and `replace()`.
- Each `value` is checked against the column's type, and `managedByConfigOnly` without a `value` is a type error (nothing could ever write the column).

### Escape hatches: `dangerouslyInsert()`, `dangerouslyPatch()` and `dangerouslyReplace()`

They let you pass `managedByConfigOnly` and `frozen` columns. Nothing else is lifted: extensions and uniqueness checks still run. Columns you leave out are handled as in `insert()`, `patch()` and `replace()`. `dangerouslyInsert()` fills them from their `value`. `dangerouslyPatch()` and `dangerouslyReplace()` still rewrite `managedByConfigOnly` columns that aren't frozen, such as `updatedAt`, so pass the stored value to keep it. `dangerouslyReplace()` keeps a frozen column you leave out; pass it as `undefined` to remove it.

```ts
// Import a post and keep its original author and timestamp.
await dangerouslyInsert(ctx, "posts", { ...imported, authorId: imported.authorId, updatedAt: imported.updatedAt });

// Move a post to another org on purpose.
await dangerouslyPatch(ctx, "posts", id, { orgId: newOrgId });

// Restore a post from a backup, exactly as it was.
const { _id, _creationTime, ...saved } = backup;
await dangerouslyReplace(ctx, "posts", id, saved);
```

Use them for rare, deliberate exceptions: seeding, imports, migrations, restoring backups, admin fixes. A product feature that routinely changes a frozen column is a sign the column shouldn't be frozen.

The patch and replace methods check that the id belongs to the table you pass, and they write with Convex's table-checked `ctx.db.patch(tableName, id, value)` and `ctx.db.replace(tableName, id, value)`.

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

On `insert()`, every other row with the same values is a conflict. On `patch()`, the row you're patching doesn't conflict with itself; every other row with the same values does. There's nothing to configure: a row is the same document only when its `_id` is the patched id. This applies to `uniqueColumn` too.

### Missing and `null` values

A row is only checked when every field of the index has a value. Rows with a missing (`undefined`) or `null` field never conflict, like SQL's `NULLS DISTINCT`. To treat missing and `null` as ordinary values, set `queryExistingWithNullish`:

```ts
const { insert } = verifyConfig(schema, {
	uniqueRow: {
		// At most one team per org without a name
		teams: [{ index: "by_org_name", queryExistingWithNullish: true }],
	},
});
```

A `patch()` that doesn't touch any field of the index skips the check, since it can't change whether the row is unique.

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

## Upgrading from 1.x

The [upgrade guide](https://github.com/natedunn/convex-verify/tree/main/packages/convex-verify/skills/convex-verify/references/upgrade-from-1x.md) walks through it step by step, including the 1.0 wrapper API (`uniqueRowConfig(...)`, `plugins`, `createValidatePlugin`). It's written for agents but reads fine for people.

`columns` replaces `defaultValues` and `protectedColumns`:

| 1.x                                                           | 2.x                                                                                |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `defaultValues: { posts: { status: "draft" } }`               | `columns: { posts: { status: { value: "draft" } } }`                               |
| `defaultValues: () => ({ posts: { createdAt: Date.now() } })` | `columns: { posts: { createdAt: { value: () => Date.now() } } }`                   |
| `protectedColumns: { posts: ["authorId"] }`                   | `columns: { posts: { authorId: { frozen: true } } }`                               |
| `verify.defaultValues("posts", data)`                         | `verify.columns("posts", data)` (static values) or `verify.columns({ ctx, ... })` |
| `verify.protectedColumns(...)`                                | Removed: `patch()` refuses frozen columns itself                                   |

Behaviour changes to check:

- **`patch()` throws instead of stripping.** In 1.x a protected column passed to `patch()` was silently removed, and `onFail` got `editableColumn`. In 2.x it's a `COLUMN_RULE_ERROR`, and `onFail`'s `editableColumn` and `requiredColumn` are gone. Code that relied on the stripping should stop sending the column, or use `dangerouslyPatch()`. TypeScript flags these calls, forwarded objects included.
- **A default now applies when the caller passes `undefined` explicitly**, like a JavaScript default parameter.
- **A function default ran for the whole config;** a `value` function runs per column, and only when it's needed.
- **New:** `managedByConfigOnly` (columns only the config writes, such as `updatedAt` or the signed-in author), `dangerouslyInsert()`, and `replace()` / `dangerouslyReplace()`. In 1.x a `ctx.db.replace` skipped every rule. Extensions now also get `operation: "replace"`, with the whole document as `data`.

Uniqueness fixes that can refuse writes that 1.x allowed:

- **`uniqueColumn` reads the checked field from the index definition**, not the index name minus `by_`. An index like `by_userEmail` on `email` enforced nothing in 1.x.
- **`uniqueColumn` only takes one-field indexes, and `uniqueRow` only takes indexes with two or more fields.** A compound index in `uniqueColumn` used to enforce its first field, or nothing if its name didn't match that field.
- **Convex's `by_id` and `by_creation_time` indexes are rejected** in both.
- **`queryExistingWithNullish` (a `uniqueRow` option) works now.** In 1.x it did nothing.
- **`identifiers` is removed.** In 1.x a row that matched any listed field counted as the same document, so a duplicate could get in (two users with one email, because they shared a `clerkId`). Now only the row being patched counts. Delete the option, and write `uniqueColumn` entries as plain index names.
- **Rows that are already duplicates raise a uniqueness error** when a write touches the indexed fields.
- **`patch()` with an id from another table throws `ID_TABLE_MISMATCH_ERROR`.** In 1.x it patched that other document. Direct `verify.uniqueRow` / `verify.uniqueColumn` calls check the id too.

Before upgrading, check for existing duplicates on every unique field. The upgrade guide has a query that finds them.

The 1.0 wrapper helpers (`defaultValuesConfig`, `protectedColumnsConfig`, `uniqueRowConfig`, `uniqueColumnConfig`) are gone. Pass plain objects instead.

---

## Custom Extensions

Custom extensions let you add your own validation and transformation logic that runs during `insert()`, `patch()` and `replace()` operations.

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
- Extensions may write `managedByConfigOnly` columns (they're part of the config), but not change `frozen` ones during a `patch()` or `replace()`: that's a `COLUMN_RULE_ERROR`. Use `dangerouslyPatch()` or `dangerouslyReplace()` for that
- Extension errors should use `ConvexError` for proper error handling on the client

### Execution Order

Custom extensions always run before built-in uniqueness checks.

- `insert()`: column rules → custom `extensions` → `uniqueRow` → `uniqueColumn`
- `patch()`: column rules → custom `extensions` → frozen check → `uniqueRow` → `uniqueColumn`
- `replace()`: column rules (frozen columns carried over) → custom `extensions` → frozen check → `uniqueRow` → `uniqueColumn`
- `dangerouslyInsert()` / `dangerouslyPatch()` / `dangerouslyReplace()`: the same, with `managedByConfigOnly` and `frozen` lifted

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
	ctx: GenericMutationCtx; // Convex mutation context (has ctx.db, etc.)
	tableName: string; // Table being operated on
	operation: "insert" | "patch" | "replace";
	patchId?: GenericId; // Document ID (patch and replace)
	schema: SchemaDefinition; // Schema reference
	onFail?: OnFailCallback; // The caller's onFail, if it passed one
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
const { insert, patch } = verifyConfig(schema, {
	extensions: [requiredFields, ownership],
});
```

---

## Error Handling

### `onFail` Callback

Operations accept an optional `onFail` callback for handling validation failures:

```ts
await insert(ctx, "posts", data, {
	onFail: (args) => {
		if (args.uniqueRow) {
			console.log("Duplicate row:", args.uniqueRow.existingData);
		}
		if (args.uniqueColumn) {
			console.log("Duplicate column:", args.uniqueColumn.conflictingColumn);
		}
	},
});
```

### Error Types

The built-in rules throw `ConvexError` with these codes:

- `COLUMN_RULE_ERROR` - A column rule refused the write (`data.column` names the column)
- `UNIQUE_ROW_VERIFICATION_ERROR` - Duplicate row detected
- `UNIQUE_COLUMN_VERIFICATION_ERROR` - Duplicate column value detected
- `ID_TABLE_MISMATCH_ERROR` - A patch or replace was given an id from a different table

---

## TypeScript

This library provides full type inference:

- `insert()` types make columns with a `value` optional and block `managedByConfigOnly` columns
- `patch()` and `replace()` types block `frozen` and `managedByConfigOnly` columns, including in forwarded objects
- An id from another table is reported as the wrong id, as in Convex's own `ctx.db.patch`
- All configs are type-checked against your schema
- Index names are validated against your schema's indexes

---

## License

MIT
