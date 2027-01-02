import { createExtension, verifyConfig } from "convex-verify";
import schema from "./schema";

const normalizeText = (value: string) => value.trim().toLowerCase();

export const normalizeEmail = createExtension(schema, (input) => {
	// Type narrowing to uniqueEmailUsers table
	if (input.tableName === "uniqueEmailUsers") {
		// Type narrowing to patch operation
		if (input.operation === "patch") {
			return {
				...input.data,
				...(input.data.email !== undefined && {
					email: normalizeText(input.data.email),
				}),
			};
		}

		// Type narrowed to insert operation
		return {
			...input.data,
			email: normalizeText(input.data.email),
		};
	}
	return input.data;
});

export const normalizeSlugs = createExtension(schema, (input) => {
	if (input.tableName === "uniquePairEntries") {
		if (input.operation === "patch") {
			return {
				...input.data,
				...(input.data.slug !== undefined && {
					slug: normalizeText(input.data.slug),
				}),
				...(input.data.teamSlug !== undefined && {
					teamSlug: normalizeText(input.data.teamSlug),
				}),
			};
		}

		return {
			...input.data,
			slug: normalizeText(input.data.slug),
			teamSlug: normalizeText(input.data.teamSlug),
		};
	}

	return input.data;
});

// The one place convex-verify writes data: an extension. New users and profiles
// start as "pending", stamped with the time they were created.
export const stampNewRows = createExtension(schema, async (input) => {
	if (input.tableName !== "users" && input.tableName !== "defaultProfiles") return input.data;
	if (input.operation === "insert") {
		return { ...input.data, status: "pending", createdAt: Date.now() };
	}
	// A replace removes a protected column unless an extension writes it, and
	// status is required, so keep the stored one. createdAt is locked, so the
	// replace already carries it over.
	if (input.operation === "replace") {
		const current = await input.ctx.db.get(input.tableName, input.patchId);
		return { ...input.data, status: current?.status ?? "pending" };
	}
	return input.data;
});

export const { wrapDb, verify } = verifyConfig(
	schema,
	{
		extensions: [normalizeEmail, normalizeSlugs, stampNewRows],
		// Callers can't pass these: stampNewRows writes them.
		protectFromCaller: {
			users: ["status", "createdAt"],
			defaultProfiles: ["status", "createdAt"],
		},
		// Set on insert, then nobody changes them, extensions included.
		lockAfterInsert: {
			users: ["createdAt"],
			defaultProfiles: ["createdAt"],
			protectedDocs: ["ownerId"],
		},
		uniqueColumn: {
			users: ["by_email"],
			uniqueEmailUsers: ["by_email"],
		},
		uniqueRow: {
			uniquePairEntries: ["by_team_slug"],
		},
	},
);
