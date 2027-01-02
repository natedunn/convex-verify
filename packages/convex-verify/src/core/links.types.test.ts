// Every @ts-expect-error here was removed once to read its error: the comment
// above each one is what TypeScript says.
import { defineSchema, defineTable } from 'convex/server';
import type { DataModelFromSchemaDefinition, GenericMutationCtx } from 'convex/server';
import { v } from 'convex/values';
import type { GenericId } from 'convex/values';
import { describe, expect, it } from 'vitest';

import schema from '../__tests__/linksSchema';
import { verifyConfig } from './verifyConfig';

type DataModel = DataModelFromSchemaDefinition<typeof schema>;

function assertGoodConfigs() {
	verifyConfig(schema, {
		links: [
			{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId' },
			// A self-link, a join table and a column that can be null.
			{ from: 'comments', to: 'comments', linkColumn: 'parentCommentId' },
			{ from: 'tags', to: 'postTags', linkColumn: 'tagId' },
			{ from: 'profiles', to: 'drafts', linkColumn: 'editorId' },
		],
		protectFromCaller: { posts: ['updatedAt'] },
		uniqueRow: { posts: ['by_authorProfileId_slug'] },
	});
	verifyConfig(schema, { links: [] });
}

function assertBadConfigs() {
	verifyConfig(schema, {
		// '"nope" isn't a table in the schema'
		// @ts-expect-error
		links: [{ from: 'nope', to: 'posts', linkColumn: 'authorProfileId' }],
	});

	verifyConfig(schema, {
		// '"title" isn't a v.id("profiles") column on "posts". Columns that can link to profiles: authorProfileId'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'title' }],
	});

	verifyConfig(schema, {
		// '"profileIds" is an array of ids. Convex can't index into arrays, ... Use a join table ...'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'bookmarks', linkColumn: 'profileIds' }],
	});

	verifyConfig(schema, {
		// '"ownerProfileId" needs an index on "bookmarks" that starts with it, ...'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'bookmarks', linkColumn: 'ownerProfileId' }],
	});

	verifyConfig(schema, {
		// 'onDelete was removed in 3.0: every link refuses a delete while rows point at the row. ...'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', onDelete: 'block' }],
	});

	verifyConfig(schema, {
		// '"copy" isn't an option of a link'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', copy: { username: 'title' } }],
	});

	verifyConfig(schema, {
		// '"authorProfilId" isn't a v.id("profiles") column on "posts". Columns that can link to profiles: authorProfileId'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfilId' }],
	});
}

const { wrapDb, verify } = verifyConfig(schema, {
	links: [
		{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId' },
		{ from: 'tags', to: 'postTags', linkColumn: 'tagId' },
	],
});

async function assertWriteTypes(raw: GenericMutationCtx<DataModel>, postId: GenericId<'posts'>, tagId: GenericId<'tags'>) {
	const ctx = wrapDb(raw);
	// Link columns are plain columns in the write types.
	await ctx.db.insert('posts', { title: 'Hi', slug: 'hi' });
	await ctx.db.insert('postTags', { postId, tagId });
	await ctx.db.delete('posts', postId);

	const opts = { cursor: null, numItems: 10 };
	const { page } = await verify.findBrokenLinks(ctx, 'postTags', opts);
	const brokenId: GenericId<'postTags'> | undefined = page[0]?.id;
	void brokenId;
	// Argument of type '"profiles"' is not assignable: no link points into it.
	// @ts-expect-error
	await verify.findBrokenLinks(ctx, 'profiles', opts);

	// Without links, the audit isn't there.
	// @ts-expect-error Property 'findBrokenLinks' does not exist
	void verifyConfig(schema, {}).verify.findBrokenLinks;
}

// A union table: a column can link when it's a v.id of `from` in every member
// that has it. Only used for types.
const unionSchema = defineSchema({
	users: defineTable({ name: v.string() }),
	events: defineTable(
		v.union(
			v.object({ kind: v.literal('click'), userId: v.id('users'), ownerId: v.id('users'), extra: v.any() }),
			v.object({ kind: v.literal('view'), page: v.string(), ownerId: v.string(), extra: v.any() }),
		),
	)
		.index('by_userId', ['userId'])
		.index('by_ownerId', ['ownerId'])
		.index('by_extra', ['extra']),
});

function assertUnionAndAnyColumns() {
	// userId is only in the click member, and an id there.
	verifyConfig(unionSchema, { links: [{ from: 'users', to: 'events', linkColumn: 'userId' }] });

	verifyConfig(unionSchema, {
		// '"ownerId" isn't a v.id("users") column on "events". Columns that can link to users: userId'
		// @ts-expect-error
		links: [{ from: 'users', to: 'events', linkColumn: 'ownerId' }],
	});

	verifyConfig(unionSchema, {
		// '"extra" isn't a v.id("users") column on "events". Columns that can link to users: userId'
		// @ts-expect-error
		links: [{ from: 'users', to: 'events', linkColumn: 'extra' }],
	});
}

function assertLinksUndefined() {
	const none = verifyConfig(schema, {
		// Type 'undefined' is not assignable to type 'never': leave the key out, like uniqueColumn
		// @ts-expect-error
		links: undefined,
	});
	// @ts-expect-error Property 'findBrokenLinks' does not exist: there are no links
	void none.verify.findBrokenLinks;
}

void assertGoodConfigs;
void assertUnionAndAnyColumns;
void assertLinksUndefined;
void assertBadConfigs;
void assertWriteTypes;

describe('links compile-time assertions', () => {
	it('keeps the type assertions file in the runtime suite', () => {
		expect(true).toBe(true);
	});
});
