export {
	getTableIndexes,
	constructColumnData,
	constructIndexData,
	readFieldPath,
	topLevelField,
} from './helpers';

// Re-export types from core for convenience
export { normalizeIndexConfigEntry } from '../core/types';
export type {
	NormalizedIndexConfig,
	IndexConfigEntry,
} from '../core/types';
