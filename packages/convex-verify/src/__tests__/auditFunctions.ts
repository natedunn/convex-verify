/**
 * A real Convex query for the findViolations tests, written as the README
 * shows it: one call per function, with Convex's own pagination args.
 */
import {
	type DataModelFromSchemaDefinition,
	paginationOptsValidator,
	type QueryBuilder,
	queryGeneric,
} from "convex/server";

import { verifyConfig } from "../core/verifyConfig";
import schema from "./schema";

type DataModel = DataModelFromSchemaDefinition<typeof schema>;
const query = queryGeneric as QueryBuilder<DataModel, "public">;

const { verify } = verifyConfig(schema, { uniqueColumn: { users: ["by_email"] } });

export const emailViolations = query({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, { paginationOpts }) =>
		verify.findViolations(ctx, "users", "by_email", paginationOpts),
});

/** Calls findViolations twice in one function, which Convex refuses. */
export const twoAuditsInOneQuery = query({
	args: {},
	handler: async (ctx) => {
		await verify.findViolations(ctx, "users", "by_email", { cursor: null, numItems: 10 });
		return verify.findViolations(ctx, "users", "by_username", { cursor: null, numItems: 10 });
	},
});
