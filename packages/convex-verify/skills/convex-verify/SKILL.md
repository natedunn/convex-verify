---
name: convex-verify
description: Sets up and maintains convex-verify, which makes ctx.db check and fill Convex inserts, patches and replaces from one schema-typed config (column values, managedByConfigOnly and frozen columns, unique rows and columns, extensions). Use when adding convex-verify to a new or existing Convex app, upgrading from convex-verify 1.x, adding a uniqueness or column rule, or fixing COLUMN_RULE_ERROR, UNIQUE_ROW_VERIFICATION_ERROR, UNIQUE_COLUMN_VERIFICATION_ERROR or ID_TABLE_MISMATCH_ERROR.
---

# convex-verify

convex-verify checks Convex writes against rules you declare once, typed from your schema. `verifyConfig(schema, config)` returns `wrapDb`, which makes `ctx.db` itself run the rules. You wrap it once, in a custom mutation, and handlers keep writing `ctx.db.insert`, `ctx.db.patch` and `ctx.db.replace`. TypeScript enforces the rules as well.

**The rules only apply to a `ctx` that `wrapDb` wrapped.** A `ctx.db` write in a raw `mutation` from `./_generated/server` skips all of them.

This skill describes convex-verify **2.x**. To check which version is installed, read the `version` field of `node_modules/convex-verify/package.json`. If it says 1.x, follow [the upgrade guide](references/upgrade-from-1x.md) before anything else.

## Pick your path

| Situation | Read |
| --- | --- |
| A new app, or a Convex app with no data you need to keep | [references/new-project.md](references/new-project.md) |
| An existing Convex app with data and direct `ctx.db` writes | [references/existing-project.md](references/existing-project.md) |
| The app uses convex-verify 1.x: `defaultValues`, `protectedColumns`, `defaultValuesConfig(...)`, `plugins: []`, `createValidatePlugin` | [references/upgrade-from-1x.md](references/upgrade-from-1x.md) |

The full API reference is the package README (`node_modules/convex-verify/README.md`).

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

Order: column rules → `extensions` → (patch, replace: frozen check) → `uniqueRow` → `uniqueColumn` → the write.

## Escape hatches

`ctx.dangerouslyInsert`, `ctx.dangerouslyPatch` and `ctx.dangerouslyReplace` are methods on `ctx`, not `ctx.db`. Call them as `ctx.method(...)`, never destructured. They write through `ctx.db`, so Triggers still run.

| Call | What it skips | Use it for |
| --- | --- | --- |
| `ctx.dangerouslyPatch("posts", id, value)` | Only `managedByConfigOnly` and `frozen`. Values, extensions and uniqueness checks still run. | Seeds, imports, restoring a backup, admin fixes |
| `ctx.dangerouslyPatch("posts", id, value, { skipAllRules: true })` | All of convex-verify: Convex's own write, with Convex's own input types | Crons, migrations and backfills: no signed-in user for the rules to read, and no `updatedAt` bump wanted |

Without the flag, a managed column you leave out is still written from its `value`, on `dangerouslyPatch` and `dangerouslyReplace` too (unless it's frozen): pass the stored value to keep it. `dangerouslyReplace` keeps a frozen column you leave out; pass `undefined` to remove it. With `{ skipAllRules: true }` nothing is filled in, so `dangerouslyInsert` needs every required column.

## With Triggers

If the project uses convex-helpers Triggers, put convex-verify inside and Triggers outside. Then writes made in trigger handlers are checked too, and trigger handlers get the verified types:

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

Keep the order: `triggers.wrapDB(wrapDb(ctx))`. If you swap it, writes made inside triggers skip the rules. The README's "ESLint" section has rules that block raw `mutation` imports and make each escape hatch carry a reason. Add them.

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

Keep the margin (`100`) above what one row reads. Each batch commits on its own: tell the user the job is no longer all or nothing. `npx convex import` and dashboard edits skip convex-verify entirely (no values, no rules, no uniqueness), so import through a mutation like this when the rules matter.

## Hard rules

1. **Route every write to a configured table through a wrapped `ctx`:** `ctx.db` in a mutation from `./functions`. A raw `mutation` from `./_generated/server`, or any unwrapped `ctx.db`, skips the rules. Never import `mutation`, `internalMutation` or `MutationCtx` from `./_generated/server` outside `convex/functions.ts`.
2. **Never work around a convex-verify type error with a cast.** If TypeScript says a value `is not assignable to type 'ManagedColumnBlocked'` or `'FrozenColumnBlocked'`, a column rule blocked that column. This also applies when it's inside a forwarded object or a spread. The runtime refuses it anyway, with `COLUMN_RULE_ERROR`. Remove the column from the call. If the write really must set it (seeding, an import, a migration, restoring a backup, an admin fix), use `ctx.dangerouslyInsert`, `ctx.dangerouslyPatch` or `ctx.dangerouslyReplace`, with a comment that says why. Add `{ skipAllRules: true }` only when the write must skip convex-verify entirely, such as a migration. If product code routinely needs to change a frozen column, the column shouldn't be frozen: ask the user.
3. **Don't send a blocked column as `undefined` either.** TypeScript allows a literal `undefined` on an optional key, but `ctx.db.patch` refuses a frozen column even as `undefined`, because that would remove the field. Leave the key out.
4. **`value` never backfills.** It fills new inserts only. Existing documents keep what they have, and the schema validator still applies to them.
5. **Uniqueness needs an index in the schema first.** `uniqueColumn` takes one-field indexes; `uniqueRow` takes indexes with two or more fields. The checked fields are read from the index definition, not its name. Unknown index names are type errors. A `uniqueColumn` entry is just the index name. On a patch or replace, only the written row is the same document; every other row with the same values conflicts, and there is no option to change that (1.x's `identifiers` is gone). A rule only checks new writes: before adding one to a table that has data, list the duplicates already there with `verify.findViolations(ctx, table, index, paginationOpts)` (see [existing-project.md](references/existing-project.md#uniquecolumn--uniquerow)) and ask the user how to resolve them. Only audit an index that's meant to be unique: on one like `by_status`, almost every row is reported. Never expose the audit in a public `query` without the app's own admin check.
6. **Missing and `null` values never conflict** (like SQL `NULLS DISTINCT`). A `uniqueRow` entry can set `queryExistingWithNullish: true` to compare them as ordinary values; `uniqueColumn` has no such option.
7. **Don't add locking around uniqueness.** The check and the write run in the same Convex mutation, which is a serializable transaction, so two concurrent writes can't both pass.
8. **Normalize in an extension, not in each mutation.** Extensions run before the uniqueness checks, so lowercasing an email there makes `A@x.com` and `a@x.com` conflict.
9. **convex-verify does not check who may write.** Authorization stays in your mutation, or in an extension.
10. **Value functions only read.** They get `{ auth, db }`, and `db` can only read (`get`, `query`, `normalizeId`, `system`). Throw a `ConvexError` in one to refuse the write, for example when nobody is signed in.

## Errors

Every built-in failure is a `ConvexError` whose `data` has a `code` and a `message`:

| `code` | Meaning |
| --- | --- |
| `COLUMN_RULE_ERROR` | The write passed a column that a rule blocks, or an extension changed a frozen column. `data.column` names it. |
| `UNIQUE_ROW_VERIFICATION_ERROR` | Another row has the same values for every field of a `uniqueRow` index. `data` also has `tableName`, `index`, `columns` and `existingId`, the row that's already there. |
| `UNIQUE_COLUMN_VERIFICATION_ERROR` | Another row has the same value for a `uniqueColumn` index. `data` also has `tableName`, `index`, `column` and `existingId`. |
| `ID_TABLE_MISMATCH_ERROR` | A patch, replace or delete got an id from a different table than the one named |

On the client, check `error instanceof ConvexError && error.data.code === "..."`. In a mutation, catch the error to react to a conflict (for example, return `existingId`). There is no `onFail` option.

## Before you say it's done

- The project's typecheck passes, and you added no `as any` or other casts to get past convex-verify's types.
- No unchecked writes remain on configured tables: `rg -n "(mutation|internalMutation|MutationCtx).*_generated/server" convex/` finds only `functions.ts`, and every `ctx.dangerously*` call has a comment that says why.
- For each uniqueness rule added to a table with data, `verify.findViolations` found no duplicates, or the user decided what to do with them.
- There's a test for each rule you added: a duplicate is refused, a frozen column can't be patched, a value is filled. `convex-test` runs the real mutations, as shown in [the new project guide](references/new-project.md#test-it).
