import type { DataModelFromSchemaDefinition, GenericMutationCtx } from 'convex/server';
import type { GenericId } from 'convex/values';
import { describe, expect, it } from 'vitest';

import schema from '../__tests__/schema';
import { type MutationCtx, triggers } from '../__tests__/verifiedFunctions';

type DataModel = DataModelFromSchemaDefinition<typeof schema>;

// posts: updatedAt is in protectFromCaller (an extension writes it), orgId in lockAfterInsert.
function assertHandlerCtxIsVerified(
	ctx: MutationCtx,
	postId: GenericId<'posts'>,
	userId: GenericId<'users'>,
	args: { title: string; slug: string; authorId: string; updatedAt: number },
) {
	void ctx.db.insert('posts', { title: 'x', slug: 'x', authorId: 'a' });
	// @ts-expect-error updatedAt is in protectFromCaller
	void ctx.db.insert('posts', { title: 'x', slug: 'x', authorId: 'a', updatedAt: 1 });
	// @ts-expect-error updatedAt is in protectFromCaller, also in a forwarded object
	void ctx.db.insert('posts', args);
	// @ts-expect-error orgId is in lockAfterInsert
	void ctx.db.patch('posts', postId, { orgId: 'o' });
	// @ts-expect-error orgId is in lockAfterInsert: replace keeps it
	void ctx.db.replace('posts', postId, { title: 'x', slug: 'x', authorId: 'a', orgId: 'o' });
	// @ts-expect-error the id-only form isn't supported
	void ctx.db.patch(postId, { title: 'x' });
	// @ts-expect-error the id is from another table
	void ctx.db.delete('posts', userId);

	// The escape hatches take the columns of the rules they skip.
	void ctx.dangerouslyInsert('posts', args, { skip: ['protectFromCaller'] });
	void ctx.dangerouslyPatch('posts', postId, { orgId: 'o', updatedAt: 2 }, { skip: ['protectFromCaller', 'lockAfterInsert'] });
	void ctx.dangerouslyReplace('posts', postId, { title: 'x', slug: 'x', authorId: 'a', orgId: 'o' }, { skip: ['lockAfterInsert'] });
	void ctx.dangerouslyPatch('posts', postId, { orgId: 'o', updatedAt: 2 }, { skipAllRules: true });
	// @ts-expect-error skipping lockAfterInsert doesn't lift protectFromCaller
	void ctx.dangerouslyPatch('posts', postId, { updatedAt: 2 }, { skip: ['lockAfterInsert'] });
	// @ts-expect-error the options are required
	void ctx.dangerouslyPatch('posts', postId, { title: 'x' });
	// @ts-expect-error not a rule name
	void ctx.dangerouslyPatch('posts', postId, { title: 'x' }, { skip: ['frozen'] });
	// @ts-expect-error the id is from another table
	void ctx.dangerouslyPatch('posts', userId, { orgId: 'o' }, { skip: ['lockAfterInsert'] });

	// Reads are Convex's own.
	void ctx.db.get('posts', postId);
	void ctx.db.query('posts').collect();
}

// A helper typed with Convex's own MutationCtx still accepts the verified ctx.
async function convexTypedHelper(ctx: GenericMutationCtx<DataModel>) {
	await ctx.db.insert('users', { email: 'a@x.com', username: 'a' });
}
function assertVerifiedCtxFitsConvexCtx(ctx: MutationCtx) {
	void convexTypedHelper(ctx);
}

// Trigger handlers get the verified ctx too. (Never called: it only has to typecheck.)
function assertTriggerCtxIsVerified() {
	triggers.register('comments', async (ctx, change) => {
		if (change.operation !== 'insert') return;
		const post = ctx.db.normalizeId('posts', change.newDoc.postId);
		if (!post) return;
		// @ts-expect-error orgId is in lockAfterInsert, inside a trigger as well
		await ctx.db.patch('posts', post, { orgId: 'o' });
		await ctx.dangerouslyPatch('posts', post, { orgId: 'o' }, { skip: ['lockAfterInsert'] });
	});
}

void assertHandlerCtxIsVerified;
void assertVerifiedCtxFitsConvexCtx;
void assertTriggerCtxIsVerified;

describe('verified db compile-time assertions', () => {
	it('keeps the type assertions file in the runtime suite', () => {
		expect(true).toBe(true);
	});
});
