---
name: convex-verify
description: Sets up and maintains convex-verify, which checks and fills Convex inserts and patches from one schema-typed config (column values, managedByConfigOnly and frozen columns, unique rows and columns, extensions). Use when adding convex-verify to a new or existing Convex app, upgrading from convex-verify 1.x, adding a uniqueness or column rule, or fixing COLUMN_RULE_ERROR, UNIQUE_ROW_VERIFICATION_ERROR, UNIQUE_COLUMN_VERIFICATION_ERROR or ID_TABLE_MISMATCH_ERROR.
---

# convex-verify

convex-verify checks Convex writes against rules you declare once, typed from your schema. `verifyConfig(schema, config)` returns `wrapDb`, which makes `ctx.db` itself run the rules inside a custom mutation, and `insert`, `patch` and `replace` helpers that do the same for a plain ctx. Every write that goes through either applies the rules, and TypeScript enforces them as well.

**The rules only apply to writes that go through convex-verify.** A `ctx.db.insert`, `ctx.db.patch` or `ctx.db.replace` on a ctx that `wrapDb` didn't wrap skips all of them.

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

export const { wrapDb, insert, patch, replace, dangerouslyInsert, dangerouslyPatch, dangerouslyReplace, verify, config } = verifyConfig(schema, {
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

Then call `insert(ctx, "posts", data)`, `patch(ctx, "posts", id, data)` and `replace(ctx, "posts", id, doc)` in mutations, where you would have called `ctx.db.insert`, `ctx.db.patch` and `ctx.db.replace`. `patch` and `replace` always take the table name.

## What each write does

| | `insert` | `patch` | `replace` |
| --- | --- | --- | --- |
| `value` | Filled when the caller leaves the column out or passes `undefined` | Never filled: values fill new documents, not changes | Filled, as on insert |
| `managedByConfigOnly` | Always written from `value`; the caller can't pass it | Written again from `value` unless it's also `frozen`; the caller can't pass it | As on patch |
| `frozen` | Allowed | Refused, even as `undefined` (that would remove the field) | Refused; keeps its stored value |
| uniqueness | Every matching row conflicts | Only checked when the patch touches a field of the index | Checked on the whole new document; the replaced row doesn't conflict with itself |

`replace` removes the fields you leave out, like `ctx.db.replace`, but only plain columns: a column with a rule is filled, rewritten or kept.

Order: column rules → `extensions` → (patch, replace: frozen check) → `uniqueRow` → `uniqueColumn` → the write.

`dangerouslyInsert`, `dangerouslyPatch` and `dangerouslyReplace` let you pass `managedByConfigOnly` and `frozen` columns. Extensions and uniqueness checks still run. A managed column you leave out is still written from its `value`, on `dangerouslyPatch` and `dangerouslyReplace` too (unless it's frozen): pass the stored value to keep it. `dangerouslyReplace` keeps a frozen column you leave out; pass `undefined` to remove it.

## Verified `ctx.db` (custom mutations)

If the project defines its mutations with convex-helpers `customMutation` (or can), wrap the db once and every handler's `ctx.db` runs the rules:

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

- Mutations import `mutation` / `internalMutation` from `./functions`, and helpers take `MutationCtx` from there. Writes are `ctx.db.insert("posts", value)`, `ctx.db.patch("posts", id, value)`, `ctx.db.replace("posts", id, value)`: always with the table name.
- The escape hatches are `ctx.dangerouslyInsert/Patch/Replace(...)`, on `ctx`, not `ctx.db`. Call them as methods of `ctx`, never destructured.
- Keep the order: `triggers.wrapDB(wrapDb(ctx))`. Swapped, writes made inside triggers skip the rules.
- The README's "Verified `ctx.db`" section has ESLint rules that block raw `mutation` imports and make each escape hatch carry a reason. Add them.

## Hard rules

1. **Route every write to a configured table through convex-verify:** `ctx.db` in a mutation from `./functions` (wrapped by `wrapDb`), or the `insert`, `patch` and `replace` helpers. A raw `mutation` from `./_generated/server`, or any unwrapped `ctx.db`, skips the rules. If the project has `./functions`, never import `mutation`, `internalMutation` or `MutationCtx` from `./_generated/server`.
2. **Never work around a convex-verify type error with a cast.** If TypeScript says a value `is not assignable to type 'ManagedColumnBlocked'` or `'FrozenColumnBlocked'`, a column rule blocked that column. This also applies when it's inside a forwarded object or a spread. The runtime refuses it anyway, with `COLUMN_RULE_ERROR`. Remove the column from the call. If the write really must set it (seeding, an import, a migration, restoring a backup, an admin fix), use `dangerouslyInsert`, `dangerouslyPatch` or `dangerouslyReplace` (`ctx.dangerously*` on a verified ctx), with a comment that says why. If product code routinely needs to change a frozen column, the column shouldn't be frozen: ask the user.
3. **Don't send a blocked column as `undefined` either.** TypeScript allows a literal `undefined` on an optional key, but `patch` refuses a frozen column even as `undefined`, because that would remove the field. Leave the key out.
4. **`value` never backfills.** It fills new inserts only. Existing documents keep what they have, and the schema validator still applies to them.
5. **Uniqueness needs an index in the schema first.** `uniqueColumn` takes one-field indexes; `uniqueRow` takes indexes with two or more fields. The checked fields are read from the index definition, not its name. Unknown index names are type errors. A `uniqueColumn` entry is just the index name. On `patch`, only the patched row is the same document; every other row with the same values conflicts, and there is no option to change that (1.x's `identifiers` is gone).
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
| `UNIQUE_ROW_VERIFICATION_ERROR` | Another row has the same values for every field of a `uniqueRow` index |
| `UNIQUE_COLUMN_VERIFICATION_ERROR` | Another row has the same value for a `uniqueColumn` index |
| `ID_TABLE_MISMATCH_ERROR` | `patch` or `replace` got an id from a different table than the one named |

On the client, check `error instanceof ConvexError && error.data.code === "..."`.

## Before you say it's done

- The project's typecheck passes, and you added no `as any` or other casts to get past convex-verify's types.
- No unchecked writes remain on configured tables. With `./functions`: `rg -n "(mutation|internalMutation|MutationCtx).*_generated/server" convex/` finds only `functions.ts`. Without it: `rg -n "db\.(insert|patch|replace)\(" convex/` and check each hit that's left.
- There's a test for each rule you added: a duplicate is refused, a frozen column can't be patched, a value is filled. `convex-test` runs the real helpers, as shown in [the new project guide](references/new-project.md#test-it).
