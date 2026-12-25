import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { expect, it } from 'vitest';
import { ActiveRecord, Database } from '../index';
import { createGeneratedTestDatabase } from './support/db';

/** Author definition with a renamed primary key and an optional deletion timestamp. */
class FixtureAuthor extends ActiveRecord.define({
	table: 'fixture_authors',
	primaryKey: 'authorId',
	softDeletes: 'deletedAt',
	/** Declares the stored author identity, lifecycle and private metadata. */
	fields(field) {
		return {
			authorId: field.ulid({ column: 'author_key', generated: false }),
			owner: field.string({ required: true, length: 32 }),
			name: field.string({ required: true, length: 80 }),
			privateValue: field.string({ column: 'private_value', hidden: true, length: 80 }),
			deletedAt: field.timestamp({ column: 'deleted_at', precision: 3 }),
			updatedAt: field.timestamp({ column: 'updated_at', precision: 3, auto: 'both' }),
		};
	},
}) {}

/** Post definition with a nullable, opt-in expansion of its author. */
class FixturePost extends ActiveRecord.define({
	table: 'fixture_posts',
	/** Preserves posts when a referenced author is physically deleted. */
	fields(field) {
		return {
			id: field.ulid({ generated: false }),
			title: field.string({ required: true, length: 80 }),
			author: field.link(() => FixtureAuthor, { onDelete: 'SET NULL' }),
		};
	},
}) {}

interface Counts {
	live: number;
	trashed: number;
	total: number;
}

interface AuthorInput {
	id: string;
	owner: string;
	name: string;
}

interface RecordLifecycle {
	version: number;
	author: AuthorInput;
	other: AuthorInput;
	posts: { id: string; title: string; author: string | null }[];
	privateValue: string;
	pendingName: string;
	patchName: string;
	counts: Record<'initial' | 'deleted' | 'restored' | 'purged', Counts>;
}

/** Reads the same declarations and expected row counts as the native runners. */
async function readFixture(): Promise<RecordLifecycle> {
	const override = process.env.DB3_CONTRACTS_DIR;
	const file = override
		? join(override, 'fixtures', 'record-lifecycle-v1.json')
		: new URL('../../../../../contracts/fixtures/record-lifecycle-v1.json', import.meta.url);
	return JSON.parse(await readFile(file, 'utf8')) as RecordLifecycle;
}

/** Reads all three visibility scopes through the native query builder. */
async function checkCounts(db: Knex, expected: Counts): Promise<void> {
	expect({
		live: await FixtureAuthor.query(db).count(),
		trashed: await FixtureAuthor.onlyTrashed(db).count(),
		total: await FixtureAuthor.withTrashed(db).count(),
	}).toEqual(expected);
}

/** Creates authored records through the same field and save path as applications. */
async function saveAuthor(db: Knex, input: AuthorInput, privateValue: string): Promise<FixtureAuthor> {
	return new FixtureAuthor({
		authorId: input.id, owner: input.owner, name: input.name, privateValue,
	}, { db }).save();
}

/** Verifies typed predicates and totals before projection, ordering and paging. */
async function checkQueryWindow(db: Knex, fixture: RecordLifecycle): Promise<void> {
	const posts = () => FixturePost.query(db);
	const [first, second, last] = fixture.posts;
	expect(await posts().whereNull('author').count()).toBe(1);
	expect(await posts().whereNotNull('author').count()).toBe(2);
	expect(await posts().where('id', '>=', first!.id).where('id', '<=', second!.id).count()).toBe(2);
	expect(await posts().where('title', 'like', 'Second%').count()).toBe(1);
	expect(await posts().where('title', 'not like', 'Second%').count()).toBe(2);
	const tail = await posts().where('id', '>', first!.id).orderBy('id').offset(1).select('title').all();
	expect(tail.map(post => post.title)).toEqual([last!.title]);
	const page = posts().orderBy('id').offset(2).limit(1).select('title');
	expect(await page.count()).toBe(3);
	expect(await page.count('author')).toBe(2);
	expect((await page.all()).map(post => post.title)).toEqual([last!.title]);
}

/** Proves field-owned display and restore semantics against actual persisted rows. */
it('follows the shared record lifecycle and link projection contract', async () => {
	const fixture = await readFixture();
	expect(fixture.version).toBe(1);
	const { db, destroy } = await createGeneratedTestDatabase('record_lifecycle');
	try {
		await new Database(db).install(FixtureAuthor, FixturePost);
		const author = await saveAuthor(db, fixture.author, fixture.privateValue);
		await saveAuthor(db, fixture.other, fixture.privateValue);
		for (const [index, post] of fixture.posts.entries()) {
			await new FixturePost({ ...post, author: index === 0 ? author : post.author }, { db }).save();
		}
		const firstPost = async () => FixturePost.query(db).wherePk(fixture.posts[0]!.id).firstOrFail();
		const plain = await firstPost();
		expect(plain.toJSON().author).toBe(fixture.author.id);
		expect((await plain.author?.load(db))?.authorId).toBe(fixture.author.id);
		expect(plain.toJSON().author).toBe(fixture.author.id);
		const included = await FixturePost.query(db).select('title').with('author').orderBy('id').all();
		expect(included.map(post => post.toJSON().title)).toEqual(fixture.posts.map(post => post.title));
		expect(included[0]!.toJSON().author).toMatchObject({ name: fixture.author.name, authorId: fixture.author.id });
		expect(included[0]!.toJSON().author).not.toHaveProperty('privateValue');
		expect(included[0]!.author?.getLoaded()).toBe(included[1]!.author?.getLoaded());
		expect(included[2]!.toJSON().author).toBeNull();
		await checkQueryWindow(db, fixture);
		await checkCounts(db, fixture.counts.initial);

		author.name = fixture.pendingName;
		expect(await author.delete(db)).toBe(1);
		expect(author.trashed()).toBe(true);
		expect(author.deletedAt?.toISOString()).toBe(author.updatedAt?.toISOString());
		expect(await FixtureAuthor.query(db).wherePk(fixture.author.id).first()).toBeNull();
		const deleted = await FixtureAuthor.onlyTrashed(db).wherePk(fixture.author.id).firstOrFail();
		expect(deleted.name).toBe(fixture.author.name);
		expect((await firstPost()).toJSON().author).toBe(fixture.author.id);
		const linkedToTrash = await FixturePost.query(db).with('author').wherePk(fixture.posts[0]!.id).firstOrFail();
		expect(linkedToTrash.toJSON().author).toBeNull();
		await checkCounts(db, fixture.counts.deleted);

		const owned = (connection: Knex) => FixtureAuthor.query(connection).where('owner', fixture.author.owner);
		const changes = { name: fixture.patchName };
		expect(await owned(db).patch(changes)).toBe(0);
		// The caller rolls back this edit while preserving the earlier committed trash marker.
		const patchTransaction = await db.transaction();
		try {
			expect(await owned(patchTransaction).onlyTrashed().patch(changes)).toBe(1);
			expect((await owned(patchTransaction).onlyTrashed().firstOrFail()).name).toBe(fixture.patchName);
		} finally {
			await patchTransaction.rollback();
		}
		expect((await owned(db).onlyTrashed().firstOrFail()).name).toBe(fixture.author.name);

		expect(await author.restore(db)).toBe(1);
		expect(author.trashed()).toBe(false);
		expect((await FixtureAuthor.query(db).wherePk(fixture.author.id).firstOrFail()).name).toBe(fixture.author.name);
		await author.save();
		expect((await FixtureAuthor.query(db).wherePk(fixture.author.id).firstOrFail()).name).toBe(fixture.pendingName);
		await checkCounts(db, fixture.counts.restored);

		expect(await FixtureAuthor.query(db).where('owner', fixture.author.owner).delete()).toBe(1);
		expect(await FixtureAuthor.query(db).where('owner', fixture.other.owner).restore()).toBe(0);
		expect(await FixtureAuthor.query(db).where('owner', fixture.author.owner).restore()).toBe(1);
		expect(await FixtureAuthor.onlyTrashed(db).forceDelete()).toBe(0);
		expect(await FixtureAuthor.query(db).where('owner', fixture.author.owner).delete()).toBe(1);
		expect(await FixtureAuthor.onlyTrashed(db).where('owner', fixture.author.owner).forceDelete()).toBe(1);
		await checkCounts(db, fixture.counts.purged);
		expect((await firstPost()).toJSON().author).toBeNull();
	} finally {
		await destroy();
	}
});
