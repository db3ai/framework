import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { prepare } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && !options.length,
	'Usage: node contracts/test-native-table-design-plans.mjs GO_CHECKOUT RUST_CHECKOUT');
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const fixture = JSON.parse(await readFile(new URL('fixtures/table-design-v1.json', import.meta.url), 'utf8'));
const root = await mkdtemp(resolve(tmpdir(), 'db3-table-design-plans-'));

/** Executes one offline Notes command with no usable database configuration. */
function command(edition, args, cwd, passed = true) {
	const result = spawnSync(edition.binary, args, {
		cwd, encoding: 'utf8', timeout: 15_000,
		env: { ...process.env, DATABASE_URL: 'invalid-for-offline-fixture', DB3_DATABASE_DSN: 'invalid-for-offline-fixture', DB3_DEMO_DATABASE_URL: 'invalid-for-offline-fixture' },
	});
	assert.ifError(result.error);
	assert.equal(result.status, passed ? 0 : 1, result.stderr);
	return JSON.parse(result.stdout);
}

/** Converts the edition's snapshot container into a lookup by physical table name. */
function tables(snapshot) {
	return Array.isArray(snapshot.tables) ? Object.fromEntries(snapshot.tables.map(table => [table.name, table])) : snapshot.tables;
}

/** Tracks SQL text where an edition renders individual statements. */
function statements(plan) {
	return Array.isArray(plan.sql) ? plan.sql.join('\n') : plan.sql ?? '';
}

/** Checks creation, safe expansion and a blocked edit through one real native launcher. */
async function exercise(edition) {
	const work = resolve(root, edition.name);
	await mkdir(work);
	const start = command(edition, edition.snapshot, work);
	assert.deepEqual(tables(start), {});
	const previous = resolve(work, 'previous.json');
	await writeFile(previous, JSON.stringify(start));
	const directory = resolve(work, 'db3/tables');
	await mkdir(directory, { recursive: true });
	for (const definition of fixture.tables) {
		await writeFile(resolve(directory, definition.name + '.json'), JSON.stringify(definition));
	}
	const current = command(edition, edition.snapshot, work);
	assert.equal(tables(current).review_topics.comment, "Categories for today's Notes reviews.");
	const create = command(edition, edition.plan(previous), work);
	const sql = statements(create);
	assert.deepEqual(tables(create.snapshot), tables(current));
	assert.match(sql, /CREATE TABLE `note_reviews`/);
	assert.match(sql, /CREATE TABLE `review_topics`/);
	assert.match(sql, /REFERENCES `review_topics`/);
	assert.ok(sql.indexOf('CREATE TABLE `review_topics`') < sql.indexOf('REFERENCES `review_topics`'));
	await writeFile(previous, JSON.stringify(current));

	const reviews = fixture.tables.find(table => table.name === 'note_reviews');
	const reviewer = { name: 'reviewer', type: 'text', required: true };
	const reviewFile = resolve(directory, 'note_reviews.json');
	await writeFile(reviewFile, JSON.stringify({ ...reviews, fields: [...reviews.fields, reviewer] }));
	const blocked = command(edition, edition.plan(previous), work, false);
	assert.equal(statements(blocked), '');
	assert.match(JSON.stringify(blocked.plan), /reviewer/);
	assert.deepEqual(JSON.parse(await readFile(previous, 'utf8')), current);

	await writeFile(reviewFile, JSON.stringify({ ...reviews, fields: [...reviews.fields, { ...reviewer, required: false }] }));
	const expansion = command(edition, edition.plan(previous), work);
	assert.match(statements(expansion), /ADD COLUMN `reviewer`/);
	assert.doesNotMatch(statements(expansion), /CREATE TABLE/);
	console.log(edition.name + ' Notes offline table design planning passed.');
}

try {
	const goBinary = resolve(root, 'db3-go-notes');
	prepare('Go Notes build', 'go', ['build', '-o', goBinary, './cmd/db3-notes'], go);
	prepare('Rust Notes build', 'cargo', ['build', '--locked', '-p', 'db3-demo'], rust);
	for (const edition of [
		{
			name: 'Go', binary: goBinary,
			snapshot: ['-schema-owner=db3/tables', '-schema-snapshot'],
			plan: previous => ['-schema-owner=db3/tables', '-schema-plan=' + previous],
		},
		{
			name: 'Rust', binary: resolve(rust, 'target/debug/db3-demo'),
			snapshot: ['db:table-schema'], plan: previous => ['db:table-plan', previous],
		},
	]) await exercise(edition);
} finally {
	await rm(root, { recursive: true, force: true });
}
