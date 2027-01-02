# AGENTS.md

Guidance for coding agents (Claude Code, Codex, Antigravity and others) working on this repository. `CLAUDE.md` imports this file.

## Project Overview

convex-verify is a TypeScript library that checks Convex writes for data integrity: column rules, unique rows and columns, and links between tables, declared once and typed from the schema. `ctx.db` refuses a write that breaks a rule, `verify.*` checks without writing, and the app's extensions are the only code that changes the data being written.

## Commands

```bash
# Build the package (outputs to dist/)
pnpm build

# Run tests
pnpm test              # Watch mode
pnpm test:once         # Single run
pnpm test:coverage     # With coverage

# Type checking
pnpm typecheck

# Type speed of `links` on big schemas
pnpm --filter convex-verify benchmark:types

# Development (watch mode with sourcemaps)
pnpm dev
```

To run a single test file:
```bash
cd packages/convex-verify && pnpm vitest run src/plugins/uniqueRowConfig.test.ts
```

## Architecture

### Core Concepts

convex-verify is a **data integrity checker**: a rule refuses a write or reports a problem, and never writes data on the caller's behalf. The data a write stores is what the caller passed, plus what the app's **extensions** return. Extensions are the one exception, the only place data gets written, and the app writes them. Keep this line (decided 2026-12-27, for 3.0):

- Don't add a rule that fills a value, writes another row, or applies across the board by inference (auto-linking every `v.id` column was rejected: blanket rules have consequences nobody chose). A feature that writes for the user needs the user to ask for it.
- `verify.*` checks never write: dry runs, direct uniqueness checks and audits.

The main entry point is `verifyConfig()`, which returns `{ wrapDb, verify }`. `wrapDb` wraps a mutation ctx so `ctx.db.insert`, `ctx.db.patch`, `ctx.db.replace` and `ctx.db.delete` run the rules, and adds the escape hatches `ctx.dangerously*`. There are no `insert(ctx, ...)` helpers (removed in 2.0) and no `config` return value (removed in 3.0).

`verifyConfig` refuses unknown options, and unknown tables or columns in the column rules (`checkConfig`; a union table's columns are every member's, and a `v.any()` table isn't checked).

Rules throw, they never strip: a column a rule blocks is a `ConvexError` (`COLUMN_RULE_ERROR`) that names the rule and the escape hatch.

### Module Structure

The package lives in `packages/convex-verify/`; `apps/tanstack-start-example/` is a demo app.

- **`src/index.ts`** - The only entry point
- **`src/core/`** - Everything the package ships
  - `verifyConfig.ts` - Main factory: `runRules` (the pipeline, in write or dry-run mode), `wrapDb`, `verify`
  - `builtins.ts` - Built-ins: the column rules (`checkCallerColumns`, `carryLockedColumns`, `checkProtectedWritten`, `checkLockedAfterExtensions`) and the uniqueness checkers (`buildUniqueRowChecker`, `buildUniqueColumnChecker`)
  - `plugin.ts` - Extensions (`createExtension`, `runExtensions`)
  - `verifiedDb.ts` - Runtime pieces of `wrapDb`: the skip marks, `parseSkip`, the table-name check and the `ctx.dangerously*` escape hatches
  - `findViolations.ts` - `verify.findViolations`: the read-only, paginated uniqueness audit
  - `links.ts` - `links` at runtime: config checks, the target check on writes and the check on deletes
  - `linkTypes.ts` - The type checks and editor suggestions for `links`
  - `linkAudits.ts` - `verify.findBrokenLinks`
  - `types.ts` - TypeScript types and type extraction helpers

- **`src/utils/`** - Shared utilities (not exported)
  - `helpers.ts` - Index and column data utilities (reads index fields from the schema)

The test files in `src/core/` and `src/plugins/` test the built-ins through `verifyConfig`: `columnRules.test.ts` covers the column rules and escape hatches, `dryRun.test.ts` the dry runs.

### Execution order

Every write runs the same pipeline (`runRules`), then writes:

- `ctx.db.insert` / `patch` / `replace`: `protectFromCaller` → `lockAfterInsert` on the caller's data (patch, replace) → replace only: locked columns carried over from the stored doc → `extensions` → insert, replace: each required protected column is present (`checkProtectedWritten`) → `lockAfterInsert` on what they returned (patch, replace) → link targets checked (the link columns the write sets) → `uniqueRow` → `uniqueColumn` → inner `db.insert` / `db.patch(tableName, id, value)` / `db.replace(tableName, id, value)`
- `ctx.db.delete`: the id's table, then each link that points at the table checks for rows pointing at the row → inner `db.delete(tableName, id)`
- `ctx.dangerouslyInsert/Patch/Replace(..., { skip: [...] })`: the same, without the named rules (`RuleName`: `"protectFromCaller" | "lockAfterInsert" | "extensions" | "links" | "uniqueRow" | "uniqueColumn"`)
- the same with `{ skipAllRules: true }`: straight to the inner db, none of the above
- `verify.dryRunInsert/Patch/Replace`: patch and replace first load the stored row (`withIdCheck`), so a wrong-table id or a missing row is an error in the result (`ID_TABLE_MISMATCH_ERROR`, `DOCUMENT_NOT_FOUND_ERROR`). Options other than `skip` throw (`skipAllRules` has no meaning in a dry run, and a typo must not run every rule silently). Then the same pipeline in dry-run mode, which collects every error instead of throwing the first. An extension that throws a `ConvexError` stops it, as `EXTENSION_ERROR` (the checks after it need its data). `dryRunDelete` loads the row too, then runs the delete checks.

Column rules are two lists, `protectFromCaller: { table: [cols] }` and `lockAfterInsert: { table: [cols] }`, and they combine: a column in both is set by an extension on insert and never changes. Protected: callers can't pass it on any write (insert and replace count `undefined` as left out; a patch counts the key). Locked: set on insert; a patch can't touch it, even as `undefined`; a replace carries it over and refuses it from the caller, even unchanged; an extension can't set it on a patch or change it on a replace (compared with `sameConvexValue`). A replace removes a protected column that isn't locked unless an extension writes it. Extensions get copies, never the objects the rules compare against: `{ ...callerData }` on insert and patch, and locked columns carried with `copyConvexValue` on replace (an extension that changed `input.data` in place used to get past `lockAfterInsert`). With only `lockAfterInsert` skipped, `undefined` on a replace removes a locked column only if it isn't also protected. A protected column the schema requires must be in the data after extensions on insert and replace (`requiredProtectedColumns`, read once from the table validator; in a union table only a column every member requires counts), or the write is `COLUMN_RULE_ERROR` with `rule: "protectFromCaller"`: Convex would refuse it too, but its error points at the write, not the extension. It runs with `schemaValidation: false` too, like every rule, and is skipped with `protectFromCaller`. The 2.x `columns` (`value`, `managedByConfigOnly`, `frozen`) is removed: `verifyConfig` throws on it, and its type is a `ConfigError` that says what replaced it.

Uniqueness: `uniqueColumn` takes one-field index names, `uniqueRow` takes indexes with two or more fields (a name, or `{ index, queryExistingWithNullish }`). The checked fields come from the index definition, and a wrong shape throws when `verifyConfig` runs. On insert every matching row conflicts; on patch and replace only the written row (by `_id`) is the same document. There is no `identifiers` option: it was removed in 2.0 because it let duplicates through. A conflict's data always carries `tableName`, `index`, `column`/`columns` and `existingId` (`UniqueColumnConflict` / `UniqueRowConflict`); there is no `onFail` callback. `verify.uniqueColumn` / `verify.uniqueRow` (only when configured) take a reader ctx and partial data, and return `CheckResult` (`{ ok: true }` or `{ ok: false, errors }`), with a wrong-table id as an error in the result.

Verified db: `wrapDb(ctx, { triggers? })` returns `{ ...ctx, db, dangerouslyInsert, dangerouslyPatch, dangerouslyReplace }`. Its `db` runs the pipeline above, writing through the original `ctx.db`. Writes must name the table (id-only forms throw). The escape hatches require their options argument (`parseSkip` throws on none, both, or an unknown rule) and call `this.db` (the outermost `ctx.db`, so Triggers still fire) with a copy of the value marked in a private WeakMap with its skip set (or `'all'`). A wrapper that copies the value drops the mark, so the write goes through every rule instead. The `skipAllRules` overloads take Convex's own input types; the `skip` overloads type the value with only the named column rules lifted. There's no `dangerouslyDelete`. `VerifiedDatabaseWriter` carries uncallable overloads (`this: ConvexCompatibilityOnly`) with Convex's signatures, so a verified ctx is assignable to Convex's `MutationCtx` and to convex-helpers Triggers. `src/__tests__/verifiedFunctions.ts` defines real custom mutations with Triggers for the tests, and `src/__tests__/linksFunctions.ts` the same with links; `convex-helpers` is a devDependency only.

Links (`links: [{ from, to, linkColumn }]`):

- Links only check; they never write a row. A target is checked with `targetExists` (`normalizeId` first, so an id from another table, or not an id, is missing rather than a crash), and a row linking to itself is skipped only in a link from its own table. A write whose link column points at a missing row is `LINK_TARGET_MISSING`; deleting a row that rows still point at is `LINK_DELETE_BLOCKED`. Every link blocks deletes: `onDelete` was removed in 3.0 (`compileLinks` throws on it, and its type is a `ConfigError`), since `"allow"` only meant "don't check": rows meant to outlive their target aren't a link.
- Copies, cascades, `onDelete: { set }` and `maxDependents` were removed on purpose (2026-12-23): writing rows for the user fought batching (a cascade must fit one mutation), Triggers (lock and ordering) and agents' own cleanup code, and an experiment found it no safer than plain code. Cleanup of dependents is the app's code; the link checks it happened. Don't add a feature that writes rows back without the user asking.
- convex-helpers Triggers run after the write, so a trigger can't clean up before the delete check. The docs say to clean up in the mutation.
- `linkTypes.ts` reads columns member by member on union tables (`Cols`, `ColValue`): a column links when it's a `v.id(from)` in every member that has it. A `v.any()` column never links (`IsAny`). `links: undefined` is a type error, and `verify.findBrokenLinks` exists only when `links` is an array. Reject only exactly `undefined`: a broader check empties the editor's `linkColumn` suggestions while the array is being typed.
- Type errors use `ConfigError<"message">`, an object type, because a string message collapses to `never` against the value the user wrote. `const L` in `verifyConfig` must have no default, or suggestions disappear.
- `pnpm benchmark:types` measures 600 and 1,200 tables with a link each, next to Convex alone. CI runs it with `--check`.

Writes on one verified ctx run one at a time (`oneAtATime`), so two unique inserts in a `Promise.all` can't both pass. Reads aren't queued. Extensions get `{ auth, db }` with a read-only `db` (`get`, `query`, `normalizeId`, `system`), so they can't write, and can't deadlock the queue.

Audit: `verify.findViolations(ctx, table, index, { ...paginationOpts, queryExistingWithNullish? })` is on `verify` even with an empty config. It takes any user index, on purpose: the audit runs before the rule exists, and types can't tell which indexes are meant to be unique, so the docs tell agents to audit only those. It calls `.paginate()` once (so once per Convex function) and returns Convex's own `PaginationResult`, with the violations as `page`: each row whose values equal an older row's, with `existingId` the oldest. The cursor is Convex's own, unwrapped. A page after the first looks up the oldest row of its first group (one extra read), so each page stands alone when `usePaginatedQuery` splits or re-runs it. Keep passing `splitCursor` and `pageStatus` through: `SplitRequired` means the page may be incomplete. Missing/`null` values are skipped unless `queryExistingWithNullish` (default: the index's `uniqueRow` entry). It only reports.

Migrations and `schemaValidation: false`: docs only, on purpose (README "Migrations", skill "Migrations"). There is no runtime warning when a schema turns validation off: it would log on every module load and test run for a choice the project made, Convex already documents the trade, and `.staged()` (Convex 1.47) covers the main reason to turn it off. The migrations component writes through the `internalMutation` it's given, with `ctx.db.patch(table, id, value)`, so the verified one from `./functions` works.

Bulk writes: there is no `insertMany`, on purpose. A loop over `ctx.db.insert` in one mutation is already all or nothing and catches duplicates inside the batch, and Convex's own read limit (4,096 index reads per mutation) fails cleanly. The README's "Bulk writes" section has the per-row cost and a tested batch-and-reschedule recipe. Don't add a batch API unless the user asks for one.

Extensions are made with `createExtension(schema, fn)` (or `createExtension(fn)` for any table). `fn` gets `{ ctx: { auth, db }, tableName, operation: "insert" | "patch" | "replace", patchId?, getStoredDocument?, schema, data }` and returns the (possibly transformed) data. On patch, `data` is only the changed fields, by design: what an extension returns is what's written, and a whole row would turn every patch into a rewrite (locked columns refused, every link and unique index re-checked). `getStoredDocument()` (patch and replace) returns the stored row: lazy, cached per write in `runRules`, the already-loaded row on replace, and `DOCUMENT_NOT_FOUND_ERROR` for a missing row. Extensions get a deep-frozen copy (`frozenCopy`), typed `Readonly` one level deep (deeper would make arrays `readonly` and break passing the row to helpers): the rules check a replace's locked columns against the stored row, and before this an extension could edit that row to change a locked column. There's no merged `next()`, on purpose (decided 2027-01-02): it couldn't include later extensions' changes, and merging a patch has to drop keys set to `undefined`. They run in array order. On insert, `data` is typed as the whole document, but protected columns aren't in it until an extension writes them: `createExtension` can't see the config, and the docs say so. Extensions vs Triggers (README "Extensions or Triggers?"): an extension runs before the write and changes only that row; a Trigger runs after and may write other rows.

Use Convex's table-name db APIs (`ctx.db.get(table, id)`, `ctx.db.patch(table, id, value)`); the id-only forms are kept by Convex only for backwards compatibility.

### Type System

The library uses conditional types to modify input types based on configuration:
- `MakeOptional<T, K>` - Makes keys K optional in T
- `WriteInput<S, VC, TN, Op, Skip>` and its `InsertInput` / `PatchInput` / `ReplaceInput` - What each write accepts, from `ProtectedKeysForTable` and `LockedKeysForTable`, minus the rules in `Skip`. Insert leaves protected columns optional; replace leaves protected and locked optional; patch is `Partial`. They distribute over union tables.
- Blocked columns stay in the input type as `ProtectedColumnBlocked` / `LockedColumnBlocked` (object types no value fits), not removed, so forwarded objects and spreads are type errors too. On a union table they're blocked in every member, so a forwarded object can't bring one in through a member that doesn't have it
- With `skip` naming both `"protectFromCaller"` and `"extensions"`, a protected column keeps the schema's own optionality: no extension runs, so the caller must pass a required one
- `ValidateVerifyConfig` checks the config exactly (unknown tables, columns and rule keys are errors), types `extensions`, and turns removed keys (`columns`) into a `ConfigError` that says what replaced them

Every `@ts-expect-error` in `verifyConfig.types.test.ts` must fail for its stated reason: when you add one, remove it once and read the error.

### Testing

Tests use `convex-test` with Vitest in edge-runtime environment. Test schema and modules are in `src/__tests__/`:
- `schema.ts` - Test schema with users, posts (including `orgId` and `updatedAt` for column rules), comments, teams, settings (object, record, array and `v.any()` columns) and events (a union table)
- `linksSchema.ts` - A blog schema for the `links` tests
- `modules.ts` - Module exports for convex-test

Pattern for tests:
```typescript
const t = convexTest(schema, modules);
const { wrapDb } = verifyConfig(schema, { /* rules */ });
await t.run(async (rawCtx) => {
  const ctx = wrapDb(rawCtx);
  await ctx.db.insert("posts", { /* ... */ });
});
```

## Package Exports

One entry point, `convex-verify` (`src/index.ts`; see `package.json` and `tsup.config.ts`): `verifyConfig`, `createExtension` and the types. `convex-verify/core` and `convex-verify/utils` were removed in 3.0, with the plugin-era exports (`isExtension`, `runExtensions`, `ExtensionRecord`, `SchemaExtension`).

## Agent skill

`packages/convex-verify/skills/convex-verify/` is the skill shipped to users' agents: `SKILL.md`, plus guides for a new project, an existing project and upgrading from 1.x or 2.x. It ships in the npm package (`files`), and `skills.sh.json` points `npx skills add natedunn/convex-verify` at it.

When you change the public API, an error code or a behaviour, update the skill and the README in the same change. Every code block in the skill must typecheck against the current package: check new or changed ones in a scratch Convex app linked to the local build.
