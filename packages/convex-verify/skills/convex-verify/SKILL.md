---
name: convex-verify
description: Sets up and maintains convex-verify, a data integrity checker that makes ctx.db refuse Convex writes that break rules declared once in a schema-typed config (protectFromCaller and lockAfterInsert columns, unique rows and columns, links that refuse ids to missing rows and deletes that would leave rows pointing at nothing, extensions), with dry runs and audits. Use when adding convex-verify to a new or existing Convex app, upgrading from convex-verify 1.x or 2.x, adding a uniqueness or column rule, declaring a relationship between tables, blocking deletes, checking a write without making it, auditing for duplicates or broken links, or fixing COLUMN_RULE_ERROR, LINK_TARGET_MISSING, LINK_DELETE_BLOCKED, UNIQUE_ROW_VERIFICATION_ERROR, UNIQUE_COLUMN_VERIFICATION_ERROR, ID_TABLE_MISMATCH_ERROR or DOCUMENT_NOT_FOUND_ERROR.
---

# convex-verify

convex-verify checks Convex writes against rules you declare once, typed from your schema. `verifyConfig(schema, config)` returns `wrapDb`, which makes `ctx.db` itself run the rules. You wrap it once, in a custom mutation, and handlers keep writing `ctx.db.insert`, `ctx.db.patch`, `ctx.db.replace` and `ctx.db.delete`. TypeScript enforces the rules as well.

**It checks; it doesn't write for you.** A rule refuses a write or reports a problem. It never fills a value or writes another row. The data a write stores is what the caller passed, plus what the app's **extensions** return: extensions are the only place convex-verify writes data, and the app writes them.

**The rules only apply to a `ctx` that `wrapDb` wrapped.** A `ctx.db` write in a raw `mutation` from `./_generated/server` skips all of them.

This skill describes convex-verify **3.x**. To check which version is installed, read the `version` field of `node_modules/convex-verify/package.json`. If it says 1.x or 2.x, follow the upgrade guide below before anything else.

## Pick your path

| Situation | Read |
| --- | --- |
| A new app, or a Convex app with no data you need to keep | [references/new-project.md](references/new-project.md) |
| An existing Convex app with data and direct `ctx.db` writes | [references/existing-project.md](references/existing-project.md) |
| The app uses convex-verify 2.x: `columns: { ... }`, `managedByConfigOnly`, `frozen`, `onDelete` | [references/upgrade-from-2x.md](references/upgrade-from-2x.md) |
| The app uses convex-verify 1.x: `defaultValues`, `protectedColumns`, `defaultValuesConfig(...)`, `plugins: []`, `createValidatePlugin` | [references/upgrade-from-1x.md](references/upgrade-from-1x.md) |

The full API reference is the package README (`node_modules/convex-verify/README.md`).

convex-verify sits on top of Convex, so load Convex's own [agent skills](https://docs.convex.dev/ai/agent-skills) first if the project has them (`npx skills add convex/agent-skills` installs them). They cover schemas, indexes and migrations, which every rule here depends on.

## The config at a glance

```ts
// convex/verify.ts
import { createExtension, verifyConfig } from "convex-verify";
import { ConvexError } from "convex/values";
import schema from "./schema";

// The one place that writes data: the signed-in author on insert, updatedAt on every write.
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
	protectFromCaller: { posts: ["authorId", "updatedAt"] }, // callers can't pass them: the extension writes them
	lockAfterInsert: { posts: ["authorId", "orgId"] }, // set on insert, then nobody changes them
	uniqueColumn: { users: ["by_email"] }, // one-field indexes
	uniqueRow: { posts: ["by_author_slug"] }, // indexes with 2+ fields: the combination is unique
	links: [
		// posts.authorProfileId points at a profile: see "Links" below
		{ from: "profiles", to: "posts", linkColumn: "authorProfileId" },
	],
	extensions: [stampPosts], // run in order, before links and uniqueness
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
| `protectFromCaller` | Refused from the caller; optional in the type, since an extension writes it | Refused from the caller | Refused from the caller; removed unless an extension writes it |
| `lockAfterInsert` | Set by the caller or an extension | Refused, from the caller or an extension, even as `undefined` (that would remove it) | Keeps its stored value; refused from the caller, even unchanged |
| uniqueness | Every matching row conflicts | Only checked when the patch touches a field of the index | Checked on the whole new document; the replaced row doesn't conflict with itself |

`ctx.db.replace` removes the fields you leave out, as in plain Convex, except locked columns, which it carries over.

`ctx.db.delete` is refused while rows still point at the row through a link. Column rules, extensions and uniqueness don't run.

Order: `protectFromCaller` → `lockAfterInsert` on the caller's data → `extensions` → required protected columns present (insert, replace) → `lockAfterInsert` on what they returned → link targets → `uniqueRow` → `uniqueColumn` → the write. The first failure throws, and nothing is written.

Writes on one `ctx` run one at a time, in the order you call them, even in a `Promise.all`, so two inserts of one unique value can't both pass.

## Extensions

An extension gets the row about to be written and returns the row to write. Use one to normalize (lowercase an email: it runs before uniqueness), to stamp server columns (`updatedAt`, the signed-in author, a default status), or to refuse a write by throwing a `ConvexError`.

- **Its `ctx.db` can only read.** It changes the row being written, and nothing else. To write other rows, use a convex-helpers Trigger, which runs after the write, or code in the mutation.
- **Take a single `input` parameter** so TypeScript narrows `input.data` by `input.tableName` and `input.operation`. On insert, `data` is typed as the whole document, but protected columns aren't in it until an extension writes them: don't read one from `input.data`.
- **To see the rest of the row on a patch, call `await input.getStoredDocument()`**: the row before this write, typed by table, read once and shared by every extension. A patch's `data` holds only the changed fields. The row is frozen: build on it with a spread (`{ ...stored, title }`), never by assigning to it, which throws a `TypeError`. Nested arrays and objects stay frozen after a spread, so copy one to change it (`labels: [...stored.labels, "x"]`), never `.push` into it. Don't write your own `ctx.db.get(tableName, patchId)` for it. It's `undefined` on insert.
- **Set a locked column only on `"insert"`.** On a patch or replace, setting or changing it is refused.
- **Write every required protected column on insert, and on replace unless it's also locked** (a replace carries locked columns over, and removes anything else left out). One still missing after the extensions ran is refused with `COLUMN_RULE_ERROR` and `rule: "protectFromCaller"`, whose message says an extension must write it: fix the extension, not the caller. Optional columns aren't checked, and in a union table only columns every member requires are.
- **Put every column it writes in `protectFromCaller`,** unless callers may pass it too (a default the extension fills only when missing).

## Escape hatches

`ctx.dangerouslyInsert`, `ctx.dangerouslyPatch` and `ctx.dangerouslyReplace` are methods on `ctx`, not `ctx.db`. Call them as `ctx.method(...)`, never destructured. They write through `ctx.db`, so Triggers still run. The last argument is required and names what to skip:

| Call | What it skips | Use it for |
| --- | --- | --- |
| `ctx.dangerouslyPatch("posts", id, { orgId }, { skip: ["lockAfterInsert"] })` | Only the rules named: `"protectFromCaller"`, `"lockAfterInsert"`, `"extensions"`, `"links"`, `"uniqueRow"`, `"uniqueColumn"` | Seeds, imports, restoring a backup, admin fixes |
| `ctx.dangerouslyPatch("posts", id, value, { skipAllRules: true })` | All of convex-verify: Convex's own write, with Convex's own input types | Crons, migrations and backfills: no signed-in user for extensions to read, and no `updatedAt` bump wanted |

- A column in both lists needs both skipped to change it.
- Extensions still run unless `"extensions"` is skipped: an import that keeps its own timestamps skips `["protectFromCaller", "extensions"]`.
- `dangerouslyReplace` with `lockAfterInsert` skipped keeps a locked column you leave out; pass `undefined` to remove it.
- There's no `dangerouslyDelete`. With `{ skipAllRules: true }` nothing is filled in, so `dangerouslyInsert` needs every required column.

## Checks without a write

- **`verify.dryRunInsert(ctx, table, value)`**, `dryRunPatch(ctx, table, id, value)`, `dryRunReplace(ctx, table, id, value)`: run every rule and extension of the write, write nothing, and return `{ ok: true, data }` (the data after extensions) or `{ ok: false, errors }` with every error. They take a query's ctx too, and `{ skip: [...] }` like the escape hatches. An extension that throws a `ConvexError` stops the dry run and comes back as `EXTENSION_ERROR`.
- **`verify.dryRunDelete(ctx, table, id)`:** whether a link would refuse the delete.
- **`verify.uniqueColumn(ctx, table, data)`** / **`verify.uniqueRow(ctx, table, data)`** (with an id before `data` for a row being changed): check one rule and return `{ ok: true }` or `{ ok: false, errors }`. Only the configured unique fields in `data` are checked.
- **`verify.findViolations`** and **`verify.findBrokenLinks`:** audits of the data already there. See [existing-project.md](references/existing-project.md).

A check is only true when it runs: the write checks again. Use dry runs to show errors early, never instead of the write.

## Links

A link says that rows in `to` point at a row in `from` through `linkColumn`. It only checks, and never writes a row:

- **The id must point at a row that exists.** Otherwise the insert, patch or replace is refused with `LINK_TARGET_MISSING`.
- **A delete is refused while rows point at the row** (`LINK_DELETE_BLOCKED`).

```ts
links: [
	// posts.authorProfileId is a v.id("profiles") column, with an index that starts with it
	{ from: "profiles", to: "posts", linkColumn: "authorProfileId" },
	{ from: "posts", to: "comments", linkColumn: "postId" },
],
```

- **Not every `v.id` column is a link: ask the user.** A link refuses deletes. Rows meant to outlive what they point at (history kept for undo, logs) stay unlinked.
- **Cleanup is your code.** To delete a post with comments, delete or relink the comments first, in the same mutation, then delete the post. Put it in one helper (`deletePost(ctx, id)`) that every caller uses. The link catches a caller that forgets.
- **Do the cleanup in the mutation, not a convex-helpers Trigger.** Triggers run after the write, so a trigger on the post's delete runs after the link already refused it.
- **Many dependents:** delete them in scheduled batches (see [Bulk writes](#bulk-writes)) and delete the parent in the last batch. The link refuses the parent until they're gone.
- **To keep data after a delete,** keep the row: deactivate the profile (a patch) instead of deleting it. Or save what you need to a plain column first.
- **Many-to-many needs a join table** with one link per side. An array of ids can't be a link column.
- **Adding a link to a table with data?** Read [existing-project.md](references/existing-project.md#links) first: links don't check rows that are already there.

## With Triggers

If the project uses convex-helpers Triggers, pass them to `wrapDb`. They then fire for every write. Writes made in trigger handlers are checked too, and trigger handlers get the verified types:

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

Don't call `triggers.wrapDB` yourself: inside `wrapDb(ctx)`, writes made in triggers skip the rules. The README's "ESLint" section has rules that block raw `mutation` imports and make each escape hatch carry a reason. Add them.

## Bulk writes

There's no `insertMany`: loop over `ctx.db.insert` in one mutation. The mutation is one transaction, so it's all or nothing, and each row's uniqueness check sees the rows inserted before it. Don't build an in-memory duplicate check or a batch helper around it.

Each verified insert reads the database once for each `uniqueColumn` and `uniqueRow` index on its table, plus one per link column it sets, plus what extensions and Triggers read. Convex allows 4,096 index reads per mutation, so two unique indexes fit about 2,000 rows. Past the limit, Convex throws `Too many index ranges read in a single function execution` and writes nothing. For bigger jobs, insert until the budget runs low and reschedule with the rest:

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

Keep the margin (`100`) above what one row reads. Each batch commits on its own: tell the user the job is no longer all or nothing. `npx convex import` and dashboard edits skip convex-verify entirely (no extensions, no rules, no links, no uniqueness), so import through a mutation like this when the rules matter.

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

- **Default to `migrations`, which skips the rules,** for reshaping, backfills and data fixes. Through the rules, an extension that stamps `updatedAt` would rewrite it on every row, locked columns couldn't change, and an extension that reads the signed-in user would find nobody.
- **Use `verifiedMigrations` only when the writes must behave like the app's,** such as a migration that must be refused when it would point a link at a missing row.
- **After a migration that skipped the rules,** check what it touched: `verify.findViolations` for a column in a unique index, and `verify.findBrokenLinks` for a link column or deleted rows.

## Hard rules

1. **Route every write to a configured table through a wrapped `ctx`:** `ctx.db` in a mutation from `./functions`. A raw `mutation` from `./_generated/server`, or any unwrapped `ctx.db`, skips the rules. Never import `mutation`, `internalMutation` or `MutationCtx` from `./_generated/server` outside `convex/functions.ts`.
2. **Never work around a convex-verify type error with a cast.** If TypeScript says a value `is not assignable to type 'ProtectedColumnBlocked'` or `'LockedColumnBlocked'`, a column rule blocked that column. This also applies when it's inside a forwarded object or a spread. The runtime refuses it anyway, with `COLUMN_RULE_ERROR`. Remove the column from the call. If the write really must set it (seeding, an import, a migration, restoring a backup, an admin fix), use `ctx.dangerouslyInsert`, `ctx.dangerouslyPatch` or `ctx.dangerouslyReplace` with `{ skip: [...] }` naming the rule, and a comment that says why. Use `{ skipAllRules: true }` only when the write must skip convex-verify entirely, such as a migration. If product code routinely needs to change a locked column, the column shouldn't be locked: ask the user.
3. **Don't send a blocked column as `undefined` either.** TypeScript allows a literal `undefined` on an optional key, but `ctx.db.patch` refuses a locked column even as `undefined`, because that would remove the field. Leave the key out.
4. **Never write data the user didn't ask for.** convex-verify only checks; don't add an extension that writes other rows, and don't make a rule apply across the board (every `v.id` column a link, every table locked) without asking. An extension writes only the row it's given, and only columns the user agreed it owns. Extensions never backfill: existing documents keep what they have.
5. **Uniqueness needs an index in the schema first.** `uniqueColumn` takes one-field indexes; `uniqueRow` takes indexes with two or more fields. The checked fields are read from the index definition, not its name. Unknown index names are type errors. A `uniqueColumn` entry is just the index name. On a patch or replace, only the written row is the same document; every other row with the same values conflicts, and there is no option to change that (1.x's `identifiers` is gone). A rule only checks new writes: before adding one to a table that has data, list the duplicates already there with `verify.findViolations(ctx, table, index, paginationOpts)` (see [existing-project.md](references/existing-project.md#uniquecolumn--uniquerow)) and ask the user how to resolve them. Only audit an index that's meant to be unique: on one like `by_status`, almost every row is reported. Never expose the audit in a public `query` without the app's own admin check.
6. **Missing and `null` values never conflict** (like SQL `NULLS DISTINCT`). A `uniqueRow` entry can set `queryExistingWithNullish: true` to compare them as ordinary values; `uniqueColumn` has no such option.
7. **Don't add locking around uniqueness.** The check and the write run in the same Convex mutation, which is a serializable transaction, so two concurrent writes can't both pass.
8. **Normalize in an extension, not in each mutation.** Extensions run before the uniqueness checks, so lowercasing an email there makes `A@x.com` and `a@x.com` conflict.
9. **convex-verify does not check who may write.** Authorization stays in your mutation, or in an extension.
10. **Never set `schemaValidation: false` to get a migration through.** Widen, migrate and narrow instead, as in [Migrations](#migrations). Without schema validation, nothing checks `{ skipAllRules: true }` writes, migrations that skip the rules, `as any` code or dashboard edits. If the project already has it off, tell the user what that leaves unchecked.
11. **Extensions only read other rows.** They get `{ auth, db }`, and `db` can only read (`get`, `query`, `normalizeId`, `system`). Throw a `ConvexError` in one to refuse the write, for example when nobody is signed in.

## Errors

Every built-in failure is a `ConvexError` whose `data` has a `code` and a `message`:

| `code` | Meaning |
| --- | --- |
| `COLUMN_RULE_ERROR` | The write passed a column that a rule blocks, an extension changed a locked column, or a required protected column is still missing after the extensions ran (the extension didn't write it). `data.rule` and `data.column` name them. |
| `UNIQUE_ROW_VERIFICATION_ERROR` | Another row has the same values for every field of a `uniqueRow` index. `data` also has `tableName`, `index`, `columns` and `existingId`, the row that's already there. |
| `UNIQUE_COLUMN_VERIFICATION_ERROR` | Another row has the same value for a `uniqueColumn` index. `data` also has `tableName`, `index`, `column` and `existingId`. |
| `LINK_TARGET_MISSING` | The link column points at a row that doesn't exist. `data.column` is the link column. |
| `LINK_DELETE_BLOCKED` | Rows still point at the deleted row through a link. `data.link` is `{ from, to, linkColumn }`. Delete or relink them first. Nothing was deleted. |
| `ID_TABLE_MISMATCH_ERROR` | A patch, replace or delete got an id from a different table than the one named |
| `DOCUMENT_NOT_FOUND_ERROR` | A replace, a dry run of a patch or replace, or an extension's `getStoredDocument()` named a row that doesn't exist |
| `EXTENSION_ERROR` | Dry runs only: an extension threw a `ConvexError`, kept in `data.data`. A real write throws the extension's own error. |

A write throws these; a dry run or direct check returns them in `errors`. On the client, check `error instanceof ConvexError && error.data.code === "..."`. In a mutation, catch the error to react to a conflict (for example, return `existingId`). There is no `onFail` option.

## Before you say it's done

- The project's typecheck passes, and you added no `as any` or other casts to get past convex-verify's types.
- No unchecked writes remain on configured tables: `rg -n "(mutation|internalMutation|MutationCtx).*_generated/server" convex/` finds only `functions.ts`, and every `ctx.dangerously*` call has a comment that says why.
- For each uniqueness rule added to a table with data, `verify.findViolations` found no duplicates, or the user decided what to do with them.
- For each link added to a table with data, `verify.findBrokenLinks` found nothing, or the user decided what to do with what they found.
- There's a test for each rule you added: a duplicate is refused, a locked column can't be patched, a protected column can't be passed and the extension writes it, a link to a missing row is refused, a delete is refused until the cleanup runs. `convex-test` runs the real mutations, as shown in [the new project guide](references/new-project.md#test-it).
