// =============================================================================
// Core
// =============================================================================

export { verifyConfig } from './core';
import {
	createExtension as createExtensionImpl,
	isExtension as isExtensionImpl,
	runExtensions as runExtensionsImpl,
} from './core';

export const createExtension = createExtensionImpl;
export const isExtension = isExtensionImpl;
export const runExtensions = runExtensionsImpl;
export type {
	ExtensionContext,
	ExtensionInput,
	ExtensionInputForSchema,
	Extension,
	ExtensionRecord,
	SchemaExtension,
} from './core';
export type {
	// Utility types
	Prettify,
	MakeOptional,
	// Data model helpers
	DataModelForSchema,
	MutationCtxForSchema,
	// Uniqueness error data
	UniqueColumnConflict,
	UniqueRowConflict,
	UniqueColumnErrorData,
	UniqueRowErrorData,
	// Uniqueness audit
	FindViolationsFn,
	FindViolationsOptions,
	FindViolationsResult,
	UniqueViolation,
	// Links
	BrokenLink,
	StaleCopy,
	LinkErrorCode,
	LinkErrorData,
	CopyKeysForTable,
	LinkedTables,
	// Config data types
	ColumnValueCtx,
	ColumnValue,
	ColumnRule,
	ColumnsConfigData,
	// VerifyConfig types
	VerifyConfigInput,
	// Type extraction helpers
	HasKey,
	ColumnRulesForTable,
	ValueKeysForTable,
	ManagedKeysForTable,
	FrozenKeysForTable,
	InsertInput,
	PatchInput,
	DangerousInsertInput,
	DangerousPatchInput,
	ReplaceInput,
	DangerousReplaceInput,
	VerifiedCtx,
	VerifiedDatabaseWriter,
	VerifiedEscapeHatches,
	DangerousWriteOptions,
	ManagedColumnBlocked,
	FrozenColumnBlocked,
	CopyColumnBlocked,
	TriggersLike,
	// Direct verify types
	VerifyInsertInput,
	VerifyPatchInput,
	ColumnsVerifyFn,
	ExtensionStyleVerifyFn,
	BuiltinConfigKey,
	VerifyRegistry,
	ConfigRegistry,
} from './core';
export type {
	UniqueRowConfigData,
	UniqueRowConfigEntry,
	UniqueRowConfigOptions,
	UniqueColumnConfigData,
	UniqueColumnConfigEntry,
	SystemIndexName,
	UserIndexName,
	SingleFieldIndexName,
	MultiFieldIndexName,
} from './core';

// =============================================================================
// Utils
// =============================================================================

export { getTableIndexes, constructColumnData, constructIndexData } from './utils';
export { normalizeIndexConfigEntry } from './utils';
export type { NormalizedIndexConfig, IndexConfigEntry } from './utils';
