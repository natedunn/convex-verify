import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import type { GenericId } from "convex/values";
import { describe, expect, it } from "vitest";

import schema from "../__tests__/linksSchema";
import { modules } from "../__tests__/modules";
import { createExtension } from "./plugin";
import { verifyConfig } from "./verifyConfig";

const setup = () => convexTest(schema, modules);
type T = ReturnType<typeof setup>;

const throwsWith = (code: string, message: RegExp) =>
	expect.objectContaining({
		data: expect.objectContaining({ code, message: expect.stringMatching(message) }),
	});

const blog = verifyConfig(schema, {
	links: [
		{ from: "profiles", to: "orgs", linkColumn: "ownerProfileId" },
		{ from: "profiles", to: "posts", linkColumn: "authorProfileId" },
		{ from: "profiles", to: "comments", linkColumn: "authorProfileId" },
		{ from: "posts", to: "comments", linkColumn: "postId" },
		{ from: "comments", to: "comments", linkColumn: "parentCommentId" },
		{ from: "profiles", to: "drafts", linkColumn: "editorId" },
	],
});

/** Nate and Alice, a post each, comments across both, and a history row (postHistory has no link). */
const seed = (t: T) =>
	t.run(async (raw) => {
		const { db } = blog.wrapDb(raw);
		const nate = await db.insert("profiles", { username: "nate" });
		const alice = await db.insert("profiles", { username: "alice" });
		const natesPost = await db.insert("posts", { title: "N", slug: "n", authorProfileId: nate });
		const alicesPost = await db.insert("posts", { title: "A", slug: "a", authorProfileId: alice });
		const thread = await db.insert("comments", { postId: alicesPost, authorProfileId: nate, text: "nate's" });
		const reply = await db.insert("comments", { postId: alicesPost, authorProfileId: alice, text: "reply", parentCommentId: thread });
		await db.insert("postHistory", { postId: natesPost, note: "created" });
		return { nate, alice, natesPost, alicesPost, thread, reply };
	});

/** An id of `table` that points at nothing. */
const goneId = <TN extends "profiles" | "posts">(t: T, table: TN, doc: any) =>
	t.run(async (raw) => {
		const id = await raw.db.insert(table, doc);
		await raw.db.delete(table, id);
		return id as GenericId<TN>;
	});

const all = (t: T, table: "posts" | "comments" | "profiles" | "postHistory" | "log") =>
	t.run((ctx) => ctx.db.query(table).collect()) as Promise<Record<string, any>[]>;

const missing = (column: string, from: string) =>
	throwsWith("LINK_TARGET_MISSING", new RegExp(`\\.${column} points at a row in ${from} that doesn't exist`));

describe("links: targets must exist", () => {
	it("refuses a link to a row that doesn't exist, on insert, patch and replace", async () => {
		const t = setup();
		const { natesPost } = await seed(t);
		const gone = await goneId(t, "profiles", { username: "gone" });
		const refused = missing("authorProfileId", "profiles");
		await t.run(async (raw) => {
			const { db } = blog.wrapDb(raw);
			await expect(db.insert("posts", { title: "x", slug: "x", authorProfileId: gone })).rejects.toThrow(refused);
			await expect(db.patch("posts", natesPost, { authorProfileId: gone })).rejects.toThrow(refused);
			await expect(db.replace("posts", natesPost, { title: "x", slug: "x", authorProfileId: gone })).rejects.toThrow(refused);
		});
		expect((await all(t, "posts")).map((p) => p.title)).toEqual(["N", "A"]);
	});

	it("accepts an empty or null link, and a row that links to itself", async () => {
		const t = setup();
		const { alicesPost, thread } = await seed(t);
		await t.run(async (raw) => {
			const { db } = blog.wrapDb(raw);
			await db.insert("posts", { title: "x", slug: "x" });
			await db.insert("drafts", { editorId: null });
			await db.patch("comments", thread, { parentCommentId: thread });
			await db.replace("comments", thread, { postId: alicesPost, text: "self", parentCommentId: thread });
		});
	});

	it("checks a patch only for the link columns it sets", async () => {
		const t = setup();
		const { natesPost, nate } = await seed(t);
		// The dashboard deleted Nate without his post: the post's other columns can still change.
		await t.run((raw) => raw.db.delete("profiles", nate));
		await t.run(async (raw) => {
			const { db } = blog.wrapDb(raw);
			await db.patch("posts", natesPost, { title: "still mine" });
			await expect(db.patch("posts", natesPost, { authorProfileId: nate })).rejects.toThrow(missing("authorProfileId", "profiles"));
		});
	});

	it("checks every link column on replace", async () => {
		const t = setup();
		const { nate } = await seed(t);
		await t.run(async (raw) => {
			const post = await raw.db.insert("posts", { title: "P", slug: "p", authorProfileId: nate });
			await raw.db.delete("profiles", nate);
			await expect(blog.wrapDb(raw).db.replace("posts", post, { title: "P2", slug: "p", authorProfileId: nate })).rejects.toThrow(
				missing("authorProfileId", "profiles"),
			);
		});
	});

	it('checks the escape hatches and what extensions return; skip: ["links"] and skipAllRules skip it', async () => {
		const t = setup();
		const gone = await goneId(t, "profiles", { username: "gone" });
		const refused = missing("authorProfileId", "profiles");
		const { wrapDb } = verifyConfig(schema, {
			links: [{ from: "profiles", to: "posts", linkColumn: "authorProfileId" }],
			extensions: [createExtension(schema, ({ tableName, data }) => (tableName === "posts" ? { ...data, authorProfileId: gone } : data))],
		});
		await t.run(async (raw) => {
			await expect(
				blog.wrapDb(raw).dangerouslyInsert("posts", { title: "x", slug: "x", authorProfileId: gone }, { skip: ["uniqueRow"] }),
			).rejects.toThrow(refused);
			await expect(wrapDb(raw).db.insert("posts", { title: "x", slug: "x" })).rejects.toThrow(refused);
			await blog.wrapDb(raw).dangerouslyInsert("posts", { title: "skip", slug: "skip", authorProfileId: gone }, { skip: ["links"] });
			await blog.wrapDb(raw).dangerouslyInsert("posts", { title: "raw", slug: "raw", authorProfileId: gone }, { skipAllRules: true });
		});
		expect((await all(t, "posts")).map((p) => p.title)).toEqual(["skip", "raw"]);
	});
});

describe("links: deletes", () => {
	it("refuses the delete while rows point at it, says how many, and deletes nothing", async () => {
		const t = setup();
		const { alicesPost } = await seed(t);
		await t.run(async (raw) => {
			await expect(blog.wrapDb(raw).db.delete("posts", alicesPost)).rejects.toThrow(
				throwsWith("LINK_DELETE_BLOCKED", /^Can't delete posts .+: 2 rows in comments still point at it \(via postId\)\. Delete or relink them first\. Nothing was deleted\./),
			);
		});
		expect(await all(t, "posts")).toHaveLength(2);
		expect(await all(t, "comments")).toHaveLength(2);
	});

	it("goes through once the app has removed what points at it", async () => {
		const t = setup();
		const { alicesPost, thread, reply } = await seed(t);
		await t.run(async (raw) => {
			const { db } = blog.wrapDb(raw);
			await expect(db.delete("comments", thread)).rejects.toThrow(throwsWith("LINK_DELETE_BLOCKED", /1 row in comments .*via parentCommentId/));
			await db.delete("comments", reply);
			await db.delete("comments", thread);
			await db.delete("posts", alicesPost);
		});
		expect((await all(t, "posts")).map((p) => p.title)).toEqual(["N"]);
	});

	it("a row that points at itself doesn't block its own delete", async () => {
		const t = setup();
		const { thread, reply } = await seed(t);
		await t.run(async (raw) => {
			const { db } = blog.wrapDb(raw);
			await db.delete("comments", reply);
			await db.patch("comments", thread, { parentCommentId: thread });
			await db.delete("comments", thread);
		});
	});

	it('says "more than 100" without counting every row', async () => {
		const t = setup();
		const { natesPost } = await seed(t);
		await t.run(async (raw) => {
			for (let i = 0; i < 150; i++) await raw.db.insert("comments", { postId: natesPost, text: `${i}` });
			await expect(blog.wrapDb(raw).db.delete("posts", natesPost)).rejects.toThrow(
				throwsWith("LINK_DELETE_BLOCKED", /more than 100 rows in comments/),
			);
		});
	});

	it("doesn't check a column without a link: postHistory outlives its post", async () => {
		const t = setup();
		const { natesPost } = await seed(t);
		await t.run((raw) => blog.wrapDb(raw).db.delete("posts", natesPost));
		expect(await all(t, "postHistory")).toEqual([expect.objectContaining({ postId: natesPost, note: "created" })]);
	});

	it("verify.dryRunDelete says whether the delete would pass, without deleting", async () => {
		const t = setup();
		const { alicesPost, natesPost, reply } = await seed(t);
		await t.run(async (raw) => {
			expect(await blog.verify.dryRunDelete(raw, "posts", alicesPost)).toEqual({
				ok: false,
				errors: [expect.objectContaining({ code: "LINK_DELETE_BLOCKED", link: { from: "posts", to: "comments", linkColumn: "postId" } })],
			});
			expect(await blog.verify.dryRunDelete(raw, "comments", reply)).toEqual({ ok: true });
			expect(await blog.verify.dryRunDelete(raw, "posts", reply as any)).toEqual({
				ok: false,
				errors: [expect.objectContaining({ code: "ID_TABLE_MISMATCH_ERROR" })],
			});
			expect(await blog.verify.dryRunDelete(raw, "posts", natesPost)).toEqual({ ok: true });
		});
		expect(await all(t, "posts")).toHaveLength(2);
	});

	it("never writes another row", async () => {
		const t = setup();
		const { alicesPost } = await seed(t);
		const before = await all(t, "comments");
		await t.run(async (raw) => {
			await expect(blog.wrapDb(raw).db.delete("posts", alicesPost)).rejects.toThrow();
		});
		expect(await all(t, "comments")).toEqual(before);
	});
});

describe("links: Triggers", () => {
	const fn = {
		seed: makeFunctionReference<"mutation", Record<string, never>, { profileId: GenericId<"profiles">; postId: GenericId<"posts"> }>("linksFunctions:seed"),
		deletePost: makeFunctionReference<"mutation">("linksFunctions:deletePost"),
		deletePostOnly: makeFunctionReference<"mutation">("linksFunctions:deletePostOnly"),
		comment: makeFunctionReference<"mutation">("linksFunctions:comment"),
	};

	it("fires them for writes that pass the checks", async () => {
		const t = setup();
		const { postId } = await t.mutation(fn.seed, {});
		await t.mutation(fn.deletePost, { id: postId });
		expect((await all(t, "log")).map((row) => row.entry)).toEqual(["post A insert", "post A delete"]);
		expect(await all(t, "postHistory")).toHaveLength(1); // no link
	});

	it("refuses a blocked delete, and the mutation writes nothing", async () => {
		const t = setup();
		const { postId } = await t.mutation(fn.seed, {});
		await expect(t.mutation(fn.deletePostOnly, { id: postId })).rejects.toThrow(/LINK_DELETE_BLOCKED|still point at it/);
		expect(await all(t, "posts")).toHaveLength(1);
	});

	it("checks a delete made inside a trigger", async () => {
		const t = setup();
		const { postId } = await t.mutation(fn.seed, {});
		await expect(t.mutation(fn.comment, { postId, text: "delete my post" })).rejects.toThrow(/still point at it/);
		expect(await all(t, "posts")).toHaveLength(1);
		expect(await all(t, "comments")).toHaveLength(1);
	});
});

describe("links: findBrokenLinks", () => {
	const brokenComments = makeFunctionReference<"query">("linksFunctions:brokenComments");

	it("finds what raw writes left, page by page", async () => {
		const t = setup();
		const { natesPost, alicesPost, thread } = await seed(t);
		await t.run(async (raw) => {
			await raw.db.delete("posts", alicesPost); // the dashboard, skipping the link
			await raw.db.delete("posts", natesPost); // its history row has no link
		});
		const first = await t.query(brokenComments, { paginationOpts: { cursor: null, numItems: 1 } });
		expect(first.page).toEqual([{ id: thread, linkColumn: "postId", from: "posts", missingId: alicesPost }]);
		expect(first).toMatchObject({ isDone: false, continueCursor: expect.any(String) });
		const second = await t.query(brokenComments, { paginationOpts: { cursor: first.continueCursor, numItems: 5 } });
		expect(second.page).toEqual([expect.objectContaining({ linkColumn: "postId", missingId: alicesPost })]);
		expect(second.isDone).toBe(true);
	});

	it("throws for a table no link points into", async () => {
		const t = setup();
		await expect(t.run((raw) => blog.verify.findBrokenLinks(raw, "tags" as any, { cursor: null, numItems: 5 }))).rejects.toThrow(
			/no link has "tags" as its "to" table/,
		);
	});
});

describe("links: config checks at runtime", () => {
	const link = { from: "profiles", to: "posts", linkColumn: "authorProfileId" };
	it.each<[string, any, RegExp]>([
		["an unknown table", { links: [{ ...link, from: "nope" }] }, /"nope" isn't a table/],
		["a link column without an index", { links: [{ ...link, linkColumn: "title" }] }, /"title" needs an index on "posts"/],
		["an onDelete, removed in 3.0", { links: [{ ...link, onDelete: "block" }] }, /has an onDelete, which was removed in 3\.0/],
		["an unknown option", { links: [{ ...link, copy: {} }] }, /"copy" isn't an option of a link/],
		["the same link twice", { links: [link, link] }, /two links use posts\.authorProfileId/],
	])("refuses %s", (_, config, message) => {
		expect(() => verifyConfig(schema, config)).toThrow(message);
	});
});
