export { verifyConfig } from './core/verifyConfig';
export { createExtension } from './core/plugin';

export type {
	Extension,
	ExtensionFn,
	ExtensionContext,
	ExtensionInput,
	ExtensionInputForSchema,
} from './core/plugin';

export type {
	FindViolationsFn,
	FindViolationsOptions,
	FindViolationsResult,
	UniqueViolation,
} from './core/findViolations';

export type { LinkErrorCode, LinkErrorData } from './core/links';
export type { BrokenLink, FindBrokenLinksFn } from './core/linkAudits';

export type {
	// Rules and errors
	RuleName,
	VerifyErrorData,
	ColumnRuleErrorData,
	UniqueColumnConflict,
	UniqueRowConflict,
	UniqueColumnErrorData,
	UniqueRowErrorData,
	IdTableMismatchErrorData,
	DocumentNotFoundErrorData,
	ExtensionErrorData,
	// Checks without a write
	CheckResult,
	DryRunResult,
	DryRunCtx,
	DryRunOptions,
	ReaderCtx,
	UniqueCheckFn,
	DryRunFns,
	VerifyRegistry,
	// Config
	VerifyConfigInput,
	ColumnListConfig,
	UniqueRowConfigOptions,
	UniqueRowConfigEntry,
	UniqueRowConfigData,
	UniqueColumnConfigEntry,
	UniqueColumnConfigData,
	ExtensionCtx,
	// Writes
	InsertInput,
	PatchInput,
	ReplaceInput,
	ProtectedKeysForTable,
	LockedKeysForTable,
	ProtectedColumnBlocked,
	LockedColumnBlocked,
	VerifiedCtx,
	VerifiedDatabaseWriter,
	VerifiedEscapeHatches,
	DangerousWriteOptions,
	SkipRulesOption,
	SkipAllRulesOption,
	TriggersLike,
	DataModelForSchema,
} from './core/types';
