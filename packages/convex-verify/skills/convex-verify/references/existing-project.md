# Add convex-verify to an existing Convex app

This app already has data, and mutations that call `ctx.db` directly. The work is to move those writes onto the helpers one table at a time, and to make sure the existing data fits each rule before the rule is turned on.

Read [new-project.md](new-project.md) first for how the config and helpers look. This guide covers what's different when there's history.

## 1. Inventory the writes

```bash
rg -n "db\.(insert|patch|replace)\(" convex/
```

It finds helpers that take a `db`, a destructured `const { db } = ctx`, and writes in `internalMutation`s, seeds and migrations under `convex/`. It misses:

- a writer under another name (`writer.insert(`) or destructured methods (`const { insert } = ctx.db`);
- calls split across lines or with type arguments (`db.insert<"posts">(`);
- scripts outside `convex/`.

Search for those by hand.

For each table, list:

- every call site;
- whether it's product code or a one-off path (seed, import, migration, admin);
- which columns it sets.

That list tells you which rules each table can take, and which call sites need a `dangerously*` helper.

## 2. Install and start with an empty config

```bash
npm install convex-verify
```

```ts
// convex/verify.ts
import { verifyConfig } from "convex-verify";
import schema from "./schema";

export const { insert, patch, replace, dangerouslyInsert, dangerouslyPatch, dangerouslyReplace } = verifyConfig(schema, {});
```

With no rules, `insert`, `patch` and `replace` behave like `ctx.db.insert`, `ctx.db.patch` and `ctx.db.replace`. They also check that a patched or replaced id belongs to the named table. That lets you switch call sites over before any rule exists:

| Before | After |
| --- | --- |
| `ctx.db.insert("posts", data)` | `insert(ctx, "posts", data)` |
| `ctx.db.patch(id, data)` or `ctx.db.patch("posts", id, data)` | `patch(ctx, "posts", id, data)` |
| `ctx.db.replace(id, doc)` or `ctx.db.replace("posts", id, doc)` | `replace(ctx, "posts", id, doc)` |

**Or wrap `ctx.db` instead.** If the app's mutations can come from a custom `mutation` (convex-helpers `customMutation`), set up `convex/functions.ts` as in the skill's "Verified `ctx.db`" section and change each file's `mutation` / `internalMutation` import to `./functions`. Every `ctx.db` write then goes through the rules, with no call sites to rewrite, except id-only calls (`ctx.db.patch(id, data)`), which must name the table. With the empty config nothing behaves differently yet. If the app already wraps its mutations (Triggers, row-level security), put `wrapDb` innermost: `triggers.wrapDB(wrapDb(ctx))`.

The helpers need the whole mutation `ctx`, not only `ctx.db`, because value functions read `ctx.auth`. Change helper functions that take `db` to take `ctx: MutationCtx` (from `./_generated/server`).

The helpers write through the `ctx.db` you pass in. A `ctx` whose `db` is wrapped still works the same way: one from `customMutation`, or one wrapped by convex-helpers Triggers.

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

   This query pages through the index, so duplicates sit next to each other, and it stays within Convex's read limits on large tables:

   ```ts
   import { v } from "convex/values";

   import { internalQuery } from "./_generated/server";

   // Pages through users in email order, so duplicates sit next to each other.
   // Run until isDone, passing back continueCursor and lastEmail:
   //   npx convex run audit:duplicateEmails '{"cursor": null}'
   export const duplicateEmails = internalQuery({
   	args: { cursor: v.union(v.string(), v.null()), lastEmail: v.optional(v.string()) },
   	handler: async (ctx, { cursor, lastEmail }) => {
   		const page = await ctx.db
   			.query("users")
   			.withIndex("by_email")
   			.paginate({ cursor, numItems: 1000 });

   		const duplicates: { email: string; id: string }[] = [];
   		let previous = lastEmail;
   		for (const user of page.page) {
   			// Missing and null values never conflict, so they aren't duplicates.
   			if (user.email === undefined || user.email === null) continue;
   			if (user.email === previous) duplicates.push({ email: user.email, id: user._id });
   			previous = user.email;
   		}
   		return {
   			duplicates,
   			continueCursor: page.continueCursor,
   			lastEmail: previous,
   			isDone: page.isDone,
   		};
   	},
   });
   ```

   For a `uniqueRow` index, compare every field of the index instead of only `email`.
3. **Ask the user how to resolve the duplicates.** You could merge them, rename one, or archive one. Don't delete user data on your own.
4. **If you add a normalizing extension** (lowercase, trim), normalize the existing rows first, in a migration. Otherwise `A@x.com` stored before the extension and a new `a@x.com` won't be seen as the same value. To find duplicates by the normalized value, compare normalized keys while scanning, rather than comparing neighbours in the index.

### `value`

`value` only fills new inserts. It never backfills existing documents.

- **The column is already in the schema and every document has it:** add the `value`. Callers may now leave the column out.
- **The column is new, or old documents lack it:** the schema validator decides. Add it as `v.optional(...)`, backfill the old documents, then make it required. The Convex migration tools ([`@convex-dev/migrations`](https://www.convex.dev/components/migrations)) do this in batches. If the column is `frozen` or `managedByConfigOnly`, write the backfill with `dangerouslyPatch`, since `patch` refuses those columns. `dangerouslyPatch` still rewrites managed columns you leave out, such as `updatedAt`: pass the stored value (`updatedAt: doc.updatedAt`) to keep each row's history.

### `managedByConfigOnly`

TypeScript lists every call site that passes the column, including objects forwarded whole, as `not assignable to type 'ManagedColumnBlocked'`. Remove the column from those calls, and from the mutation's `args` if it came from the client. If a one-off path has to keep setting it (an import that preserves timestamps, for example), switch that path to `dangerouslyInsert` or `dangerouslyPatch`.

Existing documents keep their values. A managed column that isn't frozen, such as `updatedAt`, is rewritten on the document's next patch.

### `frozen`

TypeScript lists every `patch` that passes the column, including objects forwarded whole (`patch(ctx, "posts", id, args)`), as `not assignable to type 'FrozenColumnBlocked'`. It can't see a literal `{ orgId: undefined }`, which the runtime still refuses. Decide for each one:

- **A product feature changes the column:** the column isn't really frozen. Ask the user before freezing it.
- **An admin or migration path changes it on purpose:** use `dangerouslyPatch`.
- **The value is just passed along unchanged** (a form that sends the whole object, for example): stop sending the column. Passing it is refused, even when it's equal to the stored value or `undefined`.

## 4. Lock it in

- Every configured table is written only through the helpers. Run the `rg` search from step 1 again. Leave a short comment on any direct write you keep on purpose, such as a migration.
- Add a test per rule, as in [new-project.md](new-project.md#test-it). For uniqueness, also test that a row which is already a duplicate can still be patched on fields outside the index.
- Clients that showed errors from your own checks may now get `ConvexError` codes from convex-verify instead. See [SKILL.md](../SKILL.md#errors).
