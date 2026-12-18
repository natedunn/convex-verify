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

The main entry point is `verifyConfig()` which creates type-safe `insert`, `patch`, `replace`, `dangerouslyInsert`, `dangerouslyPatch` and `dangerouslyReplace` functions.

Rules throw, they never strip: a column a rule blocks is a `ConvexError` (`COLUMN_RULE_ERROR`) that names the rule and the escape hatch.

### Module Structure

The package lives in `packages/convex-verify/`; `apps/tanstack-start-example/` is a demo app.

- **`src/core/`** - Everything the package ships
  - `verifyConfig.ts` - Main factory: returns `wrapDb`, `insert`, `patch`, `replace`, the three `dangerously*` methods, `verify`, `config`
  - `builtins.ts` - Built-ins: column rules (`applyColumnRules`), `uniqueRow`, `uniqueColumn`
  - `plugin.ts` - Extension system (`createExtension`, `runExtensions`)
  - `verifiedDb.ts` - Runtime pieces of `wrapDb`: the table-name check and the `ctx.dangerously*` escape hatches
  - `types.ts` - TypeScript types and type extraction helpers

- **`src/utils/`** - Shared utilities
  - `helpers.ts` - Index and column data utilities (reads index fields from the schema)

The test files in `src/core/` and `src/plugins/` test the built-ins through `verifyConfig` (`columns.test.ts` covers column rules). The old wrapper helpers (`uniqueRowConfig()` etc.) were removed.

### Execution order

- `insert()`: column rules → custom `extensions` → `uniqueRow` → `uniqueColumn` → `ctx.db.insert`
- `patch()`: column rules → `extensions` → frozen check (an extension can't set a frozen column) → `uniqueRow` → `uniqueColumn` → `ctx.db.patch(tableName, id, value)`
- `replace()`: load the stored doc → column rules (frozen columns carried over) → `extensions` → frozen check (compares values) → `uniqueRow` → `uniqueColumn` → `ctx.db.replace(tableName, id, value)`
- `dangerouslyInsert()` / `dangerouslyPatch()` / `dangerouslyReplace()`: the same, with `managedByConfigOnly` and `frozen` lifted

Column rules (`columns: { table: { column: { value?, managedByConfigOnly?, frozen? } } }`): `insert` fills plain values the caller left out and always writes `managedByConfigOnly` values; `patch` never fills plain values and rewrites `managedByConfigOnly` columns that aren't frozen. `replace` takes insert's input, fills values like insert, rewrites managed columns like patch, and carries frozen columns over from the stored doc (their `value` never runs again). Value functions get a read-only ctx (`auth`, `db.get`/`query`/`normalizeId`/`system`).

Uniqueness: `uniqueColumn` takes one-field index names, `uniqueRow` takes indexes with two or more fields (a name, or `{ index, queryExistingWithNullish }`). The checked fields come from the index definition. On insert every matching row conflicts; on patch only the patched row (by `_id`) is the same document. There is no `identifiers` option: it was removed in 2.0 because it let duplicates through.

Verified db: `wrapDb(ctx)` returns `{ ...ctx, db, dangerouslyInsert, dangerouslyPatch, dangerouslyReplace }`. Its `db` runs the same pipeline as the helpers, writing through the original `ctx.db`; extensions and value functions get a ctx whose `db` is the verified one. Writes must name the table (id-only forms throw). The `ctx.dangerously*` methods call `this.db` (the outermost `ctx.db`, so Triggers still fire) with the value marked in a private WeakSet; the verified db lifts `managedByConfigOnly`/`frozen` only for marked values. `VerifiedDatabaseWriter` carries uncallable overloads (`this: ConvexCompatibilityOnly`) with Convex's signatures, so a verified ctx is assignable to Convex's `MutationCtx` and to convex-helpers Triggers. `src/__tests__/verifiedFunctions.ts` defines real custom mutations with Triggers for the tests; `convex-helpers` is a devDependency only.

Custom extensions are made with `createExtension(schema, fn)`. `fn` gets `{ ctx, tableName, operation: "insert" | "patch" | "replace", patchId?, schema, onFail?, data }` and returns the (possibly transformed) data. They run in array order, before the built-in uniqueness checks.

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
- `modules.ts` - Module exports for convex-test

Pattern for tests:
```typescript
const t = convexTest(schema, modules);
await t.run(async (ctx) => {
  // Use insert/patch from verifyConfig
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
