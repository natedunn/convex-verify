# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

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

1. **Transform Phase** - Modifies data before validation (default values, protected-column stripping, custom extensions)
2. **Validate Phase** - Checks data without modifying it (uniqueness constraints)

The main entry point is `verifyConfig()` which creates type-safe `insert`, `patch`, and `dangerouslyPatch` functions.

### Module Structure

The package lives in `packages/convex-verify/`; `apps/tanstack-start-example/` is a demo app.

- **`src/core/`** - Everything the package ships
  - `verifyConfig.ts` - Main factory: returns `insert`, `patch`, `dangerouslyPatch`, `verify`, `config`
  - `builtins.ts` - Built-in verifiers: `defaultValues`, `protectedColumns`, `uniqueRow`, `uniqueColumn`
  - `plugin.ts` - Extension system (`createExtension`, `runExtensions`)
  - `types.ts` - TypeScript types and type extraction helpers

- **`src/utils/`** - Shared utilities
  - `helpers.ts` - Index and column data utilities (reads index fields from the schema)

The test files in `src/configs/`, `src/plugins/` and `src/transforms/` test the built-ins through `verifyConfig`. The old wrapper helpers (`uniqueRowConfig()` etc.) were removed.

### Execution order

- `insert()`: `defaultValues` → custom `extensions` → `uniqueRow` → `uniqueColumn` → `ctx.db.insert`
- `patch()`: protected-column strip → `extensions` → `uniqueRow` → `uniqueColumn` → strip again → `ctx.db.patch(tableName, id, value)`
- `dangerouslyPatch()`: `extensions` → `uniqueRow` → `uniqueColumn` → `ctx.db.patch(tableName, id, value)`

Custom extensions are made with `createExtension(schema, fn)`. `fn` gets `{ ctx, tableName, operation, patchId?, schema, onFail?, data }` and returns the (possibly transformed) data. They run in array order, before the built-in uniqueness checks.

Use Convex's table-name db APIs (`ctx.db.get(table, id)`, `ctx.db.patch(table, id, value)`); the id-only forms are kept by Convex only for backwards compatibility.

### Type System

The library uses conditional types to modify input types based on configuration:
- `MakeOptional<T, K>` - Makes keys K optional in T
- `OptionalKeysForTable<VC, TN>` - Extracts which keys become optional from defaultValues
- `ProtectedKeysForTable<VC, TN>` - Extracts which keys are protected from patching

### Testing

Tests use `convex-test` with Vitest in edge-runtime environment. Test schema and modules are in `src/__tests__/`:
- `schema.ts` - Test schema with users, posts, comments, teams tables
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
