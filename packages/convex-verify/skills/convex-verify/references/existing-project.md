# Add convex-verify to an existing Convex app

This app already has data, and mutations that call `ctx.db` directly. The work is to put every mutation on a wrapped `ctx.db`, then turn rules on one at a time, making sure the existing data fits each rule first.

Read [new-project.md](new-project.md) first for how the config and `convex/functions.ts` look. This guide covers what's different when there's history.

## 1. Inventory the writes

```bash
rg -n "db\.(insert|patch|replace)\(" convex/
```

It finds helper functions that take a `db`, a destructured `const { db } = ctx`, and writes in `internalMutation`s, seeds and migrations under `convex/`. It misses:

- a writer under another name (`writer.insert(`) or destructured methods (`const { insert } = ctx.db`);
- calls split across lines or with type arguments (`db.insert<"posts">(`);
- scripts outside `convex/`.

Search for those by hand.

For each table, list:

- every call site;
- whether it's product code or a one-off path (seed, import, migration, admin);
- which columns it sets.

That list tells you which rules each table can take, and which call sites need `ctx.dangerously*`, with or without `{ skipAllRules: true }`.

## 2. Install, wrap `ctx.db`, and start with an empty config

```bash
npm install convex-verify convex-helpers
```

```ts
// convex/verify.ts
import { verifyConfig } from "convex-verify";
import schema from "./schema";

export const { wrapDb, verify } = verifyConfig(schema, {});
```

Create `convex/functions.ts` as in [new-project.md](new-project.md#5-convexfunctionsts-wrap-ctxdb-once). If the app uses Triggers, use the version in [SKILL.md](../SKILL.md#with-triggers): `wrapDb(ctx, { triggers })`. If it wraps `ctx.db` in another way (row-level security, for example), put `wrapDb` innermost.

Then change every file's `mutation` / `internalMutation` import from `./_generated/server` to `./functions`, and every helper function's `MutationCtx` too. With no rules, the wrapped `ctx.db` behaves like Convex's, so you can switch everything over before any rule exists. A few things change:

| Before | After |
| --- | --- |
| `ctx.db.patch(id, data)` | `ctx.db.patch("posts", id, data)`: the id-only forms are refused |
| `ctx.db.replace(id, doc)` / `ctx.db.delete(id)` | `ctx.db.replace("posts", id, doc)` / `ctx.db.delete("posts", id)` |
| a helper function that takes `db` | takes `ctx: MutationCtx` from `./functions`: the escape hatches live on `ctx` |

A patch, replace or delete also checks that the id belongs to the named table.

Without convex-helpers, keep Convex's `mutation` from `./_generated/server`, and call `const verified = wrapDb(ctx)` at the top of each handler, then write through `verified.db`. The `rg` check and the ESLint rule below assume `./functions`, so skip them in that setup, and check instead that every mutation handler calls `wrapDb`. There's no unwrapped `db` on a verified ctx: a write that must skip the rules uses `{ skipAllRules: true }`.

Run the typecheck and the tests. Nothing should behave differently yet.

## 3. Add rules one at a time, checking existing data first

Add one rule, run the typecheck, fix what it reports, run the tests, then move on to the next rule. Here is what to check before each kind of rule.

### `uniqueColumn` / `uniqueRow`

1. **Add the index** to the schema if it's missing, and deploy. Convex backfills new indexes on its own.
2. **Find the duplicates that already exist.** The rule only checks new writes, but existing duplicates still cause errors:
   - An insert of a duplicated value is refused. That's what you want.
   - A patch that touches an indexed field of a duplicated row is refused, even if the value doesn't change. Such a row can't be edited until the duplicate is resolved.
   - A patch that doesn't touch the index's fields is allowed.
   - Rows whose field is missing or `null` never conflict.

   `verify.findViolations` lists them, a page at a time.

   **Only audit an index you're about to put in `uniqueColumn` or `uniqueRow`, or that's already there.** It accepts any index you defined on the table, because the rule may not exist yet, and TypeScript can't tell which ones are meant to be unique. On an index like `by_status` or `by_author`, almost every row is reported. Don't loop over all the table's indexes. If you aren't sure a column is meant to be unique, ask the user first.

   ```ts
   // convex/audit.ts
   import { paginationOptsValidator } from "convex/server";
   import { internal } from "./_generated/api";
   import { internalAction, internalQuery } from "./_generated/server";
   import type { FindViolationsResult, UniqueViolation } from "convex-verify";
   import { verify } from "./verify";

   export const emailDuplicates = internalQuery({
   	args: { paginationOpts: paginationOptsValidator },
   	handler: (ctx, { paginationOpts }) =>
   		verify.findViolations(ctx, "users", "by_email", paginationOpts),
   });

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

   Each violation is `{ id, existingId, values }`: `id` repeats the values of `existingId`, the oldest row that has them.

   - **Keep the early stop.** If the audit comes back with 100 or more, check that the index is really meant to be unique before you do anything else. `checkedAll: false` means there may be more.
   - **An empty `page` doesn't mean there are no duplicates.** `numItems` is how many rows were checked. The table is clean only when every page up to `isDone` was empty.
   - Missing and `null` values are skipped, like the rule. For a `uniqueRow` index with `queryExistingWithNullish: true`, the audit compares them too.
   - Call `findViolations` once per Convex function: it uses `.paginate()`, which Convex allows once.
   - **Keep it in an `internalQuery`.** The results contain real values such as emails. For an admin UI, `usePaginatedQuery` needs a public `query`: only write one with the app's own admin check on its first line, as in the README's "Showing duplicates in an admin UI".
   - Delete `audit.ts` when you're done, or keep it to run in CI.
3. **Ask the user how to resolve the duplicates.** You could merge them, rename one, or archive one. Don't delete user data on your own.
4. **If you add a normalizing extension** (lowercase, trim), normalize the existing rows first, in a migration. Otherwise `A@x.com` stored before the extension and a new `a@x.com` won't be seen as the same value. `findViolations` compares stored values, so run it after that migration.

### Columns the server writes: an extension + `protectFromCaller`

convex-verify never fills a value on its own. A column the server writes (`updatedAt`, the signed-in author, a default status) is written by an extension, and listed in `protectFromCaller` so callers can't pass it.

1. **Write the extension first,** with no rule yet. Existing callers still pass the column; the extension overwrites it, so check that what it writes is what they meant.
2. **Add the column to `protectFromCaller`.** TypeScript lists every call site that passes it, including objects forwarded whole, as `not assignable to type 'ProtectedColumnBlocked'`. Remove the column from those calls, and from the mutation's `args` if it came from the client. If a one-off path has to keep setting it (an import that preserves timestamps, for example), switch that path to `ctx.dangerouslyInsert(..., { skip: ["protectFromCaller", "extensions"] })`.
3. **Existing documents keep their values.** An extension only runs on new writes: an `updatedAt` extension rewrites the column on each document's next write.

An extension never backfills. If old documents lack the column, the schema validator decides: add it as `v.optional(...)`, backfill the old documents with the [migrations component](https://www.convex.dev/components/migrations), then make it required. A migration that skips the rules (see [SKILL.md](../SKILL.md#migrations)) writes exactly what it returns.

### `lockAfterInsert`

TypeScript lists every patch and replace that passes the column, including objects forwarded whole (`ctx.db.patch("posts", id, args)`), as `not assignable to type 'LockedColumnBlocked'`. It can't see a literal `{ orgId: undefined }` on a patch, which the runtime still refuses. Decide for each one:

- **A product feature changes the column:** the column isn't really locked. Ask the user before locking it.
- **An admin or migration path changes it on purpose:** use `ctx.dangerouslyPatch(..., { skip: ["lockAfterInsert"] })`.
- **The value is just passed along unchanged** (a form that sends the whole object, for example): stop sending the column. Passing it is refused, even when it's equal to the stored value.

Also check your extensions: one that sets the column on a patch, or changes it on a replace, is refused too. Set it only when `input.operation === "insert"`.

### `links`

Look for `v.id("...")` columns, and for the mutations that delete the rows they point at. Ask the user which columns should be links: not every `v.id` column should, and a link refuses deletes.

1. **Prepare the schema and deploy.** The link column needs an index that starts with it.
2. **Leave out rows meant to outlive what they point at** (history, logs). A link refuses deleting a row while rows point at it, so those columns stay unlinked.
3. **Make each delete path clean up first,** before you add the link, or deletes that work today start failing. Search for `ctx.db.delete("posts"` and route each one through one helper that deletes or relinks the dependents, then the row. Cleanup a trigger does after the delete is too late: the link already refused it. Move it into the helper.
4. **Add the link.** The tests now catch a delete path that forgot (`LINK_DELETE_BLOCKED`).
5. **Find links that are already broken** with `verify.findBrokenLinks(ctx, "comments", paginationOpts)` in an `internalQuery`, and ask the user what to do with the rows it lists. It returns Convex's pagination result, so call it once per function and page until `isDone`, like `findViolations` above. It never changes anything.

## 4. Lock it in

- Every mutation comes from `./functions`: `rg -n "(mutation|internalMutation|MutationCtx).*_generated/server" convex/` finds only `functions.ts`. Every `ctx.dangerously*` call has a comment that says why. Add the ESLint rules from the README's "ESLint" section to keep it that way.
- Add a test per rule, as in [new-project.md](new-project.md#test-it). For uniqueness, also test that a row which is already a duplicate can still be patched on fields outside the index.
- Clients that showed errors from your own checks may now get `ConvexError` codes from convex-verify instead. See [SKILL.md](../SKILL.md#errors).
