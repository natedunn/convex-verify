import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { describe, expect, it } from "vitest";

import { modules } from "../__tests__/modules";
import schema from "../__tests__/schema";
import type { FindViolationsOptions, UniqueViolation } from "./findViolations";
import { verifyConfig } from "./verifyConfig";

const setup = () => convexTest(schema, modules);

type Verify = ReturnType<typeof verifyConfig<any, typeof schema, {}>>["verify"];

/** Reads every page with `numItems` rows per call and returns all violations. */
const allViolations = async (
	t: ReturnType<typeof setup>,
	verify: Verify,
	tableName: "users" | "posts" | "teams",
	index: string,
	numItems: number,
	options: Omit<FindViolationsOptions, "cursor" | "numItems"> = {},
) => {
	const violations: UniqueViolation[] = [];
	let cursor: string | null = null;
	let calls = 0;
	for (;;) {
		const page = await t.run((ctx) =>
			verify.findViolations(ctx, tableName, index as never, { cursor, numItems, ...options }),
		);
		violations.push(...page.violations);
		calls++;
		if (page.isDone) return { violations, calls };
		cursor = page.continueCursor;
	}
};

const insertUsers = (t: ReturnType<typeof setup>, emails: string[]) =>
	t.run(async (ctx) => {
		const ids = [];
		for (const [i, email] of emails.entries()) {
			ids.push(await ctx.db.insert("users", { email, username: `user${i}` }));
		}
		return ids;
	});

describe("verify.findViolations", () => {
	it("lists every row that repeats an older row's value, pointing at the oldest", async () => {
		const t = setup();
		const { verify } = verifyConfig(schema, { uniqueColumn: { users: ["by_email"] } });
		const [a1, , a2, a3] = await insertUsers(t, ["a@x.com", "b@x.com", "a@x.com", "a@x.com", "c@x.com"]);

		const page = await t.run((ctx) =>
			verify.findViolations(ctx, "users", "by_email", { cursor: null, numItems: 100 }),
		);

		expect(page.isDone).toBe(true);
		expect(page.violations).toEqual([
			{ id: a2, existingId: a1, values: { email: "a@x.com" } },
			{ id: a3, existingId: a1, values: { email: "a@x.com" } },
		]);
	});

	it("finds nothing in clean data", async () => {
		const t = setup();
		const { verify } = verifyConfig(schema, {});
		await insertUsers(t, ["a@x.com", "b@x.com"]);
		const { violations } = await allViolations(t, verify, "users", "by_email", 100);
		expect(violations).toEqual([]);
	});

	it("reports a group split across pages once per duplicate, against the same oldest row", async () => {
		const t = setup();
		const { verify } = verifyConfig(schema, {});
		const [a1, a2, b1, a3, b2] = await insertUsers(t, ["a@x.com", "a@x.com", "b@x.com", "a@x.com", "b@x.com"]);

		const expected = [
			{ id: a2, existingId: a1, values: { email: "a@x.com" } },
			{ id: a3, existingId: a1, values: { email: "a@x.com" } },
			{ id: b2, existingId: b1, values: { email: "b@x.com" } },
		];
		for (const numItems of [1, 2, 3]) {
			const { violations, calls } = await allViolations(t, verify, "users", "by_email", numItems);
			expect(violations).toEqual(expected);
			expect(calls).toBeGreaterThan(1);
		}
	});

	it("works on any index of the table, configured or not", async () => {
		const t = setup();
		const { verify } = verifyConfig(schema, {});
		const [first, second] = await t.run(async (ctx) => [
			await ctx.db.insert("users", { email: "a@x.com", username: "sam" }),
			await ctx.db.insert("users", { email: "b@x.com", username: "sam" }),
		]);
		const { violations } = await allViolations(t, verify, "users", "by_username", 100);
		expect(violations).toEqual([{ id: second, existingId: first, values: { username: "sam" } }]);
	});

	it("compares every field of a multi-field index", async () => {
		const t = setup();
		const { verify } = verifyConfig(schema, { uniqueRow: { posts: ["by_author_slug"] } });
		const [first, , , dup] = await t.run(async (ctx) => [
			await ctx.db.insert("posts", { authorId: "ann", slug: "hello", title: "1" }),
			await ctx.db.insert("posts", { authorId: "ann", slug: "other", title: "2" }),
			await ctx.db.insert("posts", { authorId: "bob", slug: "hello", title: "3" }),
			await ctx.db.insert("posts", { authorId: "ann", slug: "hello", title: "4" }),
		]);
		const { violations } = await allViolations(t, verify, "posts", "by_author_slug", 100);
		expect(violations).toEqual([
			{ id: dup, existingId: first, values: { authorId: "ann", slug: "hello" } },
		]);
	});

	it("reads nested index fields by their path", async () => {
		const t = setup();
		const { verify } = verifyConfig(schema, {});
		const [first, second] = await t.run(async (ctx) => [
			await ctx.db.insert("users", { email: "a@x.com", username: "a", profile: { handle: "sam" } }),
			await ctx.db.insert("users", { email: "b@x.com", username: "b", profile: { handle: "sam" } }),
		]);
		const { violations } = await allViolations(t, verify, "users", "by_profile_handle", 100);
		expect(violations).toEqual([
			{ id: second, existingId: first, values: { "profile.handle": "sam" } },
		]);
	});

	describe("missing and null values", () => {
		const insertTeams = (t: ReturnType<typeof setup>) =>
			t.run(async (ctx) => [
				await ctx.db.insert("teams", { orgId: "o1" }),
				await ctx.db.insert("teams", { orgId: "o1" }),
				await ctx.db.insert("teams", { orgId: "o1", name: "red" }),
				await ctx.db.insert("teams", { orgId: "o1", name: "red" }),
			]);

		it("skips rows with a missing field by default, like the rule", async () => {
			const t = setup();
			const { verify } = verifyConfig(schema, {});
			const [, , red1, red2] = await insertTeams(t);
			const { violations } = await allViolations(t, verify, "teams", "by_org_name", 1);
			expect(violations).toEqual([
				{ id: red2, existingId: red1, values: { orgId: "o1", name: "red" } },
			]);
		});

		it("compares them with queryExistingWithNullish, leaving the missing field out of values", async () => {
			const t = setup();
			const { verify } = verifyConfig(schema, {});
			const [none1, none2, red1, red2] = await insertTeams(t);
			const { violations } = await allViolations(t, verify, "teams", "by_org_name", 100, {
				queryExistingWithNullish: true,
			});
			expect(violations).toEqual([
				{ id: none2, existingId: none1, values: { orgId: "o1" } },
				{ id: red2, existingId: red1, values: { orgId: "o1", name: "red" } },
			]);
		});

		it("defaults to the index's uniqueRow setting, and an explicit option wins", async () => {
			const t = setup();
			const { verify } = verifyConfig(schema, {
				uniqueRow: { teams: [{ index: "by_org_name", queryExistingWithNullish: true }] },
			});
			await insertTeams(t);
			expect((await allViolations(t, verify, "teams", "by_org_name", 100)).violations).toHaveLength(2);
			expect(
				(await allViolations(t, verify, "teams", "by_org_name", 100, { queryExistingWithNullish: false }))
					.violations,
			).toHaveLength(1);
		});
	});

	it("refuses a cursor it didn't make", async () => {
		const t = setup();
		const { verify } = verifyConfig(schema, {});
		await expect(
			t.run((ctx) => verify.findViolations(ctx, "users", "by_email", { cursor: "nope", numItems: 10 })),
		).rejects.toThrow(/did not come from findViolations/);
	});

	it("refuses an index the schema doesn't have", async () => {
		const t = setup();
		const { verify } = verifyConfig(schema, {});
		await expect(
			t.run((ctx) => verify.findViolations(ctx, "users", "by_nothing" as never, { cursor: null, numItems: 10 })),
		).rejects.toThrow(/has no index \[by_nothing\]/);
	});

	describe("in a Convex query", () => {
		const emailViolations = makeFunctionReference<"query">("auditFunctions:emailViolations");

		it("takes Convex's paginationOpts and returns a serializable page", async () => {
			const t = setup();
			const [a1, a2] = await insertUsers(t, ["a@x.com", "a@x.com", "b@x.com"]);

			const first = await t.query(emailViolations, { paginationOpts: { cursor: null, numItems: 1 } });
			expect(first.violations).toEqual([]);
			expect(first.isDone).toBe(false);

			const second = await t.query(emailViolations, {
				paginationOpts: { cursor: first.continueCursor, numItems: 1 },
			});
			expect(second.violations).toEqual([{ id: a2, existingId: a1, values: { email: "a@x.com" } }]);
		});

		it("can only be called once per function, like .paginate()", async () => {
			const t = setup();
			await expect(
				t.query(makeFunctionReference<"query">("auditFunctions:twoAuditsInOneQuery"), {}),
			).rejects.toThrow(/Only a single paginated query/);
		});
	});
});
