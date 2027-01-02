import { describe, expect, it } from 'vitest';
import type { GenericQueryCtx } from 'convex/server';
import { GenericId } from 'convex/values';

import schema from '../__tests__/schema';
import { DataModelForSchema, MutationCtxForSchema } from './types';
import { createExtension } from './plugin';
import { verifyConfig } from './verifyConfig';

type QueryCtx = GenericQueryCtx<DataModelForSchema<typeof schema>>;

const setUpdatedAt = createExtension(schema, ({ tableName, data }) =>
	tableName === 'posts' ? { ...(data as object), updatedAt: Date.now() } : data,
);

function assertConfigTypes() {
	void verifyConfig(schema, {
		protectFromCaller: { posts: ['updatedAt', 'authorId'] },
		lockAfterInsert: { posts: ['orgId', 'authorId'] },
		uniqueRow: { posts: ['by_author_slug'] },
		uniqueColumn: { users: ['by_email'] },
		extensions: [setUpdatedAt],
	});

	// @ts-expect-error columns was removed in 3.0
	void verifyConfig(schema, { columns: { posts: { status: { value: 'draft' } } } });

	void verifyConfig(schema, {
		// @ts-expect-error invalid table name
		protectFromCaller: { nope: ['x'] },
	});
	void verifyConfig(schema, {
		// @ts-expect-error invalid column
		lockAfterInsert: { posts: ['nope'] },
	});
	void verifyConfig(schema, {
		// @ts-expect-error system fields can't be listed: Convex writes them
		protectFromCaller: { posts: ['_creationTime'] },
	});
	void verifyConfig(schema, {
		// @ts-expect-error a column list is an array of names, not an object of rules
		lockAfterInsert: { posts: { orgId: true } },
	});
	// Union tables take any member's column.
	void verifyConfig(schema, { protectFromCaller: { events: ['createdBy', 'page'] } });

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

	// A row is the same document only when it is the written one, so there is no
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

	const bareFunction = (input: { data: unknown }) => input.data;
	// @ts-expect-error extensions are made with createExtension
	verifyConfig(schema, { extensions: [bareFunction] });
	// @ts-expect-error extensions is an array
	verifyConfig(schema, { extensions: createExtension(schema, (input) => input.data) });
	void verifyConfig(schema, {
		extensions: [createExtension(schema, (input) => input.data), createExtension((input) => input.data)],
	});

	// getStoredDocument: the stored row, typed by table, on patch and replace only.
	createExtension(schema, async (input) => {
		if (input.tableName === 'posts' && input.operation === 'patch') {
			const stored = await input.getStoredDocument();
			const title: string = stored.title;
			void title;
			// @ts-expect-error the stored row has the table's columns only
			void stored.email;
			// @ts-expect-error the stored row is read-only: spread it instead
			stored.title = 'x';
		}
		if (input.operation === 'insert') {
			// @ts-expect-error an insert has no stored row
			await input.getStoredDocument();
		}
		return input.data;
	});

	// An extension's db can only read: it changes the row being written, nothing else.
	createExtension(schema, async ({ ctx, data }) => {
		await ctx.db.query('posts').first();
		// @ts-expect-error an extension's ctx.db has no insert
		await ctx.db.insert('posts', { title: 'x', slug: 'x', authorId: 'a' });
		return data;
	});
}

void assertConfigTypes;

// posts: updatedAt is written by an extension, orgId is set once, authorId is both.
const blog = verifyConfig(schema, {
	protectFromCaller: { posts: ['updatedAt', 'authorId'] },
	lockAfterInsert: { posts: ['orgId', 'authorId'] },
	uniqueRow: { posts: ['by_author_slug'] },
	uniqueColumn: { users: ['by_email'] },
	extensions: [setUpdatedAt],
});

function assertWriteTypes(
	ctx: MutationCtxForSchema<typeof schema>,
	postId: GenericId<'posts'>,
	userId: GenericId<'users'>,
	args: { title: string; slug: string; authorId: string; orgId: string; updatedAt: number },
) {
	const { db } = blog.wrapDb(ctx);

	// Protected columns may be left out of insert: an extension writes them.
	void db.insert('posts', { title: 'x', slug: 'x', orgId: 'o' });
	// A locked column that isn't protected is set on insert.
	void db.insert('posts', { title: 'x', slug: 'x', orgId: 'o', status: 'draft' });
	// @ts-expect-error updatedAt is in protectFromCaller
	void db.insert('posts', { title: 'x', slug: 'x', updatedAt: 1 });
	// @ts-expect-error authorId is in protectFromCaller
	void db.insert('posts', { title: 'x', slug: 'x', authorId: 'a' });

	void db.patch('posts', postId, { title: 'renamed', status: 'published' });
	// @ts-expect-error orgId is in lockAfterInsert
	void db.patch('posts', postId, { orgId: 'o2' });
	// @ts-expect-error updatedAt is in protectFromCaller
	void db.patch('posts', postId, { updatedAt: 1 });

	// Replace writes a whole document; protected and locked columns may be left out.
	void db.replace('posts', postId, { title: 'x', slug: 'x' });
	// @ts-expect-error title is required: replace writes a whole document
	void db.replace('posts', postId, { slug: 'x' });
	// @ts-expect-error orgId is in lockAfterInsert: replace keeps its stored value
	void db.replace('posts', postId, { title: 'x', slug: 'x', orgId: 'o' });
	// @ts-expect-error the id is from another table
	void db.replace('posts', userId, { title: 'x', slug: 'x' });

	// A forwarded object or a spread that carries a blocked column is a type error,
	// not only an object literal.
	// @ts-expect-error authorId and updatedAt are in protectFromCaller
	void db.insert('posts', args);
	// @ts-expect-error authorId and updatedAt are in protectFromCaller
	void db.insert('posts', { ...args });
	// @ts-expect-error orgId is in lockAfterInsert
	void db.patch('posts', postId, { title: args.title, orgId: args.orgId });
	// Picking the fields works.
	const { authorId: _authorId, updatedAt: _updatedAt, ...rest } = args;
	void db.insert('posts', rest);
}

void assertWriteTypes;

function assertEscapeHatchTypes(
	ctx: MutationCtxForSchema<typeof schema>,
	postId: GenericId<'posts'>,
	args: { title: string; slug: string; authorId: string; orgId: string; updatedAt: number },
) {
	const verified = blog.wrapDb(ctx);

	// skip lifts the column rules it names, and only those.
	void verified.dangerouslyInsert('posts', args, { skip: ['protectFromCaller'] });
	void verified.dangerouslyPatch('posts', postId, { orgId: 'o2' }, { skip: ['lockAfterInsert'] });
	// authorId is in both lists, so a patch of it skips both.
	void verified.dangerouslyPatch('posts', postId, { authorId: 'a' }, { skip: ['protectFromCaller', 'lockAfterInsert'] });
	// @ts-expect-error authorId is also in protectFromCaller
	void verified.dangerouslyPatch('posts', postId, { authorId: 'a' }, { skip: ['lockAfterInsert'] });
	// @ts-expect-error skipping uniqueRow lifts no column rule
	void verified.dangerouslyInsert('posts', args, { skip: ['uniqueRow'] });
	void verified.dangerouslyReplace('posts', postId, { title: 'x', slug: 'x', orgId: 'o' }, { skip: ['lockAfterInsert'] });
	// @ts-expect-error title is still required
	void verified.dangerouslyReplace('posts', postId, { slug: 'x' }, { skip: ['lockAfterInsert'] });
	// @ts-expect-error the options say which rules are skipped
	void verified.dangerouslyPatch('posts', postId, { orgId: 'o2' });

	// With extensions skipped too, nothing writes a protected column, so a
	// required one must be passed. (slug is required and only protected.)
	const slugProtected = verifyConfig(schema, { protectFromCaller: { posts: ['slug'] } });
	const own = slugProtected.wrapDb(ctx);
	const bothSkipped = { skip: ['protectFromCaller', 'extensions'] } as const;
	void own.dangerouslyInsert('posts', { title: 'x', slug: 'x', authorId: 'a' }, bothSkipped);
	// @ts-expect-error Property 'slug' is missing: no extension runs to write it
	void own.dangerouslyInsert('posts', { title: 'x', authorId: 'a' }, bothSkipped);
	void own.dangerouslyReplace('posts', postId, { title: 'x', slug: 'x', authorId: 'a' }, bothSkipped);
	// @ts-expect-error Property 'slug' is missing: no extension runs to write it
	void own.dangerouslyReplace('posts', postId, { title: 'x', authorId: 'a' }, bothSkipped);
	// @ts-expect-error Property 'slug' is missing: no extension runs to write it
	void slugProtected.verify.dryRunInsert(ctx, 'posts', { title: 'x', authorId: 'a' }, bothSkipped);
	// @ts-expect-error Property 'slug' is missing: no extension runs to write it
	void slugProtected.verify.dryRunReplace(ctx, 'posts', postId, { title: 'x', authorId: 'a' }, bothSkipped);
	// Only protectFromCaller skipped: an extension may still write it.
	void own.dangerouslyInsert('posts', { title: 'x', authorId: 'a' }, { skip: ['protectFromCaller'] });
	// Only extensions skipped: slug stays blocked (and the runtime says no extension wrote it).
	// @ts-expect-error Type 'string' is not assignable to type 'ProtectedColumnBlocked'
	void own.dangerouslyInsert('posts', { title: 'x', slug: 'x', authorId: 'a' }, { skip: ['extensions'] });

	// With { skipAllRules: true } they take Convex's own input: no column is
	// blocked, and no extension runs, so every required column must be passed.
	const skipAllRules = { skipAllRules: true } as const;
	void verified.dangerouslyInsert('posts', args, skipAllRules);
	void verified.dangerouslyPatch('posts', postId, args, skipAllRules);
	void verified.dangerouslyReplace('posts', postId, args, skipAllRules);
	// @ts-expect-error authorId is required: no extension fills anything in
	void verified.dangerouslyInsert('posts', { title: 'x', slug: 'x' }, skipAllRules);
	// @ts-expect-error the flag is skipAllRules: true, not false
	void verified.dangerouslyInsert('posts', args, { skipAllRules: false });
	// @ts-expect-error skip and skipAllRules don't go together
	void verified.dangerouslyPatch('posts', postId, { title: 'x' }, { skip: ['links'], skipAllRules: true });
}

void assertEscapeHatchTypes;

async function assertCheckTypes(
	queryCtx: QueryCtx,
	ctx: MutationCtxForSchema<typeof schema>,
	postId: GenericId<'posts'>,
) {
	const { verify } = blog;

	// The direct checks take a query's ctx, a mutation's or a verified one.
	const unique = await verify.uniqueColumn(queryCtx, 'users', { email: 'a@x.com' });
	if (!unique.ok) {
		const conflict = unique.errors[0]!;
		if (conflict.code === 'UNIQUE_COLUMN_VERIFICATION_ERROR') {
			const existingId: string = conflict.existingId;
			void existingId;
		}
	}
	void verify.uniqueColumn(ctx, 'users', 'user-id' as GenericId<'users'>, { username: 'alice' });
	void verify.uniqueRow(blog.wrapDb(ctx), 'posts', { slug: 'hello', authorId: 'a' });
	void verify.uniqueRow(queryCtx, 'posts', postId, { slug: 'updated' });
	// @ts-expect-error wrong field for posts
	void verify.uniqueRow(queryCtx, 'posts', { email: 'a@x.com' });

	// A dry run returns the data the write would store, or every error.
	const dry = await verify.dryRunInsert(queryCtx, 'posts', { title: 'x', slug: 'x', orgId: 'o' });
	if (dry.ok) {
		const title: string = dry.data.title;
		void title;
	} else {
		const codes: string[] = dry.errors.map((error) => error.code);
		void codes;
	}
	void verify.dryRunPatch(ctx, 'posts', postId, { title: 'x' });
	void verify.dryRunReplace(ctx, 'posts', postId, { title: 'x', slug: 'x' });
	void verify.dryRunDelete(queryCtx, 'posts', postId);
	// @ts-expect-error updatedAt is in protectFromCaller, in a dry run too
	void verify.dryRunInsert(queryCtx, 'posts', { title: 'x', slug: 'x', updatedAt: 1 });
	void verify.dryRunInsert(queryCtx, 'posts', { title: 'x', slug: 'x', updatedAt: 1 }, { skip: ['protectFromCaller'] });
	// @ts-expect-error not a rule name
	void verify.dryRunPatch(queryCtx, 'posts', postId, { title: 'x' }, { skip: ['frozen'] });
	// @ts-expect-error a dry run needs auth, for the extensions
	void verify.dryRunInsert({ db: queryCtx.db }, 'posts', { title: 'x', slug: 'x' });

	// The direct checks are there only for what is configured.
	const none = verifyConfig(schema, {});
	// @ts-expect-error uniqueColumn was not configured
	void none.verify.uniqueColumn;
	// @ts-expect-error there are no links
	void none.verify.findBrokenLinks;
	// @ts-expect-error the config isn't returned
	void none.config;
}

void assertCheckTypes;

function assertValueShapesAndUnionTables(
	ctx: MutationCtxForSchema<typeof schema>,
	eventId: GenericId<'events'>,
) {
	const shapes = verifyConfig(schema, {
		protectFromCaller: { settings: ['meta'], events: ['createdBy'] },
		lockAfterInsert: { settings: ['labels'] },
	});
	const { db } = shapes.wrapDb(ctx);

	void db.insert('settings', { title: 'Settings', limits: {}, labels: [], extra: null });
	void db.patch('settings', 'id' as GenericId<'settings'>, { limits: { seats: 5 }, extra: [1, 'two'] });
	// @ts-expect-error labels is in lockAfterInsert
	void db.patch('settings', 'id' as GenericId<'settings'>, { labels: ['new'] });

	// Union tables keep each member's columns, with and without rules.
	void db.insert('events', { kind: 'click', x: 1 });
	void db.insert('events', { kind: 'view', page: '/home' });
	void db.patch('events', eventId, { x: 2 });
	// @ts-expect-error a member's columns don't mix with another's
	void db.insert('events', { kind: 'view', x: 1 });
	// @ts-expect-error createdBy is protected in every member
	void db.insert('events', { kind: 'click', x: 1, createdBy: 'me' });

	// A blocked column is blocked in every member, not only the ones that have
	// it: a forwarded object can't carry it in through another member.
	const rules = verifyConfig(schema, {
		protectFromCaller: { events: ['x'] },
		lockAfterInsert: { events: ['page'] },
	});
	const eventsDb = rules.wrapDb(ctx).db;
	const view = { kind: 'view' as const, page: '/', x: 123 };
	// @ts-expect-error Types of property 'x' are incompatible: 'number' is not assignable to 'ProtectedColumnBlocked'
	void eventsDb.insert('events', view);
	const viewPatch = { kind: 'view' as const, x: 2 };
	// @ts-expect-error Type 'number' is not assignable to type 'ProtectedColumnBlocked'
	void eventsDb.patch('events', eventId, viewPatch);
	const click = { kind: 'click' as const, page: '/' };
	// @ts-expect-error Type 'string' is not assignable to type 'LockedColumnBlocked': page is locked in the click member too
	void eventsDb.replace('events', eventId, click);
	void eventsDb.insert('events', { kind: 'view', page: '/' });
	void eventsDb.replace('events', eventId, { kind: 'click' });

	const empty = verifyConfig(schema, {});
	void empty.wrapDb(ctx).db.insert('events', { kind: 'click', x: 1 });
	void empty.wrapDb(ctx).db.patch('events', eventId, { page: '/about' });
}

void assertValueShapesAndUnionTables;

async function assertFindViolationsTypes(queryCtx: QueryCtx, ctx: MutationCtxForSchema<typeof schema>) {
	// There even with an empty config: it audits an index before a rule is on.
	const { verify, wrapDb } = verifyConfig(schema, {});
	const page = await verify.findViolations(queryCtx, 'users', 'by_username', { cursor: null, numItems: 100 });
	const id: GenericId<'users'> = page.page[0]!.id;
	const existingId: GenericId<'users'> = page.page[0]!.existingId;
	const next: string = page.continueCursor;
	void [id, existingId, next];

	// A mutation ctx and a verified ctx both work.
	void verify.findViolations(ctx, 'posts', 'by_author_slug', { cursor: null, numItems: 10 });
	void verify.findViolations(wrapDb(ctx), 'users', 'by_email', { cursor: null, numItems: 10, queryExistingWithNullish: true });

	// @ts-expect-error the users table has no index by_slug
	void verify.findViolations(queryCtx, 'users', 'by_slug', { cursor: null, numItems: 10 });
	// @ts-expect-error by_creation_time is a system index, not a uniqueness index
	void verify.findViolations(queryCtx, 'users', 'by_creation_time', { cursor: null, numItems: 10 });
	// @ts-expect-error the table doesn't exist
	void verify.findViolations(queryCtx, 'nope', 'by_email', { cursor: null, numItems: 10 });
	// @ts-expect-error numItems is required
	void verify.findViolations(queryCtx, 'users', 'by_email', { cursor: null });
}

void assertFindViolationsTypes;

describe('verifyConfig compile-time assertions', () => {
	it('keeps the type assertions file in the runtime suite', () => {
		expect(true).toBe(true);
	});
});
