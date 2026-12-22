// Main verifyConfig function
export { verifyConfig } from './verifyConfig';

// Extension system
import {
	createExtension as createExtensionImpl,
	isExtension as isExtensionImpl,
	runExtensions as runExtensionsImpl,
} from './plugin';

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
} from './plugin';

export type {
	FindViolationsFn,
	FindViolationsOptions,
	FindViolationsResult,
	UniqueViolation,
} from './findViolations';

export type { LinkErrorCode, LinkErrorData } from './links';
export type { BrokenLink, StaleCopy } from './linkAudits';
export type { CopyKeysForTable, LinkedTables } from './linkTypes';

// All types
export type {
	// Utility types
	Prettify,
	MakeOptional,
	// Base types
	BaseConfigReturn,
	// Uniqueness error data
	UniqueColumnConflict,
	UniqueRowConflict,
	UniqueColumnErrorData,
	UniqueRowErrorData,
	// Config data types
	DMGeneric,
	DataModelForSchema,
	MutationCtxForSchema,
	ColumnValueCtx,
	ColumnValue,
	ColumnRule,
	ColumnsConfigData,
	// Index-based config types
	IndexConfigEntry,
	NormalizedIndexConfig,
	SystemIndexName,
	UserIndexName,
	SingleFieldIndexName,
	MultiFieldIndexName,
	// UniqueRow types
	UniqueRowConfigOptions,
	UniqueRowConfigEntry,
	UniqueRowConfigData,
	// UniqueColumn types
	UniqueColumnConfigEntry,
	UniqueColumnConfigData,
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
	VerifyInsertInput,
	VerifyPatchInput,
	ColumnsVerifyFn,
	ExtensionStyleVerifyFn,
	BuiltinConfigKey,
	VerifyRegistry,
	ConfigRegistry,
} from './types';

// Utility function
export { normalizeIndexConfigEntry } from './types';
