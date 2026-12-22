// Every @ts-expect-error here was removed once to read its error: the comment
// above each one is what TypeScript says.
import type { DataModelFromSchemaDefinition, GenericMutationCtx } from 'convex/server';
import type { GenericId } from 'convex/values';
import { describe, expect, it } from 'vitest';

import schema from '../__tests__/linksSchema';
import { verifyConfig } from './verifyConfig';

type DataModel = DataModelFromSchemaDefinition<typeof schema>;

function assertGoodConfigs() {
	verifyConfig(schema, {
		links: [
			{
				from: 'profiles',
				to: 'posts',
				linkColumn: 'authorProfileId',
				copy: { username: 'authorUsername', avatarUrl: 'authorAvatarUrl' },
				onDelete: { set: { authorUsername: '[deleted user]', authorAvatarUrl: undefined } },
			},
			// A self-link, a join table, and a column that can be null.
			{ from: 'comments', to: 'comments', linkColumn: 'parentCommentId', onDelete: 'cascade' },
			{ from: 'tags', to: 'postTags', linkColumn: 'tagId', copy: { name: 'tagName' }, onDelete: 'block' },
			{ from: 'profiles', to: 'drafts', linkColumn: 'editorId', copy: { username: 'editorName' }, onDelete: 'cascade' },
			// Copying a link column is fine: it's the post's own data.
			{ from: 'posts', to: 'comments', linkColumn: 'postId', copy: { authorProfileId: 'postAuthorId' }, onDelete: 'cascade', maxDependents: 500 },
		],
		columns: { posts: { updatedAt: { value: () => 1, managedByConfigOnly: true } } },
		uniqueRow: { posts: ['by_authorProfileId_slug'] },
	});
	verifyConfig(schema, { links: [] });
}

function assertBadConfigs() {
	verifyConfig(schema, {
		// '"nope" isn't a table in the schema'
		// @ts-expect-error
		links: [{ from: 'nope', to: 'posts', linkColumn: 'authorProfileId', onDelete: 'cascade' }],
	});

	verifyConfig(schema, {
		// '"title" isn't a v.id("profiles") column on "posts". Columns that can link to profiles: authorProfileId'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'title', onDelete: 'cascade' }],
	});

	verifyConfig(schema, {
		// '"profileIds" is an array of ids. Convex can't index into arrays, ... Use a join table ...'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'bookmarks', linkColumn: 'profileIds', onDelete: 'cascade' }],
	});

	verifyConfig(schema, {
		// '"ownerProfileId" needs an index on "bookmarks" that starts with it, ...'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'bookmarks', linkColumn: 'ownerProfileId', onDelete: 'cascade' }],
	});

	verifyConfig(schema, {
		links: [
			{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', copy: { username: 'authorUsername' }, onDelete: 'cascade' },
			// '"authorUsername" is itself a copy on "posts". Copy it from its original table instead, ...'
			// @ts-expect-error
			{ from: 'posts', to: 'comments', linkColumn: 'postId', copy: { authorUsername: 'authorUsername' }, onDelete: 'cascade' },
		],
	});

	verifyConfig(schema, {
		// '"updatedAt" can't hold a copy of profiles.username: their types don't match'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', copy: { username: 'updatedAt' }, onDelete: 'cascade' }],
	});

	verifyConfig(schema, {
		// '"title" must be optional, because the link column "authorProfileId" can be empty'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', copy: { username: 'title' }, onDelete: 'cascade' }],
	});

	verifyConfig(schema, {
		// '"requiredName" must be optional, because the link column "editorId" can be empty' (it can be null)
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'drafts', linkColumn: 'editorId', copy: { username: 'requiredName' }, onDelete: 'cascade' }],
	});

	verifyConfig(schema, {
		// '"authorUsername" is the copy of two columns. Give each copy its own column.'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', copy: { username: 'authorUsername', bio: 'authorUsername' }, onDelete: 'cascade' }],
	});

	verifyConfig(schema, {
		links: [
			// '"authorUsername" is already a copy in another link to "comments". ...', on both links
			// @ts-expect-error
			{ from: 'profiles', to: 'comments', linkColumn: 'authorProfileId', copy: { username: 'authorUsername' }, onDelete: 'cascade' },
			// @ts-expect-error
			{ from: 'posts', to: 'comments', linkColumn: 'postId', copy: { title: 'authorUsername' }, onDelete: 'cascade' },
		],
	});

	verifyConfig(schema, {
		links: [
			{ from: 'profiles', to: 'comments', linkColumn: 'authorProfileId', onDelete: 'cascade' },
			// '"authorProfileId" is a link column on "comments", so it can't also be a copy'
			// @ts-expect-error
			{ from: 'posts', to: 'comments', linkColumn: 'postId', copy: { authorProfileId: 'authorProfileId' }, onDelete: 'cascade' },
		],
	});

	verifyConfig(schema, {
		links: [
			{
				from: 'profiles',
				to: 'posts',
				linkColumn: 'authorProfileId',
				copy: { username: 'authorUsername' },
				// '"authorAvatarUrl" isn't one of this link's copy columns. "set" can only set: authorUsername'
				// @ts-expect-error
				onDelete: { set: { authorAvatarUrl: 'x' } },
			},
		],
	});

	verifyConfig(schema, {
		links: [
			{
				from: 'profiles',
				to: 'posts',
				linkColumn: 'authorProfileId',
				copy: { username: 'authorUsername' },
				// 'this value doesn't fit "authorUsername": its type is different'
				// @ts-expect-error
				onDelete: { set: { authorUsername: 42 } },
			},
		],
	});

	verifyConfig(schema, {
		links: [
			{
				from: 'profiles',
				to: 'posts',
				linkColumn: 'authorProfileId',
				copy: { username: 'authorUsername', avatarUrl: 'authorAvatarUrl' },
				// '"set" must list every copy. Say what "authorAvatarUrl" holds after the delete: a value, or undefined to empty it'
				// @ts-expect-error
				onDelete: { set: { authorUsername: '[deleted user]' } },
			},
		],
	});

	verifyConfig(schema, {
		// 'onDelete "set" clears "postId", so it must be optional: v.optional(v.id("posts")). ...'
		// @ts-expect-error
		links: [{ from: 'posts', to: 'comments', linkColumn: 'postId', onDelete: { set: {} } }],
	});

	verifyConfig(schema, {
		// Property 'onDelete' is missing ... '"cascade", "block" or { set: { ... } }: every link needs an onDelete'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId' }],
	});

	verifyConfig(schema, {
		// 'onDelete is "cascade", "block" or { set: { ... } }'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', onDelete: 'restrict' }],
	});

	verifyConfig(schema, {
		// '"maxDependants" isn't an option of a link'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', onDelete: 'cascade', maxDependants: 5 }],
	});

	verifyConfig(schema, {
		// '"authorProfilId" isn't a v.id("profiles") column on "posts". Columns that can link to profiles: authorProfileId'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfilId', onDelete: 'cascade' }],
	});

	verifyConfig(schema, {
		// '"userName" isn't a column on "profiles"'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', copy: { userName: 'authorUsername' }, onDelete: 'cascade' }],
	});

	verifyConfig(schema, {
		// '"authorName" isn't a column on "posts"'
		// @ts-expect-error
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', copy: { username: 'authorName' }, onDelete: 'cascade' }],
	});

	verifyConfig(schema, {
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', copy: { username: 'authorUsername' }, onDelete: 'cascade' }],
		// '"authorUsername" is a copy in "links", so it can't have a rule: ...'
		// @ts-expect-error
		columns: { posts: { authorUsername: { value: 'x' } } },
	});

	verifyConfig(schema, {
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', copy: { username: 'authorUsername' }, onDelete: 'cascade' }],
		// 'this index has "authorUsername" in it, which is a copy in "links". ...'
		// @ts-expect-error
		uniqueColumn: { posts: ['by_authorUsername'] },
	});

	verifyConfig(schema, {
		links: [{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', copy: { username: 'authorUsername' }, onDelete: 'cascade' }],
		// The same message, for both forms of an entry.
		// @ts-expect-error
		uniqueRow: { posts: ['by_authorUsername_slug', { index: 'by_authorUsername_slug' }] },
	});
}

const { wrapDb, verify } = verifyConfig(schema, {
	links: [
		{ from: 'profiles', to: 'posts', linkColumn: 'authorProfileId', copy: { username: 'authorUsername' }, onDelete: 'cascade' },
		{ from: 'tags', to: 'postTags', linkColumn: 'tagId', copy: { name: 'tagName' }, onDelete: 'block' },
	],
});

async function assertWriteTypes(
	raw: GenericMutationCtx<DataModel>,
	postId: GenericId<'posts'>,
	tagId: GenericId<'tags'>,
	forwarded: { title: string; slug: string; authorUsername: string },
) {
	const ctx = wrapDb(raw);
	await ctx.db.insert('posts', { title: 'Hi', slug: 'hi' });
	// tagName is required in the schema, but it's filled in for you.
	await ctx.db.insert('postTags', { postId, tagId });

	// Type 'string' is not assignable to type 'CopyColumnBlocked', in every write.
	// @ts-expect-error
	await ctx.db.insert('posts', { title: 'Hi', slug: 'hi', authorUsername: 'someone' });
	// @ts-expect-error
	await ctx.db.insert('posts', forwarded);
	// @ts-expect-error
	await ctx.db.patch('posts', postId, { authorUsername: 'someone' });
	// @ts-expect-error
	await ctx.db.replace('posts', postId, forwarded);
	// @ts-expect-error
	await ctx.dangerouslyInsert('posts', forwarded);
	// @ts-expect-error
	await ctx.dangerouslyPatch('posts', postId, { authorUsername: 'someone' });
	// @ts-expect-error
	await ctx.dangerouslyReplace('posts', postId, forwarded);

	// skipAllRules is Convex's own write.
	await ctx.dangerouslyPatch('posts', postId, { authorUsername: 'x' }, { skipAllRules: true });

	const opts = { cursor: null, numItems: 10 };
	const { page } = await verify.findStale(ctx, 'posts', opts);
	const staleId: GenericId<'posts'> | undefined = page[0]?.id;
	void staleId;
	await verify.findBrokenLinks(ctx, 'postTags', opts);
	// Argument of type '"profiles"' is not assignable: nothing links from it.
	// @ts-expect-error
	await verify.findStale(ctx, 'profiles', opts);
	const post = await ctx.db.get('posts', postId);
	await verify.repairCopies(ctx, 'posts', post!);

	// Without links, the audits aren't there.
	// @ts-expect-error Property 'findStale' does not exist
	void verifyConfig(schema, {}).verify.findStale;
}

void assertGoodConfigs;
void assertBadConfigs;
void assertWriteTypes;

describe('links compile-time assertions', () => {
	it('keeps the type assertions file in the runtime suite', () => {
		expect(true).toBe(true);
	});
});
