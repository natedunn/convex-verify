---
name: convex-verify
description: Sets up and maintains convex-verify, which makes ctx.db check and fill Convex writes from one schema-typed config (column values, managedByConfigOnly and frozen columns, unique rows and columns, links with synced copies and cascading deletes, extensions). Use when adding convex-verify to a new or existing Convex app, upgrading from convex-verify 1.x, adding a uniqueness or column rule, denormalizing a column (keeping a copy of another table's data in sync), cascading or blocking deletes, or fixing COLUMN_RULE_ERROR, LINK_COPY_COLUMN, LINK_TARGET_MISSING, LINK_DELETE_BLOCKED, LINK_LIMIT_EXCEEDED, UNIQUE_ROW_VERIFICATION_ERROR, UNIQUE_COLUMN_VERIFICATION_ERROR or ID_TABLE_MISMATCH_ERROR.
---

# convex-verify

convex-verify checks Convex writes against rules you declare once, typed from your schema. `verifyConfig(schema, config)` returns `wrapDb`, which makes `ctx.db` itself run the rules. You wrap it once, in a custom mutation, and handlers keep writing `ctx.db.insert`, `ctx.db.patch`, `ctx.db.replace` and `ctx.db.delete`. TypeScript enforces the rules as well.

**The rules only apply to a `ctx` that `wrapDb` wrapped.** A `ctx.db` write in a raw `mutation` from `./_generated/server` skips all of them.

This skill describes convex-verify **2.x**. To check which version is installed, read the `version` field of `node_modules/convex-verify/package.json`. If it says 1.x, follow [the upgrade guide](references/upgrade-from-1x.md) before anything else.

## Pick your path

| Situation | Read |
| --- | --- |
| A new app, or a Convex app with no data you need to keep | [references/new-project.md](references/new-project.md) |
| An existing Convex app with data and direct `ctx.db` writes | [references/existing-project.md](references/existing-project.md) |
| The app uses convex-verify 1.x: `defaultValues`, `protectedColumns`, `defaultValuesConfig(...)`, `plugins: []`, `createValidatePlugin` | [references/upgrade-from-1x.md](references/upgrade-from-1x.md) |

The full API reference is the package README (`node_modules/convex-verify/README.md`).

convex-verify sits on top of Convex, so load Convex's own [agent skills](https://docs.convex.dev/ai/agent-skills) first if the project has them (`npx skills add convex/agent-skills` installs them). They cover schemas, indexes and migrations, which every rule here depends on.

## The config at a glance

```ts
// convex/verify.ts
import { createExtension, verifyConfig, type ColumnValueCtx } from "convex-verify";
import schema from "./schema";

export const { wrapDb, verify, config } = verifyConfig(schema, {
	columns: {
		posts: {
			status: { value: "draft" }, // filled on insert when left out
			// signedInUserId: a value function, written out in references/new-project.md
			authorId: { value: signedInUserId, managedByConfigOnly: true, frozen: true }, // only the config writes it, once
			updatedAt: { value: () => Date.now(), managedByConfigOnly: true }, // written on every insert and patch
			orgId: { frozen: true }, // the caller sets it on insert; it can't change after
		},
	},
	uniqueColumn: { users: ["by_email"] }, // one-field indexes
	uniqueRow: { posts: ["by_author_slug"] }, // indexes with 2+ fields: the combination is unique
	links: [
		// posts.authorProfileId points at a profile: see "Links" below
		{ from: "profiles", to: "posts", linkColumn: "authorProfileId", copy: { username: "authorUsername" }, onDelete: "cascade" },
	],
	extensions: [], // your own checks and transforms, from createExtension(schema, fn)
});
```

Then wrap `ctx.db` once:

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

Mutations import `mutation` / `internalMutation` from `./functions`, and helper functions take `MutationCtx` from there. Writes are `ctx.db.insert("posts", value)`, `ctx.db.patch("posts", id, value)` and `ctx.db.replace("posts", id, value)`: always with the table name (the id-only forms are refused). `convex-helpers` must be installed. Without it, call `const verified = wrapDb(ctx)` at the top of each mutation handler and write through `verified.db`.

## What each write does

| | `ctx.db.insert` | `ctx.db.patch` | `ctx.db.replace` |
| --- | --- | --- | --- |
| `value` | Filled when the caller leaves the column out or passes `undefined` | Never filled: values fill new documents, not changes | Filled, as on insert |
| `managedByConfigOnly` | Always written from `value`; the caller can't pass it | Written again from `value` unless it's also `frozen`; the caller can't pass it | As on patch |
| `frozen` | Allowed | Refused, even as `undefined` (that would remove the field) | Refused; keeps its stored value |
| uniqueness | Every matching row conflicts | Only checked when the patch touches a field of the index | Checked on the whole new document; the replaced row doesn't conflict with itself |

`ctx.db.replace` removes the fields you leave out, as in plain Convex, but only plain columns: a column with a rule is filled, rewritten or kept.

`ctx.db.delete` applies the `onDelete` of each link that points at the row. Column rules, extensions and uniqueness don't run.

Order: column rules → `extensions` → (patch, replace: frozen check) → link copies filled → `uniqueRow` → `uniqueColumn` → the write → rows that copy from this one.

Writes on one `ctx` run one at a time, in the order you call them, even in a `Promise.all`.

## Escape hatches

`ctx.dangerouslyInsert`, `ctx.dangerouslyPatch` and `ctx.dangerouslyReplace` are methods on `ctx`, not `ctx.db`. Call them as `ctx.method(...)`, never destructured. They write through `ctx.db`, so Triggers still run.

| Call | What it skips | Use it for |
| --- | --- | --- |
| `ctx.dangerouslyPatch("posts", id, value)` | Only `managedByConfigOnly` and `frozen`. Values, extensions, links and uniqueness checks still run. | Seeds, imports, restoring a backup, admin fixes |
| `ctx.dangerouslyPatch("posts", id, value, { skipAllRules: true })` | All of convex-verify: Convex's own write, with Convex's own input types | Crons, migrations and backfills: no signed-in user for the rules to read, and no `updatedAt` bump wanted |

Without the flag, a managed column you leave out is still written from its `value`, on `dangerouslyPatch` and `dangerouslyReplace` too (unless it's frozen): pass the stored value to keep it. `dangerouslyReplace` keeps a frozen column you leave out; pass `undefined` to remove it. With `{ skipAllRules: true }` nothing is filled in, so `dangerouslyInsert` needs every required column.

## Links

A link says that rows in `to` point at a row in `from` through `linkColumn`. It keeps copied columns in sync, and says what a delete of the `from` row does.

```ts
links: [
	{
		from: "profiles",
		to: "posts",
		linkColumn: "authorProfileId", // v.optional(v.id("profiles")), with an index that starts with it
		copy: { username: "authorUsername" }, // { fromColumn: toColumn }
		onDelete: { set: { authorUsername: "[deleted user]" } }, // or "cascade", or "block"
	},
	{ from: "posts", to: "comments", linkColumn: "postId", onDelete: "cascade" },
],
```

- **Never write a copy column.** `CopyColumnBlocked` or `LINK_COPY_COLUMN` means: leave it out of the call. To change it, change the source row. `ctx.dangerously*` can't set it either.
- **A copy always matches its source,** and is empty when the link is empty. For a value that should stay as it was (a price at checkout, the author's name at publishing), use a normal column and set it yourself.
- **Copy only columns that change rarely.** Every change rewrites every dependent row, in the same mutation. Never copy a "last seen" time or a counter.
- **`onDelete` is a product decision: ask the user when it isn't obvious.** `"cascade"` deletes the `to` rows, and then follows their links. `"block"` refuses the delete while any exist. `{ set: { ... } }` keeps them and empties the link column (which must be optional). It must list every copy with its value after the delete: `undefined` empties it.
- **To keep data after a delete,** don't reach for `set`. To keep the author's name on posts after they leave, deactivate the profile (a patch) instead of deleting it. If it has to be deleted, save the name to a normal column first, in the same mutation. For a value as it was when the row was written, use a normal column from the start.
- **Many-to-many needs a join table** with one link per side. An array of ids can't be a link column.
- **Don't write your own cascade or rename loop** for a pair of tables that has a link, in a mutation or a trigger.
- **`LINK_LIMIT_EXCEEDED` means nothing was written:** the row has more dependents than one mutation fits. Delete the dependents in scheduled batches first, or stop copying that column.
- **Adding a link to a table with data?** Read [existing-project.md](references/existing-project.md#links) first: links don't fix rows that are already there.

## With Triggers

If the project uses convex-helpers Triggers, pass them to `wrapDb`. They then fire for every write, including the ones links make. Writes made in trigger handlers are checked too, and trigger handlers get the verified types:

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

Don't call `triggers.wrapDB` yourself. Around `wrapDb(ctx)`, it misses the rows links write and delete. Inside it, writes made in triggers skip the rules. The README's "ESLint" section has rules that block raw `mutation` imports and make each escape hatch carry a reason. Add them.

## Bulk writes

There's no `insertMany`: loop over `ctx.db.insert` in one mutation. The mutation is one transaction, so it's all or nothing, and each row's uniqueness check sees the rows inserted before it. Don't build an in-memory duplicate check or a batch helper around it.

Each verified insert reads the database once for each `uniqueColumn` and `uniqueRow` index on its table, plus what value functions, extensions and Triggers read. Convex allows 4,096 index reads per mutation, so two unique indexes fit about 2,000 rows. Past the limit, Convex throws `Too many index ranges read in a single function execution` and writes nothing. For bigger jobs, insert until the budget runs low and reschedule with the rest:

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

Keep the margin (`100`) above what one row reads. Each batch commits on its own: tell the user the job is no longer all or nothing. `npx convex import` and dashboard edits skip convex-verify entirely (no values, no rules, no links, no uniqueness), so import through a mutation like this when the rules matter.

## Migrations

Change a column the Convex way: widen the validator, migrate the rows, then narrow it. On a big table, narrow with `.staged({ ... })` first (Convex 1.47 or later), so the existing rows are checked in the background. The README's "Migrations" section has the steps.

The [migrations component](https://www.convex.dev/components/migrations) writes through the `internalMutation` it's given:

```ts
// convex/migrations.ts
import { Migrations } from "@convex-dev/migrations";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { internalMutation } from "./functions";

// Writes skip convex-verify, like { skipAllRules: true }.
export const migrations = new Migrations<DataModel>(components.migrations);

// Writes run every rule, as in the app's own mutations.
export const verifiedMigrations = new Migrations<DataModel>(components.migrations, { internalMutation });
```

- **Default to `migrations`, which skips the rules,** for reshaping, backfills and data fixes. Through the rules, managed columns like `updatedAt` would be rewritten on every row, frozen columns couldn't change, and value functions would find nobody signed in.
- **Use `verifiedMigrations` only when the writes must behave like the app's,** such as renaming a column that a link copies, so the copies follow. Lower `batchSize` if it throws `LINK_LIMIT_EXCEEDED`.
- **After a migration that skipped the rules,** check what it touched: `verify.findViolations` for a column in a unique index, and `verify.findBrokenLinks` / `verify.findStale` for a link column or a copied column, then `verify.repairCopies` in a migration.

## Hard rules

1. **Route every write to a configured table through a wrapped `ctx`:** `ctx.db` in a mutation from `./functions`. A raw `mutation` from `./_generated/server`, or any unwrapped `ctx.db`, skips the rules. Never import `mutation`, `internalMutation` or `MutationCtx` from `./_generated/server` outside `convex/functions.ts`.
2. **Never work around a convex-verify type error with a cast.** If TypeScript says a value `is not assignable to type 'ManagedColumnBlocked'` or `'FrozenColumnBlocked'`, a column rule blocked that column. (`'CopyColumnBlocked'` is a link's copy: see [Links](#links). No escape hatch sets it.) This also applies when it's inside a forwarded object or a spread. The runtime refuses it anyway, with `COLUMN_RULE_ERROR`. Remove the column from the call. If the write really must set it (seeding, an import, a migration, restoring a backup, an admin fix), use `ctx.dangerouslyInsert`, `ctx.dangerouslyPatch` or `ctx.dangerouslyReplace`, with a comment that says why. Add `{ skipAllRules: true }` only when the write must skip convex-verify entirely, such as a migration. If product code routinely needs to change a frozen column, the column shouldn't be frozen: ask the user.
3. **Don't send a blocked column as `undefined` either.** TypeScript allows a literal `undefined` on an optional key, but `ctx.db.patch` refuses a frozen column even as `undefined`, because that would remove the field. Leave the key out.
4. **`value` never backfills.** It fills new inserts only. Existing documents keep what they have, and the schema validator still applies to them.
5. **Uniqueness needs an index in the schema first.** `uniqueColumn` takes one-field indexes; `uniqueRow` takes indexes with two or more fields. The checked fields are read from the index definition, not its name. Unknown index names are type errors. A `uniqueColumn` entry is just the index name. On a patch or replace, only the written row is the same document; every other row with the same values conflicts, and there is no option to change that (1.x's `identifiers` is gone). A rule only checks new writes: before adding one to a table that has data, list the duplicates already there with `verify.findViolations(ctx, table, index, paginationOpts)` (see [existing-project.md](references/existing-project.md#uniquecolumn--uniquerow)) and ask the user how to resolve them. Only audit an index that's meant to be unique: on one like `by_status`, almost every row is reported. Never expose the audit in a public `query` without the app's own admin check.
6. **Missing and `null` values never conflict** (like SQL `NULLS DISTINCT`). A `uniqueRow` entry can set `queryExistingWithNullish: true` to compare them as ordinary values; `uniqueColumn` has no such option.
7. **Don't add locking around uniqueness.** The check and the write run in the same Convex mutation, which is a serializable transaction, so two concurrent writes can't both pass.
8. **Normalize in an extension, not in each mutation.** Extensions run before the uniqueness checks, so lowercasing an email there makes `A@x.com` and `a@x.com` conflict.
9. **convex-verify does not check who may write.** Authorization stays in your mutation, or in an extension.
10. **Never set `schemaValidation: false` to get a migration through.** Widen, migrate and narrow instead, as in [Migrations](#migrations). Without schema validation, nothing checks `{ skipAllRules: true }` writes, migrations that skip the rules, `as any` code or dashboard edits. If the project already has it off, tell the user what that leaves unchecked.
11. **Value functions only read.** They get `{ auth, db }`, and `db` can only read (`get`, `query`, `normalizeId`, `system`). Throw a `ConvexError` in one to refuse the write, for example when nobody is signed in.

## Errors

Every built-in failure is a `ConvexError` whose `data` has a `code` and a `message`:

| `code` | Meaning |
| --- | --- |
| `COLUMN_RULE_ERROR` | The write passed a column that a rule blocks, or an extension changed a frozen column. `data.column` names it. |
| `UNIQUE_ROW_VERIFICATION_ERROR` | Another row has the same values for every field of a `uniqueRow` index. `data` also has `tableName`, `index`, `columns` and `existingId`, the row that's already there. |
| `UNIQUE_COLUMN_VERIFICATION_ERROR` | Another row has the same value for a `uniqueColumn` index. `data` also has `tableName`, `index`, `column` and `existingId`. |
| `LINK_COPY_COLUMN` | The write passed a link's copy column, or an extension set one. `data.column` names it. |
| `LINK_TARGET_MISSING` | The link column points at a row that doesn't exist. `data.column` is the link column. |
| `LINK_DELETE_BLOCKED` | Rows still point at the deleted row through a `"block"` link. `data.link` is `{ from, to, linkColumn }`. |
| `LINK_LIMIT_EXCEEDED` | The change reaches more linked rows than this mutation can write, or than the link's `maxDependents`. Nothing was written. |
| `ID_TABLE_MISMATCH_ERROR` | A patch, replace or delete got an id from a different table than the one named |

On the client, check `error instanceof ConvexError && error.data.code === "..."`. In a mutation, catch the error to react to a conflict (for example, return `existingId`). There is no `onFail` option.

## Before you say it's done

- The project's typecheck passes, and you added no `as any` or other casts to get past convex-verify's types.
- No unchecked writes remain on configured tables: `rg -n "(mutation|internalMutation|MutationCtx).*_generated/server" convex/` finds only `functions.ts`, and every `ctx.dangerously*` call has a comment that says why.
- For each uniqueness rule added to a table with data, `verify.findViolations` found no duplicates, or the user decided what to do with them.
- For each link added to a table with data, `verify.findStale` and `verify.findBrokenLinks` found nothing, or the user decided what to do with what they found.
- There's a test for each rule you added: a duplicate is refused, a frozen column can't be patched, a value is filled, a rename reaches the copies, a delete does what its `onDelete` says. `convex-test` runs the real mutations, as shown in [the new project guide](references/new-project.md#test-it).
