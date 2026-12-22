# AGENTS.md

Guidance for coding agents (Claude Code, Codex, Antigravity and others) working on this repository. `CLAUDE.md` imports this file.

## Project Overview

convex-verify is a TypeScript library for type-safe verification and validation of Convex database operations. It provides a plugin-based system to validate, transform, and constrain data during `insert` and `patch` operations on Convex databases.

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

The library uses a **two-phase execution model** for database operations:

1. **Transform Phase** - Modifies data before validation (column rules, custom extensions)
2. **Validate Phase** - Checks data without modifying it (uniqueness constraints)

The main entry point is `verifyConfig()`, which returns `wrapDb`: it wraps a mutation ctx so `ctx.db.insert`, `ctx.db.patch`, `ctx.db.replace` and `ctx.db.delete` run the rules, and adds the escape hatches `ctx.dangerously*` (which take `{ skipAllRules: true }` to skip everything). There are no `insert(ctx, ...)` helpers: they were removed in 2.0 so there is one way to write.

Rules throw, they never strip: a column a rule blocks is a `ConvexError` (`COLUMN_RULE_ERROR`) that names the rule and the escape hatch.

### Module Structure

The package lives in `packages/convex-verify/`; `apps/tanstack-start-example/` is a demo app.

- **`src/core/`** - Everything the package ships
  - `verifyConfig.ts` - Main factory: returns `wrapDb`, `verify`, `config`
  - `builtins.ts` - Built-ins: column rules (`applyColumnRules`), `uniqueRow`, `uniqueColumn`
  - `plugin.ts` - Extension system (`createExtension`, `runExtensions`)
  - `verifiedDb.ts` - Runtime pieces of `wrapDb`: the table-name check and the `ctx.dangerously*` escape hatches
  - `findViolations.ts` - `verify.findViolations`: the read-only, paginated uniqueness audit
  - `links.ts` - `links` at runtime: config checks, filling copies, planning and applying what a change or delete does to linked rows
  - `linkTypes.ts` - The type checks and editor suggestions for `links`
  - `linkAudits.ts` - `verify.findStale`, `verify.findBrokenLinks`, `verify.repairCopies`
  - `types.ts` - TypeScript types and type extraction helpers

- **`src/utils/`** - Shared utilities
  - `helpers.ts` - Index and column data utilities (reads index fields from the schema)

The test files in `src/core/` and `src/plugins/` test the built-ins through `verifyConfig` (`columns.test.ts` covers column rules). The old wrapper helpers (`uniqueRowConfig()` etc.) were removed.

### Execution order

- `ctx.db.insert`: column rules → custom `extensions` → link copies filled → `uniqueRow` → `uniqueColumn` → inner `db.insert`
- `ctx.db.patch`: column rules → `extensions` → frozen check (an extension can't set a frozen column) → link copies filled → `uniqueRow` → `uniqueColumn` → plan linked rows → inner `db.patch(tableName, id, value)` → linked rows
- `ctx.db.replace`: load the stored doc → column rules (frozen columns carried over) → `extensions` → frozen check (compares values) → link copies filled → `uniqueRow` → `uniqueColumn` → plan linked rows → inner `db.replace(tableName, id, value)` → linked rows
- `ctx.db.delete`: plan every link's `onDelete` → inner `db.delete(tableName, id)` → linked rows
- `ctx.dangerouslyInsert()` / `ctx.dangerouslyPatch()` / `ctx.dangerouslyReplace()`: the same, with `managedByConfigOnly` and `frozen` lifted
- the same with `{ skipAllRules: true }`: straight to the inner db, none of the above

Column rules (`columns: { table: { column: { value?, managedByConfigOnly?, frozen? } } }`): `insert` fills plain values the caller left out and always writes `managedByConfigOnly` values; `patch` never fills plain values and rewrites `managedByConfigOnly` columns that aren't frozen. `replace` takes insert's input, fills values like insert, rewrites managed columns like patch, and carries frozen columns over from the stored doc (their `value` never runs again). Value functions get a read-only ctx (`auth`, `db.get`/`query`/`normalizeId`/`system`).

Uniqueness: `uniqueColumn` takes one-field index names, `uniqueRow` takes indexes with two or more fields (a name, or `{ index, queryExistingWithNullish }`). The checked fields come from the index definition. On insert every matching row conflicts; on patch and replace only the written row (by `_id`) is the same document. There is no `identifiers` option: it was removed in 2.0 because it let duplicates through. A conflict's `ConvexError` data carries `tableName`, `index`, `column`/`columns` and `existingId` (`UniqueColumnConflict` / `UniqueRowConflict`); there is no `onFail` callback.

Verified db: `wrapDb(ctx, { triggers? })` returns `{ ...ctx, db, dangerouslyInsert, dangerouslyPatch, dangerouslyReplace }`. Its `db` runs the pipeline above, writing through the original `ctx.db`; extensions and value functions get a ctx whose `db` is the verified one. Writes must name the table (id-only forms throw). The escape hatches call `this.db` (the outermost `ctx.db`, so Triggers still fire) with a copy of the value marked in one of two private WeakSets; the verified db lifts `managedByConfigOnly`/`frozen` for a `dangerously` mark and writes straight through for a `skipAllRules` mark. The `skipAllRules` overloads take Convex's own input types. A wrapper that copies the value drops the mark, so the write goes through the rules instead. `VerifiedDatabaseWriter` carries uncallable overloads (`this: ConvexCompatibilityOnly`) with Convex's signatures, so a verified ctx is assignable to Convex's `MutationCtx` and to convex-helpers Triggers. `src/__tests__/verifiedFunctions.ts` defines real custom mutations with Triggers for the tests, and `src/__tests__/linksFunctions.ts` the same with links; `convex-helpers` is a devDependency only.

Links (`links: [{ from, to, linkColumn, copy?, onDelete, maxDependents? }]`):

- Everything is planned before anything is written (`planChange`, `planDelete`), so a refused change leaves nothing behind even when the caller catches the error. Keep it that way.
- Copy writes skip the `to` table's rules on purpose (the row wasn't edited). They carry a mark (`markedCopyWrite`, like the escape hatches) so the verified db lets them through.
- Clearing a link empties all its copies. `onDelete: { set }` must list every copy (a type error and a `LINK_CONFIG_ERROR` otherwise), with `undefined` to empty one, so nothing is kept or emptied without the config saying so. The audits rely on that: a copy on an empty link must be empty or its `set` value. Keeping data after a delete is a normal column or deactivating instead, never a copy.
- Triggers hold a lock while they run a write, so linked rows can't be written through them from inside it: that deadlocks. `wrapDb(ctx, { triggers })` registers a trigger on every `from` table that applies the plan once the lock is free. Other triggers can run in between, so it reads the planned rows again first (`refresh`).
- `repairCopies` returns nothing: the migrations component patches the row with whatever `migrateOne` returns.
- Type errors use `ConfigError<"message">`, an object type, because a string message collapses to `never` against the value the user wrote. `const L` in `verifyConfig` must have no default, or suggestions disappear.
- Look a link up with `Lookup<LinksByTable<L>, T>`, never `keyof LinksByTable<L>`: TypeScript recomputes `keyof` per use for a map that renames its keys, which made 600 links hit its instantiation limit. `pnpm benchmark:types` measures 600 and 1,200 tables next to Convex alone. CI runs it with `--check`.

Writes on one verified ctx run one at a time (`oneAtATime`), so two unique inserts in a `Promise.all` can't both pass. The db that extensions get is a separate one without the queue: an extension runs inside a write, so waiting would deadlock.

Audit: `verify.findViolations(ctx, table, index, { ...paginationOpts, queryExistingWithNullish? })` is on `verify` even with an empty config. It takes any user index, on purpose: the audit runs before the rule exists, and types can't tell which indexes are meant to be unique, so the docs tell agents to audit only those. It calls `.paginate()` once (so once per Convex function) and returns Convex's own `PaginationResult`, with the violations as `page`: each row whose values equal an older row's, with `existingId` the oldest. The cursor is Convex's own, unwrapped. A page after the first looks up the oldest row of its first group (one extra read), so each page stands alone when `usePaginatedQuery` splits or re-runs it. Keep passing `splitCursor` and `pageStatus` through: `SplitRequired` means the page may be incomplete. Missing/`null` values are skipped unless `queryExistingWithNullish` (default: the index's `uniqueRow` entry). It only reports.

Migrations and `schemaValidation: false`: docs only, on purpose (README "Migrations", skill "Migrations"). There is no runtime warning when a schema turns validation off: it would log on every module load and test run for a choice the project made, Convex already documents the trade, and `.staged()` (Convex 1.47) covers the main reason to turn it off. The migrations component writes through the `internalMutation` it's given, with `ctx.db.patch(table, id, value)`, so the verified one from `./functions` works.

Bulk writes: there is no `insertMany`, on purpose. A loop over `ctx.db.insert` in one mutation is already all or nothing and catches duplicates inside the batch, and Convex's own read limit (4,096 index reads per mutation) fails cleanly. The README's "Bulk writes" section has the per-row cost and a tested batch-and-reschedule recipe. Don't add a batch API unless the user asks for one.

Custom extensions are made with `createExtension(schema, fn)`. `fn` gets `{ ctx, tableName, operation: "insert" | "patch" | "replace", patchId?, schema, data }` and returns the (possibly transformed) data. They run in array order, before the built-in uniqueness checks.

Use Convex's table-name db APIs (`ctx.db.get(table, id)`, `ctx.db.patch(table, id, value)`); the id-only forms are kept by Convex only for backwards compatibility.

### Type System

The library uses conditional types to modify input types based on configuration:
- `MakeOptional<T, K>` - Makes keys K optional in T
- `InsertInput` / `PatchInput` / `ReplaceInput` and their `Dangerous*` versions - What each write accepts, from `ValueKeysForTable`, `ManagedKeysForTable` and `FrozenKeysForTable`. They distribute over union tables.
- Blocked columns stay in the input type as `ManagedColumnBlocked` / `FrozenColumnBlocked` (object types no value fits), not removed, so forwarded objects and spreads are type errors too
- `ValidateVerifyConfig` checks the config exactly (unknown tables, columns and rule keys are errors) and types `extensions`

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

The package exports from these entry points (see `package.json` and `tsup.config.ts`):
- `convex-verify` - All exports
- `convex-verify/core` - `verifyConfig`, extensions and types
- `convex-verify/utils` - Utilities

## Agent skill

`packages/convex-verify/skills/convex-verify/` is the skill shipped to users' agents: `SKILL.md`, plus guides for a new project, an existing project and upgrading from 1.x. It ships in the npm package (`files`), and `skills.sh.json` points `npx skills add natedunn/convex-verify` at it.

When you change the public API, an error code or a behaviour, update the skill and the README in the same change. Every code block in the skill must typecheck against the current package: check new or changed ones in a scratch Convex app linked to the local build.
