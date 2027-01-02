# Upgrade from convex-verify 2.x to 3.x

3.x makes convex-verify a checker: it refuses writes and reports problems, and the only code that writes data is the caller's and the app's own extensions. So `columns`, which filled values, is gone, and so are the link options that wrote or kept rows. The typecheck finds most of the work. [Step 5](#5-check-the-runtime-changes-the-typecheck-cant-see) lists what it can't.

```bash
npm install convex-verify@^3
```

## 1. Rewrite `columns`

Each column's rule moves to one or two lists, and each `value` moves into an extension.

| 2.x | 3.x |
| --- | --- |
| `orgId: { frozen: true }` | `lockAfterInsert: { posts: ["orgId"] }` |
| `updatedAt: { value: () => Date.now(), managedByConfigOnly: true }` | `protectFromCaller: { posts: ["updatedAt"] }`, and an extension that writes it on every write |
| `authorId: { value: signedInUserId, managedByConfigOnly: true, frozen: true }` | The column in both lists, and an extension that writes it on insert |
| `status: { value: "draft" }` | Ask the user, below |
| `ColumnValueCtx` | `ExtensionCtx`: the same `{ auth, db }`, with `db` read-only |

A plain `value` made the column optional and filled it when the caller left it out. 3.x has no such rule. For each one, ask the user which it is:

- **Callers may override it:** make the column `v.optional(...)` in the schema if it isn't, and fill it in an extension when it's missing (`status: input.data.status ?? "draft"`). Or drop the default and have the callers pass it.
- **Callers should never choose it:** write it in an extension, and list it in `protectFromCaller`.

```ts
// 2.x
export const { wrapDb, verify } = verifyConfig(schema, {
	columns: {
		posts: {
			status: { value: "draft" },
			orgId: { frozen: true },
			authorId: { value: signedInUserId, managedByConfigOnly: true, frozen: true },
			updatedAt: { value: () => Date.now(), managedByConfigOnly: true },
		},
	},
});

// 3.x
const postColumns = createExtension(schema, async (input) => {
	if (input.tableName !== "posts") return input.data;
	const updatedAt = Date.now();
	if (input.operation === "insert") {
		return {
			...input.data,
			status: input.data.status ?? "draft", // status is v.optional in the schema
			authorId: await signedInUserId(input.ctx),
			updatedAt,
		};
	}
	return { ...input.data, updatedAt };
});

export const { wrapDb, verify } = verifyConfig(schema, {
	protectFromCaller: { posts: ["authorId", "updatedAt"] },
	lockAfterInsert: { posts: ["authorId", "orgId"] },
	extensions: [postColumns],
});
```

Value functions become plain functions the extension calls: `async function signedInUserId(ctx: ExtensionCtx<DataModel>)`, same body. Set a locked column only when `input.operation === "insert"`: an extension that sets it on a patch, or changes it on a replace, is refused.

## 2. Rewrite `links`

Every link now refuses a delete while rows point at the row. `onDelete` is gone.

| 2.x | 3.x |
| --- | --- |
| `{ from, to, linkColumn, onDelete: "block" }` | `{ from, to, linkColumn }` |
| `{ from, to, linkColumn, onDelete: "allow" }` | Remove the link. Rows meant to outlive what they point at (history, logs) aren't a link. |

A link removed this way no longer checks that its column points at a row that exists. If that check mattered, ask the user: keep the link and clean those rows up before each delete, or keep the column unlinked.

## 3. Rewrite the calls

| 2.x | 3.x |
| --- | --- |
| `ctx.dangerouslyPatch("posts", id, value)` | `ctx.dangerouslyPatch("posts", id, value, { skip: [...] })`, naming the rules to skip |
| `ctx.dangerouslyInsert(...)` / `ctx.dangerouslyReplace(...)` without options | The same: add `{ skip: [...] }` |
| `{ skipAllRules: true }` | Unchanged |
| `verify.columns({ ctx, tableName, operation: "insert", schema, data })` | `verify.dryRunInsert(ctx, tableName, data)`, which returns `{ ok: true, data }` or `{ ok: false, errors }` |
| `await verify.uniqueColumn(ctx, ...)` to throw on a conflict | It returns `{ ok, errors }`: `if (!result.ok) throw new ConvexError(result.errors[0]!)`, or delete the call, since the write checks again |
| `const { config } = verifyConfig(...)` | Removed |
| `import ... from "convex-verify/core"` or `"convex-verify/utils"` | `"convex-verify"` |
| `createExtension<typeof schema>(fn)` | `createExtension(schema, fn)` |

Pick the `skip` list from what the 2.x call did. A 2.x escape hatch lifted `managedByConfigOnly` and `frozen` and still ran values and extensions:

- **It set a frozen column** (moving a post to another org): `{ skip: ["lockAfterInsert"] }`.
- **It set a managed column** (an import keeping its timestamps): `{ skip: ["protectFromCaller", "extensions"] }`. Without `"extensions"`, the extension restamps the column.
- **Both:** list all the rules it needs.

The names are `"protectFromCaller"`, `"lockAfterInsert"`, `"extensions"`, `"links"`, `"uniqueRow"` and `"uniqueColumn"`.

## 4. Run the typecheck and fix what it reports

- **`"columns" was removed in 3.0`:** step 1.
- **`onDelete was removed in 3.0`:** step 2.
- **`Expected 3 arguments` or `Expected 4 arguments` on a `ctx.dangerously*` call:** the options are missing. Step 3.
- **`not assignable to type 'ProtectedColumnBlocked'` / `'LockedColumnBlocked'`:** the 2.x `ManagedColumnBlocked` / `FrozenColumnBlocked`. Remove the column from the call, as before.
- **A required column is missing on an insert:** it had a `value`. Step 1.
- **`Property 'insert' does not exist` in an extension:** its `ctx.db` can only read. Move the write to a convex-helpers Trigger or the mutation.

Don't fix any of these with a cast.

## 5. Check the runtime changes the typecheck can't see

- [ ] **Extensions get a read-only `ctx.db`.** Untyped code that wrote through it now throws.
- [ ] **A protected column that isn't locked is removed by a replace** unless an extension writes it. 2.x rewrote a managed column from its `value`.
- [ ] **A plain `value` applied to inserts and replaces only.** If the new extension fills a default on every operation, it now overwrites patches too: check `input.operation`.
- [ ] **A wrong index shape in `uniqueColumn` / `uniqueRow` throws when `verifyConfig` runs,** not on the first write. Untyped configs that loaded before may now fail at module load.
- [ ] **An unknown option, or an unknown column in `protectFromCaller` / `lockAfterInsert`, throws when `verifyConfig` runs.** 2.x ignored them at runtime, so an untyped config with a typo now fails at module load.
- [ ] **A link that was `"allow"`** now refuses deletes if you kept it. Make every delete path clean up first.
- [ ] **A replace of a row that doesn't exist** throws a `ConvexError` with code `DOCUMENT_NOT_FOUND_ERROR` (`data.tableName`, `data.id`), not a plain `Error` whose message said "there is no document". Update code or tests that matched the message.
- [ ] **A required protected column no extension wrote** is refused with `COLUMN_RULE_ERROR` (`rule: "protectFromCaller"`) before the write, instead of Convex's missing-field error. Update code or tests that matched Convex's message.
- [ ] **An extension that reads the stored row** with `input.ctx.db.get(input.tableName, input.patchId)` can use `await input.getStoredDocument()` instead: one read shared by every extension, free on a replace. The row is frozen: spread it, don't assign to it.

## 6. Verify

```bash
rg -n "columns:|managedByConfigOnly|frozen|ColumnValueCtx|ManagedColumnBlocked|FrozenColumnBlocked|verify\.columns|onDelete|convex-verify/(core|utils)|createExtension<" convex/ src/
rg -n "dangerously(Insert|Patch|Replace)\(" convex/
```

The first should return nothing, except unrelated uses of the words. For each hit of the second, check it passes `{ skip: [...] }` or `{ skipAllRules: true }`, with a comment that says why. Then:

- [ ] The typecheck passes with no casts added.
- [ ] The tests pass. For each column that had a `value`, a test checks the extension writes it.
- [ ] `verify.findBrokenLinks` finds nothing on tables whose links you kept or changed.
