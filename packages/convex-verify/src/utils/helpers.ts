import {
	DataModelFromSchemaDefinition,
	DocumentByName,
	GenericSchema,
	SchemaDefinition,
	TableNamesInDataModel,
} from "convex/server";

import {
	IndexConfigBaseOptions,
	NormalizedIndexConfig,
	normalizeIndexConfigEntry,
	UniqueColumnConfigData,
	UniqueRowConfigData,
} from "../core/types";

/**
 * Get Table indexes helper
 *
 * Note: this is using an experimental API in convex-js
 * https://github.com/get-convex/convex-js/commit/04c3b44cab54c4d2230cce9312bdff074d54ab04
 */
export const getTableIndexes = <
	S extends SchemaDefinition<GenericSchema, boolean>,
	DataModel extends DataModelFromSchemaDefinition<S>,
	TN extends TableNamesInDataModel<DataModel>,
>(
	schema: S,
	tableName: TN,
) => {
	return schema.tables[tableName][" indexes"]();
};

/**
 * Reads a field by its index path. Index fields can be nested, like
 * `"profile.email"`, so a plain `data[field]` lookup isn't enough.
 */
export const readFieldPath = (data: unknown, path: string): unknown => {
	let value: any = data;
	for (const segment of path.split(".")) {
		if (value === null || typeof value !== "object") {
			return undefined;
		}
		value = value[segment];
	}
	return value;
};

/**
 * The top-level field a path starts with. A patch replaces whole top-level
 * fields, so this is what tells whether a patch touches a nested index field.
 */
export const topLevelField = (path: string) => path.split(".")[0]!;

/**
 * Generate column data from fields and data object
 */
export const constructColumnData = <
	S extends SchemaDefinition<GenericSchema, boolean>,
	DataModel extends DataModelFromSchemaDefinition<S>,
	TN extends TableNamesInDataModel<DataModel>,
	D extends Partial<DocumentByName<DataModel, TN>>,
>(
	fields: string[],
	data: D,
	{
		allowNullishValue = false,
		allOrNothing = true,
	}: {
		allowNullishValue?: boolean;
		allOrNothing?: boolean;
	},
) => {
	const lengthOfFields = fields.length;

	const columnData = fields
		.map((_, index) => {
			const column = fields?.[index];
			const value = readFieldPath(data, column);

			if (
				!column ||
				(!allowNullishValue && (value === undefined || value === null))
			) {
				return;
			}

			return {
				column,
				value,
			};
		})
		.filter((e) => !!e);

	if (allOrNothing && columnData.length !== lengthOfFields) {
		return null;
	}

	return columnData.length > 0 ? columnData : null;
};

/**
 * Construct index data from schema and config.
 * Handles both string shorthand and full object config entries.
 *
 * @returns Array of normalized index configs with resolved field names from schema
 */
export const constructIndexData = <
	S extends SchemaDefinition<GenericSchema, boolean>,
	DataModel extends DataModelFromSchemaDefinition<S>,
	TN extends TableNamesInDataModel<DataModel>,
	Options extends IndexConfigBaseOptions = IndexConfigBaseOptions,
>(
	schema: S,
	tableName: TN,
	indexConfig?: UniqueRowConfigData<DataModel> | UniqueColumnConfigData<DataModel>,
):
	| (NormalizedIndexConfig<Options> & { name: string; fields: string[] })[]
	| undefined => {
	if (!indexConfig) {
		return;
	}

	const tableConfig = indexConfig?.[tableName];
	if (!tableConfig) {
		return;
	}

	return tableConfig.map((entry) => {
		// Normalize the entry (handles both string and object forms)
		const normalized = normalizeIndexConfigEntry<Options>(entry as any);
		const { index, identifiers, ...rest } = normalized;

		const fields = getTableIndexes(schema, tableName).find(
			(i) => i.indexDescriptor == index,
		)?.fields;

		if (!fields) {
			throw new Error(
				`Error in 'constructIndexData()'. No fields found for index: [${index}]`,
			);
		}

		// Create a unique map in case there is any overlap in identifiers
		// Always include '_id' as a fallback identifier
		const identifierMap = new Map<string, string>(
			[...identifiers, "_id"].map((i) => [String(i), String(i)]),
		);

		return {
			name: index,
			fields,
			identifiers: Array.from(identifierMap.values()),
			...rest,
		} as NormalizedIndexConfig<Options> & { name: string; fields: string[] };
	});
};
