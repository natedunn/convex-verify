# Upgrade from convex-verify 1.x to 3.x

This guide goes straight from 1.x to 3.x; skip 2.x. 3.x replaces `protectedColumns` with `lockAfterInsert`, moves `defaultValues` into extensions, replaces the `insert` / `patch` helpers with a wrapped `ctx.db`, and fixes several uniqueness bugs. Most of the work is mechanical and the typecheck finds it. The changes the typecheck can't find are in [step 5](#5-check-the-runtime-changes-the-typecheck-cant-see). Go through them one by one.

## 1. Find out which 1.x API the app uses

Look at the app's verify config (usually `convex/verify.ts`):

| You see | API |
| --- | --- |
| `defaultValuesConfig(schema, ...)`, `uniqueRowConfig(schema, ...)`, `plugins: [...]`, `createValidatePlugin(...)`, or imports from `convex-verify/plugins`, `/transforms` or `/configs` | 1.0 |
| The same wrappers, but `extensions: [...]` and `createExtension<typeof schema>(...)` | 1.1 |
| Plain objects: `defaultValues: { ... }`, `protectedColumns: { ... }`, `createExtension(schema, ...)` | 1.2 |

Then upgrade the package:

```bash
npm install convex-verify@^3 convex-helpers
```

3.x needs `convex` 1.34.1 or later (1.0 accepted 1.31.3).

## 2. Rewrite the config

**1.0 and 1.1 only: unwrap first.** Each wrapper's argument becomes the plain value:

| 1.0 / 1.1 | 3.x |
| --- | --- |
| `uniqueRow: uniqueRowConfig(schema, X)` | `uniqueRow: X` |
| `uniqueColumn: uniqueColumnConfig(schema, X)` | `uniqueColumn: X` |
| `uniqueRowConfig(...)` / `uniqueColumnConfig(...)` inside `plugins` | Move each to the `uniqueRow` / `uniqueColumn` key |
| `plugins: [...]` | `extensions: [...]` |
| imports from `convex-verify/plugins`, `/transforms`, `/configs` | `convex-verify` |
| `const { configs } = verifyConfig(...)` | Removed: keep the config object in a variable if you need it |

**All 1.x: protected columns and defaults.**

| 1.x | 3.x |
| --- | --- |
| `protectedColumns: { posts: ["authorId"] }` | `lockAfterInsert: { posts: ["authorId"] }` |
| `verify.protectedColumns(...)` / `stripProtectedPatchColumns(...)` | Removed. `ctx.db.patch` refuses locked columns itself. |
| `defaultValues: { posts: { status: "draft" } }` (or wrapped in `defaultValuesConfig`) | An extension, below |
| `defaultValues: () => ({ posts: { createdAt: Date.now() } })` | An extension |
| `verify.defaultValues("posts", data)` | `verify.dryRunInsert(ctx, "posts", data)`: every rule and extension, without writing |

convex-verify 3.x never writes a value on its own. A default is written by an extension, which gets `{ auth, db }` (`db` read-only) as `input.ctx`, so it can look up the signed-in user. For each default, ask the user which it is:

- **Callers may override it** (`status: "draft"`): make the column `v.optional(...)` in the schema if it isn't, and fill it in the extension when it's missing: `status: input.data.status ?? "draft"`. Or drop the default and have callers pass the column.
- **Callers should never send it** (`createdAt`, `updatedAt`, the author's id): write it in the extension and list it in `protectFromCaller`, so passing it is an error. 1.x had no way to say this.

```ts
// 3.x
const postDefaults = createExtension(schema, (input) => {
	if (input.tableName !== "posts" || input.operation !== "insert") return input.data;
	return { ...input.data, status: input.data.status ?? "draft", createdAt: Date.now() };
});

export const { wrapDb, verify } = verifyConfig(schema, {
	protectFromCaller: { posts: ["createdAt"] },
	lockAfterInsert: { posts: ["authorId", "createdAt"] },
	extensions: [postDefaults],
});
```

**1.0 custom plugins → extensions.** Rewrite each `createValidatePlugin(name, config, { insert, patch })` as one function:

```ts
// 1.0
const requiredFields = createValidatePlugin("requiredFields", { fields: ["title"] }, {
	insert: (context, data) => { /* uses context.config.fields */ return data; },
});

// 3.x
const requiredFields = createExtension(schema, (input) => {
	// Narrow by table and operation first, so input.data has the posts columns.
	if (input.tableName !== "posts" || input.operation !== "insert") return input.data;
	for (const field of ["title"] as const) {
		if (!input.data[field].trim()) {
			throw new ConvexError({ code: "VALIDATION_ERROR", message: `Missing ${field}` });
		}
	}
	return input.data;
});
```

The renames:

- `context.ctx` → `input.ctx`
- `context.patchId` → `input.patchId`
- `context.tableName` → `input.tableName`
- `context.operation`, `context.schema` → `input.operation`, `input.schema`
- `context.onFail` → removed: there is no `onFail` in 3.x
- `context.config` → a constant in the closure
- `data` → `input.data`

A plugin that ran on every table needs a `tableName` check now, because `input.data` is only typed once it's narrowed to one table. Change `ctx.db.get(id)` to `ctx.db.get(tableName, id)` while you're there. An extension's `ctx.db` can only read: a plugin that wrote other rows becomes a convex-helpers Trigger, or code in the mutation.

## 3. Move the writes to `ctx.db`

3.x doesn't return `insert`, `patch`, `dangerouslyInsert` or `dangerouslyPatch`. It returns `wrapDb`, which makes `ctx.db` run the rules.

1. Export `wrapDb` from the config: `export const { wrapDb, verify } = verifyConfig(schema, { ... })`.
2. Create `convex/functions.ts` as in [new-project.md](new-project.md#5-convexfunctionsts-wrap-ctxdb-once). If the app uses Triggers, use the version in [SKILL.md](../SKILL.md#with-triggers).
3. In every file with mutations, import `mutation` / `internalMutation` from `./functions` instead of `./_generated/server`, and do the same for `MutationCtx` in helper functions.
4. Rewrite the calls:

| 1.x | 3.x |
| --- | --- |
| `insert(ctx, "posts", data)` | `ctx.db.insert("posts", data)` |
| `patch(ctx, "posts", id, data)` | `ctx.db.patch("posts", id, data)` |
| `dangerouslyPatch(ctx, "posts", id, data)` | `ctx.dangerouslyPatch("posts", id, data, { skip: ["lockAfterInsert"] })`: name the rules it skips |
| `insert(ctx, "posts", data, { onFail })` | `ctx.db.insert("posts", data)` in a `try`; read the conflict from the `ConvexError`'s `data` (`existingId` and the column or columns) |
| `ctx.db.patch(id, data)` (id only) | `ctx.db.patch("posts", id, data)`: the verified `ctx.db` refuses the id-only forms |

Direct `ctx.db` writes that used to bypass the helpers now go through the rules too. If one of them must keep skipping convex-verify (a migration, say), change it to `ctx.dangerouslyInsert` / `ctx.dangerouslyPatch` / `ctx.dangerouslyReplace` with `{ skipAllRules: true }` as the last argument, and a comment that says why.

## 4. Run the typecheck and fix what it reports

- **`not assignable to type 'LockedColumnBlocked'` on a patch:** the column is in `lockAfterInsert`. In 1.x it was dropped silently, so the call never changed it. Remove it from the call, or pick the fields out of a forwarded object, and behaviour stays the same.
- **`not assignable to type 'ProtectedColumnBlocked'`:** the column is now in `protectFromCaller`. Remove it.
- **A required column is missing on an insert** that used to rely on a default: the extension can't make it optional. Make the column `v.optional(...)` and fill it in the extension, pass it, or put it in `protectFromCaller`.
- **An index name rejected in `uniqueColumn`/`uniqueRow`:** see the uniqueness changes in step 5.
- **`'identifiers' does not exist`, or a `{ index: ... }` entry rejected in `uniqueColumn`:** `identifiers` is removed. Delete it, and write a `uniqueColumn` entry as the plain index name (`"by_email"`). Then read the `identifiers` item in step 5.
- **`onFail`, `OnFailArgs` or `OnFailCallback`:** removed. Catch the `ConvexError` instead: a uniqueness error's `data` has `existingId` and the column or columns (types `UniqueColumnErrorData` and `UniqueRowErrorData`). Column rules throw instead of reporting `editableColumn` / `requiredColumn`.

Don't fix any of these with a cast.

## 5. Check the runtime changes the typecheck can't see

Go through each item and fix or confirm it.

**Column rules**

- [ ] **A patch throws on locked columns instead of stripping them.** TypeScript catches this, including objects forwarded whole, but only for typed data. Data typed `any`, or cast, still reaches the runtime and throws `COLUMN_RULE_ERROR` where 1.x dropped the column. Look for casts and `v.any()` arguments on `ctx.db.patch` calls.
- [ ] **A literal `undefined` for a locked column** (`ctx.db.patch("posts", id, { orgId: undefined })`) type-checks, but it throws, because it would remove the field. In 1.x it was dropped.
- [ ] **Extensions that set a locked column during `patch`** now throw instead of having it stripped. Set it only on insert, or move that write to `ctx.dangerouslyPatch(..., { skip: ["lockAfterInsert"] })`.
- [ ] **`ctx.db.replace` calls on configured tables skipped every rule in 1.x.** On the wrapped `ctx.db` they go through the rules: columns you leave out are removed, except locked ones, which keep their stored value. Passing a locked column is refused; use `ctx.dangerouslyReplace(..., { skip: ["lockAfterInsert"] })` to restore a document exactly.
- [ ] **Extensions also run on `replace`,** with `operation: "replace"`, `patchId`, and the whole document as `data`. An extension that treats every operation other than `"insert"` as a partial patch still works, but check any that compare `operation` against `"patch"` alone.

**Uniqueness** (fixed since 1.x, and stricter as a result)

- [ ] **`uniqueColumn` reads the checked field from the index definition.** 1.x stripped `by_` from the index name. An index whose name didn't match its field (`by_userEmail` on `email`) enforced nothing in 1.x, and enforces `email` now. Look for existing duplicates on those fields with `verify.findViolations`, as in [existing-project.md](existing-project.md#uniquecolumn--uniquerow), and ask the user how to resolve them.
- [ ] **`uniqueColumn` only accepts one-field indexes**, and `uniqueRow` only accepts indexes with two or more fields. In 1.x a compound index in `uniqueColumn` enforced its first field when the name matched that field (`by_orgId` on `["orgId", "name"]`), and nothing otherwise (`by_org_name`). To make that first field unique, add a one-field index for it. To make the combination unique, move the index to `uniqueRow`. Either way, look for existing duplicates first.
- [ ] **Convex's `by_id` and `by_creation_time` indexes are rejected** in `uniqueRow` and `uniqueColumn`. Remove them: `_id` is already unique.
- [ ] **`queryExistingWithNullish` (a `uniqueRow` option) now works.** In 1.x it did nothing. If it's set, missing and `null` values now count as equal, so writes that passed before may be refused.
- [ ] **Rows that are already duplicates now raise a uniqueness error.** Patching an indexed field of such a row is refused until the duplicate is resolved. `verify.findViolations` lists them.
- [ ] **`identifiers` is removed.** In 1.x a matching row counted as "the same document" when any listed field matched, on insert and on patch. So `identifiers: ["_id", "clerkId"]` let a second user row with the same email in if it had the same `clerkId`. Now only the row being written counts as the same document. Writes that relied on it now fail with a uniqueness error, and duplicates it let in show up in `verify.findViolations`. If the code inserted with it to mean "this user may already exist", look the row up first (by `clerkId`, say), then patch it or insert a new one.

- [ ] **Direct `verify.uniqueColumn` / `verify.uniqueRow` calls return `{ ok, errors }` instead of throwing.** Code that relied on the throw must check `ok`: `if (!result.ok) throw new ConvexError(result.errors[0]!)`. The write checks again anyway, so a call made only to throw before the insert can be deleted.

**Patch ids**

- [ ] **`ctx.db.patch("users", postId, ...)` throws `ID_TABLE_MISMATCH_ERROR`.** In 1.x it silently patched the post. Direct `verify.uniqueRow` / `verify.uniqueColumn` calls check the id too, and return it as an error in their result.

**Fewer refusals** (no action needed, but tests that expected the old errors will fail)

- [ ] A `uniqueRow` patch that doesn't touch any field of the index skips the check.
- [ ] A `uniqueRow` patch that unsets an optional index field no longer throws "Incomplete data".

## 6. Verify

```bash
rg -n "defaultValues|DefaultValues|protectedColumns|ProtectedColumns|ProtectedKeysForTable|OptionalKeysForTable|stripProtectedPatchColumns|ValidatePlugin|runValidatePlugins|ValidateContext|Config\(schema|plugins:|editableColumn|requiredColumn|identifiers|IndexConfigBaseOptions|UniqueColumnConfigOptions|onFail|OnFail|convex-verify/(plugins|transforms|configs)" convex/ src/
rg -n "\b(insert|patch|replace|dangerously(Insert|Patch|Replace))\(ctx" convex/ src/
rg -n "(mutation|internalMutation|MutationCtx).*_generated/server" convex/
```

The first two should return nothing, and the third only `convex/functions.ts`. They cover the removed exports: the `defaultValues` / `protectedColumns` types (`DefaultValuesConfigData` and the rest), `stripProtectedPatchColumns`, `identifiers` with its `IndexConfigBaseOptions` and `UniqueColumnConfigOptions` types, `onFail` with `OnFailArgs` and `OnFailCallback`, the `insert(ctx, ...)` helper calls, and 1.0's `createValidatePlugin`, `isValidatePlugin`, `runValidatePlugins` and `ValidateContext`. Then:

- [ ] **`ProtectedKeysForTable` still exists, but means something else.** In 1.x it was the `protectedColumns` keys; in 3.x it's the `protectFromCaller` keys, and 1.x's meaning is now `LockedKeysForTable`. Every hit of it from the first search is code to change: it compiles either way, and refers to the wrong rule.
- [ ] The typecheck passes with no casts added to `ctx.db` arguments.
- [ ] The tests pass. Add one per rule if there were none, as in [new-project.md](new-project.md#test-it).
- [ ] The step 5 items are resolved, and `verify.findViolations` found no duplicates on any unique index, or the user decided what to do with them.
