import { describe, expect, it } from 'vitest';
import { GenericId } from 'convex/values';

import schema from '../__tests__/schema';
import { ColumnValueCtx, DataModelForSchema, MutationCtxForSchema } from './types';
import { createExtension } from './plugin';
import { verifyConfig } from './verifyConfig';

// A value function written on its own, as the README shows it.
async function signedInUserId(ctx: ColumnValueCtx) {
	const identity = await ctx.auth.getUserIdentity();
	return identity?.subject ?? 'system';
}

// And one that reads the database with the app's own types.
async function postCount(ctx: ColumnValueCtx<DataModelForSchema<typeof schema>>) {
	return (await ctx.db.query('posts').collect()).length;
}

function assertInlineVerifyConfigTypes(
	ctx: MutationCtxForSchema<typeof schema>,
	postId: GenericId<'posts'>,
) {
	const full = verifyConfig(schema, {
		columns: {
			posts: {
				status: { value: 'draft' },
				views: { value: 0 },
				orgId: { frozen: true },
				authorId: {
					value: async (ctx) => (await ctx.auth.getUserIdentity())?.subject ?? 'system',
					managedByConfigOnly: true,
					frozen: true,
				},
				updatedAt: { value: () => Date.now(), managedByConfigOnly: true },
			},
		},
		uniqueRow: {
			posts: ['by_author_slug'],
		},
		uniqueColumn: {
			users: ['by_email'],
		},
	});

	// Columns with a value are optional; managed columns are left out.
	void full.insert(ctx, 'posts', {
		title: 'hello',
		slug: 'hello',
	});

	void full.insert(ctx, 'posts', {
		title: 'hello',
		slug: 'hello',
		// @ts-expect-error managedByConfigOnly columns can't be passed to insert
		authorId: 'author-1',
	});

	void full.patch(ctx, 'posts', postId, {
		// @ts-expect-error frozen columns can't be passed to patch
		orgId: 'org-2',
	});

	void full.patch(ctx, 'posts', postId, {
		// @ts-expect-error managedByConfigOnly columns can't be passed to patch
		updatedAt: 1,
	});

	void full.patch(ctx, 'posts', postId, { title: 'renamed', status: 'published' });

	// The escape hatches take every column.
	void full.dangerouslyInsert(ctx, 'posts', {
		title: 'hello',
		slug: 'hello',
		authorId: 'imported',
		updatedAt: 1,
	});

	void full.dangerouslyPatch(ctx, 'posts', postId, {
		orgId: 'org-2',
		authorId: 'fixed',
		updatedAt: 1,
	});

	void full.verify.columns({
		ctx,
		tableName: 'posts',
		operation: 'insert',
		schema,
		data: {
			title: 'hello',
			slug: 'hello',
		},
	});

	void full.verify.columns('posts', {
		title: 'hello',
		slug: 'hello',
	});

	void full.verify.columns({
		ctx,
		tableName: 'posts',
		operation: 'patch',
		patchId: postId,
		schema,
		data: {
			// @ts-expect-error frozen columns can't be passed to patch
			orgId: 'org-2',
		},
	});

	void full.verify.uniqueRow({
		ctx,
		tableName: 'posts',
		operation: 'insert',
		schema,
		data: {
			title: 'hello',
			slug: 'hello',
			authorId: 'author-1',
		},
	});

	void full.verify.uniqueRow(ctx, 'posts', {
		title: 'hello',
		slug: 'hello',
		authorId: 'author-1',
	});

	void full.verify.uniqueRow({
		ctx,
		tableName: 'posts',
		operation: 'patch',
		patchId: postId,
		schema,
		data: {
			slug: 'updated',
		},
	});

	void full.verify.uniqueRow(ctx, 'posts', postId, {
		slug: 'updated',
	});

	void full.verify.uniqueColumn(ctx, 'users', {
		email: 'alice@example.com',
	});

	void full.verify.uniqueColumn(ctx, 'users', 'user-id' as GenericId<'users'>, {
		username: 'alice',
	});

	void full.verify.uniqueRow(ctx, 'posts', {
		slug: 'hello',
	});

	void full.config.uniqueRow.posts;

	// @ts-expect-error config entries are passive data only
	void full.config.uniqueRow.verify;

	void verifyConfig(schema, {
		columns: {
			posts: {
				authorId: { value: signedInUserId, managedByConfigOnly: true },
				views: { value: postCount },
			},
		},
	});

	void verifyConfig(schema, {
		columns: {
			posts: {
				// @ts-expect-error a value function's return type must match the column's type
				authorId: { value: postCount },
			},
		},
	});

	void verifyConfig(schema, {
		columns: {
			// @ts-expect-error invalid table name
			nope: { status: { value: 'draft' } },
		},
	});

	void verifyConfig(schema, {
		columns: {
			posts: {
				// @ts-expect-error invalid column
				nope: { value: 'draft' },
			},
		},
	});

	void verifyConfig(schema, {
		columns: {
			posts: {
				// @ts-expect-error a value must match the column's type
				views: { value: 'zero' },
			},
		},
	});

	void verifyConfig(schema, {
		columns: {
			posts: {
				// @ts-expect-error a value function must return the column's type
				views: { value: () => 'zero' },
			},
		},
	});

	void verifyConfig(schema, {
		columns: {
			posts: {
				// @ts-expect-error managedByConfigOnly needs a value
				updatedAt: { managedByConfigOnly: true },
			},
		},
	});

	void full.verify.columns('posts', {
		title: 'hello',
		slug: 'hello',
		// @ts-expect-error invalid insert field for posts
		email: 'alice@example.com',
	});

	void verifyConfig(schema, {
		uniqueRow: {
			posts: [
				// @ts-expect-error invalid uniqueRow index
				'by_missing',
			],
		},
	});

	void verifyConfig(schema, {
		uniqueColumn: {
			users: [
				// @ts-expect-error invalid uniqueColumn index
				'by_missing',
			],
		},
	});

	void verifyConfig(schema, {
		uniqueColumn: {
			// @ts-expect-error invalid table on uniqueColumn
			blah: ['fake'],
		},
	});

	void full.verify.uniqueRow({
		ctx,
		tableName: 'posts',
		operation: 'patch',
		patchId: postId,
		schema,
		data: {
			// @ts-expect-error wrong patch field for posts
			email: 'alice@example.com',
		},
	});

	void full.verify.uniqueRow(ctx, 'posts', {
		// @ts-expect-error wrong insert field for posts
		email: 'alice@example.com',
	});

	const uniquenessOnly = verifyConfig(schema, {
		uniqueRow: {
			posts: ['by_author_slug'],
		},
	});

	void uniquenessOnly.verify.uniqueRow({
		ctx,
		tableName: 'posts',
		operation: 'insert',
		schema,
		data: {
			title: 'hello',
			slug: 'hello',
			authorId: 'author-1',
		},
	});

	// @ts-expect-error columns was not configured
	void uniquenessOnly.verify.columns;

	// Convex's built-in system indexes cannot back a uniqueness rule.
	void verifyConfig(schema, {
		uniqueColumn: {
			// @ts-expect-error by_creation_time is a system index
			users: ['by_creation_time'],
		},
	});

	void verifyConfig(schema, {
		uniqueRow: {
			// @ts-expect-error by_id is a system index
			posts: ['by_id'],
		},
	});

	// A row is the same document only when it is the patched one, so there is no
	// identifiers option, and uniqueColumn entries are plain index names.
	void verifyConfig(schema, {
		uniqueColumn: {
			// @ts-expect-error uniqueColumn takes index names only
			users: [{ index: 'by_email' }],
		},
	});

	void verifyConfig(schema, {
		uniqueRow: {
			// @ts-expect-error identifiers was removed
			posts: [{ index: 'by_author_slug', identifiers: ['authorId'] }],
		},
	});

	void verifyConfig(schema, {
		uniqueRow: {
			posts: ['by_author_slug', { index: 'by_author_slug', queryExistingWithNullish: true }],
		},
	});

	// uniqueColumn needs a one-field index, uniqueRow needs two or more.
	void verifyConfig(schema, {
		uniqueColumn: {
			// @ts-expect-error by_org_name has two fields: use uniqueRow
			teams: ['by_org_name'],
		},
	});

	void verifyConfig(schema, {
		uniqueRow: {
			// @ts-expect-error by_email has one field: use uniqueColumn
			users: ['by_email'],
		},
	});

	void verifyConfig(schema, {
		uniqueColumn: { users: ['by_profile_handle'] },
		uniqueRow: { teams: ['by_org_code'] },
	});

	// @ts-expect-error columns was not configured
	void uniquenessOnly.config.columns;
}

void assertInlineVerifyConfigTypes;

function assertValueShapesAndUnionTables(
	ctx: MutationCtxForSchema<typeof schema>,
	eventId: GenericId<'events'>,
) {
	// Object, record, array and v.any() values keep the config's types: the
	// columns with a value become optional on insert.
	const shapes = verifyConfig(schema, {
		columns: {
			settings: {
				meta: { value: { role: 'member', level: 1 } },
				limits: { value: { seats: 5 } },
				labels: { value: ['new'] },
				extra: { value: { anything: [1, 'two'] } },
			},
			events: {
				createdBy: { value: 'system', managedByConfigOnly: true, frozen: true },
			},
		},
	});
	void shapes.insert(ctx, 'settings', { title: 'Settings' });

	// Union tables keep each member's columns, with and without rules.
	void shapes.insert(ctx, 'events', { kind: 'click', x: 1 });
	void shapes.insert(ctx, 'events', { kind: 'view', page: '/home' });
	void shapes.patch(ctx, 'events', eventId, { x: 2 });
	// @ts-expect-error a member's columns don't mix with another's
	void shapes.insert(ctx, 'events', { kind: 'view', x: 1 });
	// @ts-expect-error createdBy is managed in every member
	void shapes.insert(ctx, 'events', { kind: 'click', x: 1, createdBy: 'me' });

	const empty = verifyConfig(schema, {});
	void empty.insert(ctx, 'events', { kind: 'click', x: 1 });
	void empty.patch(ctx, 'events', eventId, { page: '/about' });

	verifyConfig(schema, {
		// @ts-expect-error a nested value of the wrong type
		columns: { settings: { meta: { value: { role: 1, level: 1 } } } },
	});
	verifyConfig(schema, {
		// @ts-expect-error an unknown rule key
		columns: { settings: { title: { value: 'x', locked: true } } },
	});

	// verify.columns doesn't need schema or the patched id.
	void shapes.verify.columns({ ctx, tableName: 'settings', operation: 'insert', data: { title: 't' } });
	void shapes.verify.columns({ ctx, tableName: 'settings', operation: 'patch', data: { title: 't' } });

	const bareFunction = (input: { data: unknown }) => input.data;
	// @ts-expect-error extensions are made with createExtension
	verifyConfig(schema, { extensions: [bareFunction] });
	// @ts-expect-error extensions is an array
	verifyConfig(schema, { extensions: createExtension(schema, (input) => input.data) });
	void verifyConfig(schema, {
		extensions: [createExtension(schema, (input) => input.data), createExtension((input) => input.data)],
	});
}

void assertValueShapesAndUnionTables;

function assertForwardedObjectsAreChecked(
	ctx: MutationCtxForSchema<typeof schema>,
	postId: GenericId<'posts'>,
	args: { title: string; slug: string; authorId: string; orgId: string; updatedAt: number },
) {
	const { insert, patch, dangerouslyInsert, dangerouslyPatch } = verifyConfig(schema, {
		columns: {
			posts: {
				orgId: { frozen: true },
				authorId: { value: 'system', managedByConfigOnly: true, frozen: true },
				updatedAt: { value: () => Date.now(), managedByConfigOnly: true },
			},
		},
	});

	// A forwarded object or a spread that carries a blocked column is a type error,
	// not only an object literal.
	// @ts-expect-error authorId is managedByConfigOnly
	void insert(ctx, 'posts', args);
	// @ts-expect-error authorId is managedByConfigOnly
	void insert(ctx, 'posts', { ...args });
	// @ts-expect-error orgId is frozen
	void patch(ctx, 'posts', postId, { title: args.title, orgId: args.orgId });
	// @ts-expect-error updatedAt is managedByConfigOnly
	void patch(ctx, 'posts', postId, { ...args });

	// Picking the fields works, and the escape hatches accept the whole object.
	const { authorId: _authorId, updatedAt: _updatedAt, ...rest } = args;
	void insert(ctx, 'posts', rest);
	void patch(ctx, 'posts', postId, { title: args.title });
	void dangerouslyInsert(ctx, 'posts', args);
	void dangerouslyPatch(ctx, 'posts', postId, args);
}

void assertForwardedObjectsAreChecked;

function assertReplaceTypes(
	ctx: MutationCtxForSchema<typeof schema>,
	postId: GenericId<'posts'>,
	userId: GenericId<'users'>,
	args: { title: string; slug: string; orgId: string },
) {
	const { patch, replace, dangerouslyReplace } = verifyConfig(schema, {
		columns: {
			posts: {
				status: { value: 'draft' },
				orgId: { frozen: true },
				authorId: { value: 'system', managedByConfigOnly: true, frozen: true },
				updatedAt: { value: () => Date.now(), managedByConfigOnly: true },
			},
		},
	});

	// Same input as insert: columns with a value are optional; frozen and managed are blocked.
	void replace(ctx, 'posts', postId, { title: 'x', slug: 'x' });
	// @ts-expect-error title is required: replace writes a whole document
	void replace(ctx, 'posts', postId, { slug: 'x' });
	// @ts-expect-error orgId is frozen: replace keeps its stored value
	void replace(ctx, 'posts', postId, { title: 'x', slug: 'x', orgId: 'o' });
	// @ts-expect-error orgId is frozen, also in a forwarded object
	void replace(ctx, 'posts', postId, args);
	// @ts-expect-error updatedAt is managedByConfigOnly
	void replace(ctx, 'posts', postId, { title: 'x', slug: 'x', updatedAt: 1 });
	// @ts-expect-error the id is from another table
	void replace(ctx, 'posts', userId, { title: 'x', slug: 'x' });
	// @ts-expect-error the id is from another table
	void patch(ctx, 'posts', userId, { title: 'x' });

	// dangerouslyReplace takes any column; frozen ones are optional (kept when left out).
	void dangerouslyReplace(ctx, 'posts', postId, args);
	void dangerouslyReplace(ctx, 'posts', postId, { title: 'x', slug: 'x', authorId: 'a', updatedAt: 1 });
	// @ts-expect-error title is still required
	void dangerouslyReplace(ctx, 'posts', postId, { slug: 'x' });
}

void assertReplaceTypes;

describe('verifyConfig compile-time assertions', () => {
	it('keeps the type assertions file in the runtime suite', () => {
		expect(true).toBe(true);
	});
});
