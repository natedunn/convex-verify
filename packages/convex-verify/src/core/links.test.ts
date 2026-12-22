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

let clock = 0;
const blog = verifyConfig(schema, {
	columns: {
		profiles: { updatedAt: { value: () => ++clock, managedByConfigOnly: true } },
		posts: { updatedAt: { value: () => ++clock, managedByConfigOnly: true } },
	},
	links: [
		{ from: "profiles", to: "orgs", linkColumn: "ownerProfileId", onDelete: "block" },
		{
			from: "profiles",
			to: "posts",
			linkColumn: "authorProfileId",
			copy: { username: "authorUsername", avatarUrl: "authorAvatarUrl" },
			onDelete: { set: { authorUsername: "[deleted user]", authorAvatarUrl: undefined } },
		},
		{
			from: "profiles",
			to: "comments",
			linkColumn: "authorProfileId",
			copy: { username: "authorUsername" },
			onDelete: "cascade",
		},
		{
			from: "posts",
			to: "comments",
			linkColumn: "postId",
			copy: { authorProfileId: "postAuthorId" },
			onDelete: "cascade",
		},
		{
			from: "comments",
			to: "comments",
			linkColumn: "parentCommentId",
			copy: { text: "parentText" },
			onDelete: "cascade",
		},
		{
			from: "profiles",
			to: "drafts",
			linkColumn: "editorId",
			copy: { username: "editorName" },
			onDelete: "block",
		},
	],
});

/** Nate and Alice, a post each, and comments across both. */
const seed = (t: T) =>
	t.run(async (raw) => {
		const { db } = blog.wrapDb(raw);
		const nate = await db.insert("profiles", { username: "nate", avatarUrl: "nate.png" });
		const alice = await db.insert("profiles", { username: "alice" });
		const natesPost = await db.insert("posts", { title: "N", slug: "n", authorProfileId: nate });
		const alicesPost = await db.insert("posts", { title: "A", slug: "a", authorProfileId: alice });
		const thread = await db.insert("comments", { postId: alicesPost, authorProfileId: nate, text: "nate's" });
		await db.insert("comments", { postId: alicesPost, authorProfileId: alice, text: "reply", parentCommentId: thread });
		await db.insert("comments", { postId: natesPost, authorProfileId: alice, text: "alice's" });
		return { nate, alice, natesPost, alicesPost, thread };
	});

const all = (t: T, table: "posts" | "comments" | "profiles" | "log") =>
	t.run((ctx) => ctx.db.query(table).collect()) as Promise<Record<string, any>[]>;

describe("links: copies", () => {
	it("fills the copies on insert, and leaves missing source values out", async () => {
		const t = setup();
		await seed(t);
		const [nates, alices] = await all(t, "posts");
		expect(nates).toMatchObject({ authorUsername: "nate", authorAvatarUrl: "nate.png" });
		expect(alices).toMatchObject({ authorUsername: "alice" });
		expect(alices).not.toHaveProperty("authorAvatarUrl");
	});

	it("fills a required copy the caller can't pass", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			links: [{ from: "tags", to: "postTags", linkColumn: "tagId", copy: { name: "tagName" }, onDelete: "cascade" }],
		});
		const { natesPost } = await seed(t);
		const row = await t.run(async (raw) => {
			const { db } = wrapDb(raw);
			const tagId = await db.insert("tags", { name: "convex" });
			return db.get("postTags", await db.insert("postTags", { postId: natesPost, tagId }));
		});
		expect(row).toMatchObject({ tagName: "convex" });
	});

	it("refuses a link to a row that doesn't exist, on insert, patch and replace", async () => {
		const t = setup();
		const { alice, natesPost } = await seed(t);
		const ghost = await t.run(async (raw) => {
			const id = await raw.db.insert("profiles", { username: "ghost" });
			await raw.db.delete("profiles", id);
			return id;
		});
		const missing = throwsWith("LINK_TARGET_MISSING", /^posts\.authorProfileId points at a row in profiles that doesn't exist/);
		const post = { title: "x", slug: "x", authorProfileId: ghost };
		await t.run(async (raw) => {
			const { db } = blog.wrapDb(raw);
			await expect(db.insert("posts", post)).rejects.toThrow(missing);
			await expect(db.patch("posts", natesPost, { authorProfileId: ghost })).rejects.toThrow(missing);
			await expect(db.replace("posts", natesPost, post)).rejects.toThrow(missing);
			await db.patch("posts", natesPost, { authorProfileId: alice });
		});
	});

	it("copies again when the link changes, and empties the copies when it's emptied", async () => {
		const t = setup();
		const { alice, natesPost } = await seed(t);
		await t.run((raw) => blog.wrapDb(raw).db.patch("posts", natesPost, { authorProfileId: alice }));
		let [post] = await all(t, "posts");
		expect(post).toMatchObject({ authorUsername: "alice" });
		expect(post).not.toHaveProperty("authorAvatarUrl"); // Alice has none: Nate's is gone.

		await t.run((raw) => blog.wrapDb(raw).db.patch("posts", natesPost, { authorProfileId: undefined }));
		[post] = await all(t, "posts");
		expect(post).not.toHaveProperty("authorUsername");
	});

	it("replace fills the copies like insert", async () => {
		const t = setup();
		const { alice, natesPost } = await seed(t);
		await t.run((raw) =>
			blog.wrapDb(raw).db.replace("posts", natesPost, { title: "New", slug: "n", authorProfileId: alice }),
		);
		expect((await all(t, "posts"))[0]).toMatchObject({ title: "New", authorUsername: "alice" });
		await t.run((raw) => blog.wrapDb(raw).db.replace("posts", natesPost, { title: "Bare", slug: "n" }));
		expect((await all(t, "posts"))[0]).not.toHaveProperty("authorUsername");
	});

	it("treats a null link as empty", async () => {
		const t = setup();
		const { nate } = await seed(t);
		const [empty, linked] = await t.run(async (raw) => {
			const { db } = blog.wrapDb(raw);
			const empty = await db.insert("drafts", { editorId: null, requiredName: "x" });
			const linked = await db.insert("drafts", { editorId: nate, requiredName: "x" });
			expect(await db.get("drafts", linked)).toMatchObject({ editorName: "nate" });
			await db.patch("drafts", linked, { editorId: null });
			return [await db.get("drafts", empty), await db.get("drafts", linked)];
		});
		expect(empty).not.toHaveProperty("editorName");
		expect(linked).not.toHaveProperty("editorName");
	});

	it("a rename rewrites every copy, and doesn't run the dependents' rules", async () => {
		const t = setup();
		const { nate } = await seed(t);
		const before = await all(t, "posts");
		await t.run((raw) => blog.wrapDb(raw).db.patch("profiles", nate, { username: "nated" }));
		const posts = await all(t, "posts");
		expect(posts.map((p) => p.authorUsername)).toEqual(["nated", "alice"]);
		expect(posts.map((p) => p.updatedAt)).toEqual(before.map((p) => p.updatedAt));
		expect((await all(t, "comments")).map((c) => c.authorUsername)).toEqual(["nated", "alice", "alice"]);
		const [profile] = await all(t, "profiles");
		expect(profile!.updatedAt).toBeGreaterThan(before[1]!.updatedAt); // the profile was edited
	});

	it("a replace of the source rewrites the copies, including a removed column", async () => {
		const t = setup();
		const { nate } = await seed(t);
		await t.run((raw) => blog.wrapDb(raw).db.replace("profiles", nate, { username: "nated" }));
		const [post] = await all(t, "posts");
		expect(post).toMatchObject({ authorUsername: "nated" });
		expect(post).not.toHaveProperty("authorAvatarUrl");
	});

	it("only writes rows whose copies change", async () => {
		const t = setup();
		const { nate } = await seed(t);
		const writes = await t.run(async (raw) => {
			const { db } = blog.wrapDb(raw);
			const used = async () => (await raw.meta.getTransactionMetrics()).documentsWritten.used;
			const start = await used();
			await db.patch("profiles", nate, { bio: "not copied", username: "nate" });
			return (await used()) - start;
		});
		expect(writes).toBe(1);
	});

	it("a row that links to itself copies its own new value", async () => {
		const t = setup();
		const { thread } = await seed(t);
		await t.run((raw) => blog.wrapDb(raw).db.patch("comments", thread, { parentCommentId: thread, text: "new" }));
		expect((await all(t, "comments")).map((c) => c.parentText)).toEqual(["new", "new", undefined]);
	});

	it("refuses a copy column from the caller, the escape hatches and extensions", async () => {
		const t = setup();
		const { natesPost } = await seed(t);
		const refused = throwsWith(
			"LINK_COPY_COLUMN",
			/^"authorUsername" is a copy of profiles\.username \(via authorProfileId\), so the caller can't set it\. To change it, change profiles\.username\./,
		);
		const post = { title: "x", slug: "x", authorUsername: "fake" } as any;
		const { wrapDb } = verifyConfig(schema, {
			links: [{ from: "profiles", to: "posts", linkColumn: "authorProfileId", copy: { username: "authorUsername" }, onDelete: "cascade" }],
			extensions: [createExtension(({ data }) => ({ ...data, authorUsername: "ext" }))],
		});
		await t.run(async (raw) => {
			const ctx = blog.wrapDb(raw);
			await expect(ctx.db.insert("posts", post)).rejects.toThrow(refused);
			await expect(ctx.db.patch("posts", natesPost, { authorUsername: undefined })).rejects.toThrow(refused);
			await expect(ctx.db.replace("posts", natesPost, post)).rejects.toThrow(refused);
			await expect(ctx.dangerouslyPatch("posts", natesPost, { authorUsername: "x" } as any)).rejects.toThrow(refused);
			await expect(wrapDb(raw).db.insert("posts", { title: "x", slug: "x" })).rejects.toThrow(
				throwsWith("LINK_COPY_COLUMN", /an extension can't set it/),
			);
		});
	});

	it("skipAllRules skips links too, and the audit finds it", async () => {
		const t = setup();
		const { natesPost } = await seed(t);
		const page = await t.run(async (raw) => {
			await blog.wrapDb(raw).dangerouslyPatch("posts", natesPost, { authorUsername: "odd" }, { skipAllRules: true });
			return (await blog.verify.findStale(raw, "posts", { cursor: null, numItems: 10 })).page;
		});
		expect(page).toEqual([
			{ id: natesPost, column: "authorUsername", linkColumn: "authorProfileId", expected: "nate", actual: "odd" },
		]);
	});
});

describe("links: onDelete", () => {
	it("cascades, sets and empties, and follows the chain only through cascades", async () => {
		const t = setup();
		const { nate, alicesPost } = await seed(t);
		await t.run((raw) => blog.wrapDb(raw).db.delete("profiles", nate));

		const [nates] = await all(t, "posts");
		expect(nates).toMatchObject({ title: "N", authorUsername: "[deleted user]" });
		expect(nates).not.toHaveProperty("authorProfileId");
		expect(nates).not.toHaveProperty("authorAvatarUrl"); // set to undefined, so emptied

		// Nate's comment went, and so did Alice's reply to it.
		const comments = await all(t, "comments");
		expect(comments.map((c) => c.text)).toEqual(["alice's"]);
		// It copies the post's link column, which the `set` emptied.
		expect(comments[0]).not.toHaveProperty("postAuthorId");

		await t.run((raw) => blog.wrapDb(raw).db.delete("posts", alicesPost));
		expect(await all(t, "posts")).toHaveLength(1);

		// What a delete leaves behind is what the audits expect.
		const audits = await t.run(async (raw) => [
			await blog.verify.findStale(raw, "posts", { cursor: null, numItems: 10 }),
		]);
		expect(audits[0]!.page).toEqual([]);
	});

	it("deletes a row that one link sets and another cascades", async () => {
		const t = setup();
		const { nate } = await seed(t);
		const { wrapDb } = verifyConfig(schema, {
			links: [
				{ from: "profiles", to: "comments", linkColumn: "authorProfileId", copy: { username: "authorUsername" }, onDelete: { set: { authorUsername: "gone" } } },
				{ from: "profiles", to: "posts", linkColumn: "authorProfileId", onDelete: "cascade" },
				{ from: "posts", to: "comments", linkColumn: "postId", onDelete: "cascade" },
			],
		});
		await t.run(async (raw) => {
			const post = (await raw.db.query("posts").first())!;
			await raw.db.insert("comments", { postId: post._id, authorProfileId: nate, text: "both" });
			const used = async () => (await raw.meta.getTransactionMetrics()).documentsWritten.used;
			const start = await used();
			await wrapDb(raw).db.delete("profiles", nate);
			// The profile, its post, two comments deleted and one kept: a row that's deleted isn't set first.
			expect((await used()) - start).toBe(1 + 1 + 2 + 1);
		});
		expect((await all(t, "comments")).map((c) => [c.text, c.authorUsername])).toEqual([
			["nate's", "gone"],
			["reply", "alice"],
		]);
	});

	it("block refuses the whole delete, says how many rows, and writes nothing", async () => {
		const t = setup();
		const { nate } = await seed(t);
		await t.run(async (raw) => {
			await raw.db.insert("orgs", { name: "Nate Inc", ownerProfileId: nate });
			// Caught on purpose: the mutation goes on and commits, so nothing may have been written.
			await expect(blog.wrapDb(raw).db.delete("profiles", nate)).rejects.toThrow(
				throwsWith("LINK_DELETE_BLOCKED", /^Can't delete profiles .*: 1 row in orgs still point at it \(via ownerProfileId\), and that link's onDelete is "block"\. Nothing was deleted\.$/),
			);
		});
		expect(await all(t, "profiles")).toHaveLength(2);
		expect(await all(t, "comments")).toHaveLength(3);
	});

	it("ends on two rows that are each other's parent", async () => {
		const t = setup();
		const { thread } = await seed(t);
		await t.run(async (raw) => {
			const reply = (await raw.db.query("comments").collect()).find((c) => c.text === "reply")!;
			await raw.db.patch("comments", thread, { parentCommentId: reply._id });
			await blog.wrapDb(raw).db.delete("comments", thread);
		});
		expect((await all(t, "comments")).map((c) => c.text)).toEqual(["alice's"]);
	});
});

describe("links: size limits", () => {
	const small = verifyConfig(schema, {
		links: [
			{ from: "profiles", to: "posts", linkColumn: "authorProfileId", copy: { username: "authorUsername" }, onDelete: "cascade", maxDependents: 3 },
		],
	});
	const fourPosts = (t: T) =>
		t.run(async (raw) => {
			const { db } = small.wrapDb(raw);
			const id = await db.insert("profiles", { username: "nate" });
			for (const slug of ["a", "b", "c", "d"]) await db.insert("posts", { title: slug, slug, authorProfileId: id });
			return id;
		});

	it("throws before writing anything, even when the error is caught", async () => {
		const t = setup();
		const id = await fourPosts(t);
		await t.run(async (raw) => {
			const { db } = small.wrapDb(raw);
			await expect(db.patch("profiles", id, { username: "new" })).rejects.toThrow(
				throwsWith("LINK_LIMIT_EXCEEDED", /^Changing profiles\.username would change more than 3 rows in posts \(via authorProfileId\)\. This link sets maxDependents: 3\. Nothing was written\.$/),
			);
			await expect(db.delete("profiles", id)).rejects.toThrow(throwsWith("LINK_LIMIT_EXCEEDED", /^Deleting profiles .* more than 3 rows in posts/));
		});
		expect((await all(t, "profiles"))[0]).toMatchObject({ username: "nate" });
		expect((await all(t, "posts")).map((p) => p.authorUsername)).toEqual(["nate", "nate", "nate", "nate"]);
	});

	it("uses what's left of Convex's own limits", async () => {
		const t = convexTest({ schema, modules, transactionLimits: { documentsWritten: 4 } } as any) as unknown as T;
		const { wrapDb } = verifyConfig(schema, {
			links: [{ from: "profiles", to: "posts", linkColumn: "authorProfileId", copy: { username: "authorUsername" }, onDelete: "cascade" }],
		});
		const id = await t.run((raw) => raw.db.insert("profiles", { username: "nate" }));
		const post = (slug: string) => ({ title: slug, slug, authorProfileId: id });
		for (const slug of ["a", "b", "c"]) await t.run((raw) => wrapDb(raw).db.insert("posts", post(slug)));

		await t.run((raw) => wrapDb(raw).db.patch("profiles", id, { username: "fits" })); // 1 + 3 writes
		expect((await all(t, "posts")).map((p) => p.authorUsername)).toEqual(["fits", "fits", "fits"]);

		await t.run((raw) => wrapDb(raw).db.insert("posts", post("d")));
		await expect(t.run((raw) => wrapDb(raw).db.patch("profiles", id, { username: "too many" }))).rejects.toThrow(
			throwsWith("LINK_LIMIT_EXCEEDED", /more than 3 rows in posts .* all this mutation has left of Convex's limits/),
		);
	});
});

describe("links: older Convex", () => {
	it("works without ctx.meta, which Convex added in 1.36", async () => {
		const t = setup();
		const { alicesPost } = await seed(t);
		await t.run((raw) => blog.wrapDb({ db: raw.db }).db.delete("posts", alicesPost));
		expect((await all(t, "comments")).map((c) => c.text)).toEqual(["alice's"]);
	});
});

describe("links: Triggers", () => {
	const fn = {
		seed: makeFunctionReference<"mutation", { bio?: string }, { profileId: GenericId<"profiles">; postId: GenericId<"posts"> }>("linksFunctions:seed"),
		rename: makeFunctionReference<"mutation">("linksFunctions:rename"),
		deleteProfile: makeFunctionReference<"mutation">("linksFunctions:deleteProfile"),
		comment: makeFunctionReference<"mutation">("linksFunctions:comment"),
	};
	const log = async (t: T) => {
		const entries = (await all(t, "log")).map((row) => row.entry as string);
		await t.run(async (raw) => {
			for (const row of await raw.db.query("log").collect()) await raw.db.delete("log", row._id);
		});
		return entries;
	};

	it("fires them for the copies a rename writes", async () => {
		const t = setup();
		const { profileId } = await t.mutation(fn.seed, {});
		await log(t);
		await t.mutation(fn.rename, { id: profileId, usernames: ["nated"] });
		expect((await all(t, "posts")).map((p) => p.authorUsername)).toEqual(["nated", "nated"]);
		expect(await log(t)).toEqual(["post A update nated", "post B update nated"]);
	});

	it("fires them once for every row a cascade deletes", async () => {
		const t = setup();
		const { profileId } = await t.mutation(fn.seed, {});
		await log(t);
		await t.mutation(fn.deleteProfile, { id: profileId });
		expect(await all(t, "posts")).toEqual([]);
		expect(await all(t, "comments")).toEqual([]);
		expect((await log(t)).sort()).toEqual([
			"comment hi delete",
			"comment reply delete",
			"post A delete nate",
			"post B delete nate",
		]);
	});

	it("ends on the last name when renames run in parallel", async () => {
		const t = setup();
		const { profileId } = await t.mutation(fn.seed, {});
		await t.mutation(fn.rename, { id: profileId, usernames: ["x", "y", "nate"] });
		expect((await all(t, "profiles"))[0]).toMatchObject({ username: "nate" });
		expect((await all(t, "posts")).map((p) => p.authorUsername)).toEqual(["nate", "nate"]);
	});

	it("applies links to a delete made inside a trigger", async () => {
		const t = setup();
		const { postId } = await t.mutation(fn.seed, {});
		await log(t);
		await t.mutation(fn.comment, { postId, text: "delete my post" });
		expect((await all(t, "posts")).map((p) => p.title)).toEqual(["B"]);
		expect(await all(t, "comments")).toEqual([]);
		expect(await log(t)).toContain("comment reply delete");
	});

	it("works next to a cascade the app's own trigger does", async () => {
		const t = setup();
		const { profileId } = await t.mutation(fn.seed, { bio: "app cascade" });
		await log(t);
		await t.mutation(fn.deleteProfile, { id: profileId });
		expect(await all(t, "posts")).toEqual([]);
		expect(await all(t, "comments")).toEqual([]);
		expect(await log(t)).toHaveLength(4); // no row was deleted twice
	});

	it("keeps a row an app trigger relinked before the cascade reached it, and what hangs off it", async () => {
		const t = setup();
		const { profileId } = await t.mutation(fn.seed, { bio: "hand over" });
		await t.mutation(fn.deleteProfile, { id: profileId });
		expect((await all(t, "posts")).map((p) => p.authorUsername)).toEqual(["heir", "heir"]);
		expect((await all(t, "comments")).map((c) => c.text)).toEqual(["hi", "reply"]);
	});

	it("doesn't plan a cascaded row again", async () => {
		const t = setup();
		const { profileId } = await t.mutation(fn.seed, {});
		const queries = await t.mutation(fn.deleteProfile, { id: profileId });
		// Planning: 1 for the profile's posts, 2 for the posts' comments, 2 for the
		// comments' replies. Then each of the 4 groups with rows is read again at
		// most once, and Triggers reads each of the 5 deleted rows.
		expect(queries).toBeLessThanOrEqual(5 + 4 + 5);
	});
});

describe("links: parallel writes", () => {
	it("a row inserted next to a rename gets the new name", async () => {
		const t = setup();
		const { nate } = await seed(t);
		await t.run(async (raw) => {
			const { db } = blog.wrapDb(raw);
			await Promise.all([
				db.patch("profiles", nate, { username: "nated" }),
				db.insert("posts", { title: "C", slug: "c", authorProfileId: nate }),
			]);
		});
		expect((await all(t, "posts")).map((p) => p.authorUsername)).toEqual(["nated", "alice", "nated"]);
	});

	it("uniqueness holds inside a Promise.all, and the writes after a failed one still run", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, { uniqueColumn: { profiles: ["by_username"] } });
		const results = await t.run(async (raw) => {
			const { db } = wrapDb(raw);
			const settled = await Promise.allSettled(["a", "a", "b"].map((username) => db.insert("profiles", { username })));
			return settled.map((result) => result.status);
		});
		expect(results).toEqual(["fulfilled", "rejected", "fulfilled"]);
	});

	it("an extension can write while its own write waits", async () => {
		const t = setup();
		const { wrapDb } = verifyConfig(schema, {
			extensions: [
				createExtension(schema, async ({ ctx, tableName, data }) => {
					if (tableName === "tags") await ctx.db.insert("log", { entry: "tag" });
					return data;
				}),
			],
		});
		await t.run((raw) => wrapDb(raw).db.insert("tags", { name: "x" }));
		expect(await all(t, "log")).toHaveLength(1);
	});
});

describe("links: audits and repair", () => {
	const stalePosts = makeFunctionReference<"query">("linksFunctions:stalePosts");
	const brokenPosts = makeFunctionReference<"query">("linksFunctions:brokenPosts");

	it("finds and repairs what raw writes left, and never deletes", async () => {
		const t = setup();
		const { nate, natesPost, alicesPost } = await seed(t);
		await t.run(async (raw) => {
			await raw.db.patch("profiles", nate, { username: "renamed in the dashboard" });
			const alice = (await raw.db.get("posts", alicesPost))!.authorProfileId!;
			await raw.db.delete("profiles", alice);
		});

		const paginationOpts = { cursor: null, numItems: 1 };
		const first = await t.query(stalePosts, { paginationOpts });
		expect(first.page).toEqual([
			{ id: natesPost, column: "authorUsername", linkColumn: "authorProfileId", expected: "renamed in the dashboard", actual: "nate" },
		]);
		expect(first).toMatchObject({ isDone: false, continueCursor: expect.any(String) });
		const second = await t.query(stalePosts, { paginationOpts: { cursor: first.continueCursor, numItems: 5 } });
		expect(second.page).toEqual([]); // Alice's post is broken, not stale.

		const broken = await t.query(brokenPosts, { paginationOpts: { cursor: null, numItems: 5 } });
		expect(broken.page).toEqual([
			{ id: alicesPost, linkColumn: "authorProfileId", from: "profiles", missingId: expect.any(String) },
		]);

		await t.run(async (raw) => {
			for (const doc of await raw.db.query("posts").collect()) {
				// The migrations component writes what migrateOne returns, so it has to be nothing.
				expect(await blog.verify.repairCopies(raw, "posts", doc)).toBeUndefined();
			}
		});
		const posts = await all(t, "posts");
		expect(posts.map((p) => p.authorUsername)).toEqual(["renamed in the dashboard", "alice"]);
	});

	it("repairs through a verified ctx without touching the row's rules", async () => {
		const t = setup();
		const { natesPost } = await seed(t);
		const [before] = await all(t, "posts");
		await t.run(async (raw) => {
			await raw.db.patch("posts", natesPost, { authorUsername: "wrong" });
			const ctx = blog.wrapDb(raw);
			await blog.verify.repairCopies(ctx, "posts", (await ctx.db.get("posts", natesPost))!);
		});
		expect((await all(t, "posts"))[0]).toMatchObject({ authorUsername: "nate", updatedAt: before!.updatedAt });
	});

	it("an empty link: leftover copies are stale, the onDelete label isn't", async () => {
		const t = setup();
		const { alicesPost, natesPost, nate } = await seed(t);
		const page = await t.run(async (raw) => {
			await blog.wrapDb(raw).db.delete("profiles", nate);
			await raw.db.patch("posts", alicesPost, { authorProfileId: undefined });
			return (await blog.verify.findStale(raw, "posts", { cursor: null, numItems: 10 })).page;
		});
		expect(page).toEqual([{ id: alicesPost, column: "authorUsername", linkColumn: "authorProfileId", actual: "alice" }]);
		expect(page.map((p) => p.id)).not.toContain(natesPost);
	});
});

describe("links: config checks at runtime", () => {
	const link = { from: "profiles", to: "posts", linkColumn: "authorProfileId", onDelete: "cascade" };
	const orgs = { from: "profiles", to: "orgs", linkColumn: "ownerProfileId", onDelete: "cascade" };
	const members = { from: "orgs", to: "profiles", linkColumn: "orgId", onDelete: "cascade" };
	const copy = { username: "authorUsername" };
	it.each<[string, any, RegExp]>([
		["an unknown table", { links: [{ ...link, from: "nope" }] }, /"nope" isn't a table/],
		["a link column without an index", { links: [{ ...link, linkColumn: "title" }] }, /"title" needs an index on "posts"/],
		["a missing onDelete", { links: [{ ...link, onDelete: undefined }] }, /needs an onDelete/],
		["maxDependents: 0", { links: [{ ...link, maxDependents: 0 }] }, /whole number above 0/],
		["the same link twice", { links: [link, link] }, /two links use posts\.authorProfileId/],
		["one copy column for two sources", { links: [{ ...link, copy: { ...copy, bio: "authorUsername" } }] }, /copy of two columns/],
		["a set column that isn't a copy", { links: [{ ...link, onDelete: { set: { title: "x" } } }] }, /"title" isn't one/],
		["a set that leaves a copy out", { links: [{ ...link, copy: { ...copy, avatarUrl: "authorAvatarUrl" }, onDelete: { set: { authorUsername: "x" } } }] }, /must list every copy\. Say what "authorAvatarUrl" holds/],
		["a rule on a copy", { links: [{ ...link, copy }], columns: { posts: { authorUsername: { value: "x" } } } }, /can't have a rule in "columns"/],
		["a copy in a unique index", { links: [{ ...link, copy }], uniqueRow: { posts: ["by_authorUsername_slug"] } }, /can't be part of a uniqueness rule/],
		["a copy of a copy", { links: [{ ...link, copy }, { from: "posts", to: "comments", linkColumn: "postId", copy: { authorUsername: "authorUsername" }, onDelete: "cascade" }] }, /is itself a copy/],
		["a copy into a link column", { links: [{ from: "profiles", to: "comments", linkColumn: "authorProfileId", onDelete: "cascade" }, { from: "posts", to: "comments", linkColumn: "postId", copy: { authorProfileId: "authorProfileId" }, onDelete: "cascade" }] }, /is a link column, so it can't also be a copy/],
		["a loop of cascades", { links: [orgs, members] }, /deleting can loop: profiles → orgs → profiles/],
	])("refuses %s", (_, config, message) => {
		expect(() => verifyConfig(schema, config)).toThrow(message);
	});

	it("allows the loop when one link isn't a cascade", () => {
		expect(() => verifyConfig(schema, { links: [{ ...orgs, onDelete: "block" }, members] } as any)).not.toThrow();
	});
});
