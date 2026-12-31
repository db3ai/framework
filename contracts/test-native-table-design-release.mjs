import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import { createProject } from '../packages/create/src/createProject.mjs';
import { listStarterFiles } from '../packages/create/src/starterFiles.mjs';
import { availablePort, notesFixtureBinaries, notesWebRoles, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const parameters = process.argv.slice(2);
const cloudRetirement = parameters.length === 4 && parameters.at(-1) === '--cloud-retirement';
const [goCheckout, rustCheckout, ...options] = parameters.slice(cloudRetirement ? 1 : 0);
assert.ok(goCheckout && rustCheckout && (cloudRetirement || options.length === 0 || options.join() === '--all-editions'),
	'Usage: node contracts/test-native-table-design-release.mjs GO_CHECKOUT RUST_CHECKOUT [--all-editions] or CLOUD_CHECKOUT GO_CHECKOUT RUST_CHECKOUT --cloud-retirement');
const allEditions = cloudRetirement || options.includes('--all-editions');
const caseId = cloudRetirement ? 'cloud.storage-retirement.v1' : allEditions ? 'data.notes-table-design-release.v1' : undefined;
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Set DB3_TEST_DATABASE_URL to a disposable MariaDB login.');
const base = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mariadb:', 'mysql:'].includes(base.protocol) && ['127.0.0.1', 'localhost'].includes(base.hostname));
const login = {
	host: base.hostname, port: Number(base.port || 3306), user: decodeURIComponent(base.username),
	password: decodeURIComponent(base.password), connectTimeout: 5000,
};
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const fixture = JSON.parse(await readFile(new URL('fixtures/table-design-v1.json', import.meta.url), 'utf8'));
const root = await mkdtemp(resolve(tmpdir(), 'db3-native-designed-release-'));
let admin;
const initialID = '20261213000000_review_tables';
const expansionID = '20261213000001_review_owner';
const retirementID = '20261213000002_retire_review_body';
const cleanupID = '20261213000003_drop_review_body';
const topicId = '01KEXM9V59996ZFKXKFJ935JKN';
const reviewId = '01KEXM9V59996ZFKXKFJ935JKM';
const reviewer = { name: 'reviewer', type: 'text', label: 'Reviewer' };

/** Runs one Notes launcher command and preserves its exit status and diagnostics. */
function command(edition, args, cwd, env) {
	const result = spawnSync(edition.command, [...(edition.prefix ?? []), ...args], { cwd, env, encoding: 'utf8', timeout: 25_000 });
	assert.ifError(result.error);
	return result;
}

/** Runs an offline planner without usable connection settings. */
function offlinePlan(edition, args, cwd, env) {
	return command(edition, args, cwd, {
		...env, DATABASE_URL: 'invalid-offline-fixture', DB3_DATABASE_DSN: 'invalid-offline-fixture',
		DB3_DEMO_DATABASE_URL: 'invalid-offline-fixture', DB_PORT: '1',
	});
}

/** Parses the normal planner's JSON and retains its reviewed native migration artifact. */
function plan(edition, project, env, previous, id, mode) {
	const result = offlinePlan(edition, edition.plan(previous, id, mode), project, env);
	assert.equal(result.status, 0, result.stderr);
	const { artifact } = JSON.parse(result.stdout);
	assert.equal(artifact.format, 1);
	assert.equal(artifact.migration.id, id);
	assert.equal(artifact.migration.phase, 'expand');
	return artifact;
}

/** Writes one source-controlled release with the selected version of the review model. */
async function writeSource(project, addedField) {
	const directory = resolve(project, 'db3/tables');
	await mkdir(directory, { recursive: true });
	for (const design of fixture.tables) {
		const fields = addedField && design.name === 'note_reviews' ? [...design.fields, addedField] : design.fields;
		await writeFile(resolve(directory, design.name + '.json'), JSON.stringify({ ...design, fields }));
	}
}

/** Commits the review artifact in the same tree that the release images copy. */
async function writeArtifact(project, artifact) {
	const directory = resolve(project, 'db3/table-migrations');
	await mkdir(directory, { recursive: true });
	await writeFile(resolve(directory, artifact.migration.id + '.json'), JSON.stringify(artifact, null, '\t') + '\n');
}

/** Creates an isolated Notes process configuration for one release tree. */
function environment(database, origin, directory) {
	const port = new URL(origin).port;
	const env = {
		...process.env,
		HOST: '127.0.0.1', PORT: port, APP_ORIGIN: origin, DB3_DEMO_PORT: port, NODE_ENV: 'development', DB_CONNECTION: 'mariadb',
		DATABASE_URL: database.toString(), DB3_DEMO_DATABASE_URL: database.toString(),
		DB_HOST: login.host, DB_PORT: String(login.port), DB_USER: login.user, DB_PASSWORD: login.password, DB_DATABASE: database.pathname.slice(1),
		DB3_DATABASE_DSN: login.user + ':' + login.password + '@tcp(' + login.host + ':' + login.port + ')' + database.pathname + '?parseTime=true',
		DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: resolve(directory, 'files'), STORAGE_PATH: resolve(directory, 'files'),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), APPS_MANAGE_ONLINE: '',
		APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '', GOOGLE_AUTH_CLIENT_ID: '', GOOGLE_AUTH_CLIENT_IDS: '',
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '', STRIPE_SECRET_KEY: '', DB3_DEMO_AI_MODE: 'simulated',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_URL: '',
		DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_MACHINE_GRANT_FILE: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '',
		DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	return env;
}

/** Verifies the application-owned labels, choices and relationships Cloud reads from each edition. */
async function assertSettings(connection, expanded, title = 'Topic title') {
	const [rows] = await connection.query("SELECT name, owner, definition FROM db3_tables WHERE name IN ('review_topics', 'note_reviews') ORDER BY name");
	assert.deepEqual(rows.map(row => [row.name, row.owner]), [['note_reviews', 'code'], ['review_topics', 'code']]);
	const [reviews, topics] = rows.map(row => JSON.parse(row.definition));
	assert.deepEqual(topics.display, ['title']);
	assert.equal(topics.fields.title.label, title);
	assert.equal(topics.fields.contact.type, 'email');
	assert.deepEqual(reviews.display, ['body']);
	assert.equal(reviews.fields.body.label, 'Review');
	assert.deepEqual(reviews.fields.state, { type: 'choice', choices: ['draft', 'reviewed'] });
	assert.deepEqual(reviews.fields.topic, { type: 'link', link: { table: 'review_topics' } });
	assert.deepEqual(reviews.fields.reviewer, expanded ? { label: 'Reviewer' } : undefined);
}

/** Saves linked review rows before the migration and verifies the physical foreign key. */
async function seedReview(connection) {
	await connection.execute('INSERT INTO review_topics (id,title) VALUES (?,?)', [topicId, fixture.topic.title]);
	await connection.execute('INSERT INTO note_reviews (id,body,topic) VALUES (?,?,?)', [reviewId, 'Review before expansion', topicId]);
	await assert.rejects(connection.execute('DELETE FROM review_topics WHERE id=?', [topicId]), { code: 'ER_ROW_IS_REFERENCED_2' });
}

/** Checks the old body, link and the new nullable field after expansion. */
async function assertRetainedReview(connection) {
	const [[retained]] = await connection.execute('SELECT body,topic,reviewer FROM note_reviews WHERE id=?', [reviewId]);
	assert.deepEqual(retained, { body: 'Review before expansion', topic: topicId, reviewer: null });
}

/** Edits presentation metadata without changing the physical schema. */
async function renameTopicLabel(project) {
	const path = resolve(project, 'db3/tables/review_topics.json');
	const topic = JSON.parse(await readFile(path, 'utf8'));
	topic.fields.find(field => field.name === 'title').label = 'Review subject';
	await writeFile(path, JSON.stringify(topic));
}

/** Signs in and saves a note to read through both the old and new release. */
async function saveNote(origin) {
	const { cookie } = await request(origin, '/api/register', 201, {
		method: 'POST', body: { name: 'Notes owner', email: 'owner@example.test', password: 'Table release fixture 1!' },
	});
	const { data: { note } } = await request(origin, '/api/notes', 201, {
		method: 'POST', cookie, body: { title: 'Notes table release', body: 'A saved note from the earlier release.' },
	});
	return { cookie, note };
}

/** Reads the same note and contents using the session issued by the earlier release. */
async function readSavedNote(origin, note, cookie) {
	const { data: { note: saved } } = await request(origin, '/api/notes/' + note.id, 200, { cookie });
	for (const field of ['id', 'title', 'body']) assert.equal(saved[field], note[field]);
}

/** Exercises the same retirement and cleanup boundary in both native Notes roles. */
async function verifyRetirement(edition, { folder, oldRelease, schema, env, expansion, connection, readNote }) {
	const retiring = resolve(folder, 'retiring');
	await cp(oldRelease, retiring, { recursive: true });
	const file = resolve(retiring, 'db3/tables/note_reviews.json');
	const design = JSON.parse(await readFile(file, 'utf8'));
	design.fields = design.fields.filter(field => field.name !== 'body');
	delete design.display;
	await writeFile(file, JSON.stringify(design));
	const previous = resolve(folder, 'before-retirement.json');
	await writeFile(previous, JSON.stringify(expansion.snapshot));
	const retired = plan(edition, retiring, env, previous, retirementID, 'retire');
	assert.deepEqual(retired.migration.retired, [{ operation: 'drop_column', table: 'note_reviews', object: 'body' }]);
	assert.match(retired.migration.up.join('\n'), /MODIFY COLUMN `body`/);
	assert.doesNotMatch(retired.migration.up.join('\n'), /DROP COLUMN/i);
	await writeArtifact(retiring, retired);
	const cleanup = resolve(folder, 'cleanup');
	await cp(retiring, cleanup, { recursive: true });
	const baseline = resolve(folder, 'after-retirement.json');
	await writeFile(baseline, JSON.stringify(retired.snapshot));
	const dropped = plan(edition, cleanup, env, baseline, cleanupID, 'drop-retired');
	assert.deepEqual(dropped.migration.dropsRetired, [retirementID]);
	assert.match(dropped.migration.up.join('\n'), /DROP COLUMN `body`/);
	assert.deepEqual(dropped.snapshot, retired.snapshot);
	await writeArtifact(cleanup, dropped);

	const premature = command(edition, edition.migrate, cleanup, env);
	assert.equal(premature.status, 1, premature.stderr);
	assert.match(premature.stderr, /apply the schema retirement in an earlier release/);
	const columnQuery = "SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='note_reviews' AND COLUMN_NAME='body'";
	assert.deepEqual((await connection.query(columnQuery))[0], [{ nullable: 'NO' }]);
	const retirement = command(edition, edition.migrate, retiring, env);
	assert.equal(retirement.status, 0, retirement.stderr);
	assert.deepEqual((await connection.query(columnQuery))[0], [{ nullable: 'YES' }]);
	const previousHost = await start({ ...edition, args: edition.web, cwd: oldRelease, env });
	try {
		await readNote();
		await connection.execute('INSERT INTO note_reviews (id,body) VALUES (?,?)', ['01KEXM9V59996ZFKXKFJ935JKP', 'Earlier release writer']);
		await connection.execute('INSERT INTO note_reviews (id) VALUES (?)', ['01KEXM9V59996ZFKXKFJ935JKQ']);
		const [records] = await connection.query('SELECT body FROM note_reviews ORDER BY id');
		assert.deepEqual(records, [{ body: 'Review before expansion' }, { body: 'Earlier release writer' }, { body: null }]);
	} finally { assert.equal((await previousHost()).code, 0); }

	const serving = await start({ ...edition, args: edition.web, cwd: retiring, env });
	try {
		await readNote();
		const completed = command(edition, edition.migrate, cleanup, env);
		assert.equal(completed.status, 0, completed.stderr);
		assert.deepEqual((await connection.query(columnQuery))[0], []);
		assert.equal((await connection.query('SELECT id FROM note_reviews'))[0].length, 3);
		await readNote();
	} finally { assert.equal((await serving()).code, 0); }
	const tooOld = command(edition, edition.web, oldRelease, env);
	assert.equal(tooOld.status, 1, tooOld.stderr);
	assert.match(tooOld.stderr, /body|note_reviews.*missing table\/columns|database schema|schema.*requirement/i);
	const retiredHost = await start({ ...edition, args: edition.web, cwd: retiring, env });
	try { await readNote(); } finally { assert.equal((await retiredHost()).code, 0); }

	await writeArtifact(cleanup, { ...retired, migration: { ...retired.migration, retired: [{ operation: 'drop_column', table: 'note_reviews', object: 'reviewer' }] } });
	const edited = command(edition, edition.migrate, cleanup, env);
	assert.equal(edited.status, 1);
	assert.match(edited.stderr, /history|checksum/i);
	await writeArtifact(cleanup, retired);

	const fresh = schema + '_fresh';
	await admin.query('CREATE DATABASE ' + fresh);
	try {
		const database = new URL(base);
		database.pathname = '/' + fresh;
		const freshEnv = environment(database, env.APP_ORIGIN, resolve(folder, 'fresh-data'));
		const result = command(edition, edition.migrate, cleanup, freshEnv);
		assert.equal(result.status, 0, result.stderr);
		const [columns] = await admin.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME='note_reviews'", [fresh]);
		assert.ok(columns.some(column => column.COLUMN_NAME === 'reviewer'));
		assert.ok(columns.every(column => column.COLUMN_NAME !== 'body'));
	} finally { await admin.query('DROP DATABASE ' + fresh); }

	const optional = resolve(folder, 'retire-optional');
	await cp(cleanup, optional, { recursive: true });
	const optionalPath = resolve(optional, 'db3/tables/note_reviews.json');
	const optionalDesign = JSON.parse(await readFile(optionalPath, 'utf8'));
	optionalDesign.fields = optionalDesign.fields.filter(field => field.name !== 'reviewer');
	await writeFile(optionalPath, JSON.stringify(optionalDesign));
	const metadataOnly = plan(edition, optional, env, baseline, '20261213000004_retire_reviewer', 'retire');
	assert.deepEqual(metadataOnly.migration.retired, [{ operation: 'drop_column', table: 'note_reviews', object: 'reviewer' }]);
	assert.match(metadataOnly.migration.up.join('\n').trim(), /^SELECT 1;?$/);
	await writeArtifact(optional, metadataOnly);
	const applied = command(edition, edition.migrate, optional, env);
	assert.equal(applied.status, 0, applied.stderr);
	console.log(edition.name + ' Notes verified staged retirement, release compatibility, and fresh installation.');
}

/** Verifies installation, blocked releases, live expansion, and existing-row retention. */
async function exercise(edition) {
	const folder = resolve(root, edition.name);
	const first = resolve(folder, 'first');
	const next = resolve(folder, 'next');
	const empty = resolve(folder, 'empty');
	await mkdir(first, { recursive: true });
	await mkdir(next);
	await mkdir(empty);
	const schema = 'db3_table_release_' + randomBytes(7).toString('hex');
	const origin = 'http://127.0.0.1:' + await availablePort();
	const database = new URL(base);
	database.pathname = '/' + schema;
	const env = environment(database, origin, resolve(folder, 'data'));
	const snapshot = offlinePlan(edition, edition.snapshot, empty, env);
	assert.equal(snapshot.status, 0, snapshot.stderr);
	const emptySnapshot = resolve(folder, 'empty.json');
	await writeFile(emptySnapshot, snapshot.stdout);
	await admin.query('CREATE DATABASE ' + schema);
	let connection;
	let stopPrevious;
	let stopNext;
	try {
		connection = await createConnection({ ...login, database: schema });
		await writeSource(first);
		const missing = command(edition, edition.migrate, first, env);
		assert.equal(missing.status, 1);
		assert.match(missing.stderr, /differ from their reviewed migrations/);
		const [blank] = await connection.query('SHOW TABLES');
		assert.deepEqual(blank, [], 'A missing artifact must fail before migration work.');

		const artifact = plan(edition, first, env, emptySnapshot, initialID);
		await writeArtifact(first, artifact);
		const installed = command(edition, edition.migrate, first, env);
		assert.equal(installed.status, 0, installed.stderr);
		await assertSettings(connection, false);
		await seedReview(connection);

		stopPrevious = await start({ ...edition, args: edition.web, cwd: first, env });
		const { cookie, note } = await saveNote(origin);
		await writeSource(next, reviewer);
		await writeArtifact(next, artifact);
		const notReviewed = command(edition, edition.migrate, next, env);
		assert.equal(notReviewed.status, 1);
		assert.match(notReviewed.stderr, /differ from their reviewed migrations/);
		const previous = resolve(folder, 'previous.json');
		await writeFile(previous, JSON.stringify(artifact.snapshot));
		await writeSource(next, { ...reviewer, required: true });
		const blocked = offlinePlan(edition, edition.plan(previous, expansionID), next, env);
		assert.equal(blocked.status, 1, blocked.stderr);
		assert.match(blocked.stdout, /reviewer/);
		assert.equal(JSON.parse(blocked.stdout).artifact ?? null, null);
		await writeSource(next, reviewer);
		const expansion = plan(edition, next, env, previous, expansionID);
		await writeArtifact(next, expansion);
		const newOrigin = 'http://127.0.0.1:' + await availablePort();
		const port = new URL(newOrigin).port;
		const nextEnv = { ...env, APP_ORIGIN: newOrigin, PORT: port, DB3_DEMO_PORT: port };
		const uninstalled = command(edition, edition.web, next, nextEnv);
		assert.equal(uninstalled.status, 1);
		assert.match(uninstalled.stderr, /schema migrations are pending|apply the Notes table migrations/);
		const migrated = command(edition, edition.migrate, next, env);
		assert.equal(migrated.status, 0, migrated.stderr);
		await assertRetainedReview(connection);
		await assertSettings(connection, true);
		await readSavedNote(origin, note, cookie);

		stopNext = await start({ ...edition, args: edition.web, cwd: next, env: nextEnv });
		await readSavedNote(newOrigin, note, cookie);
		assert.equal((await stopNext()).code, 0);
		stopNext = undefined;
		assert.equal((await stopPrevious()).code, 0);
		stopPrevious = undefined;

		await renameTopicLabel(next);
		const repeat = command(edition, edition.migrate, next, env);
		assert.equal(repeat.status, 0, repeat.stderr);
		await assertSettings(connection, true, 'Review subject');
		await writeArtifact(next, { ...expansion, migration: { ...expansion.migration, up: [...expansion.migration.up, 'SELECT 1'] } });
		const edited = command(edition, edition.migrate, next, env);
		assert.equal(edited.status, 1);
		assert.match(edited.stderr, /history|checksum|fingerprint/i);
		await writeArtifact(next, expansion);
		const erased = command(edition, edition.migrate, empty, env);
		assert.equal(erased.status, 1);
		assert.match(erased.stderr, /committed.+migrations/i);
		console.log(edition.name + ' Notes applied reviewed table releases, preserved rows through expansion, and rejected migration drift.');
		await verifyRetirement(edition, {
			folder, oldRelease: next, schema, env: nextEnv, expansion, connection,
			readNote: () => readSavedNote(newOrigin, note, cookie),
		});
	} finally {
		try { await stopNext?.(); } finally {
			try { await stopPrevious?.(); } finally {
				try { await connection?.end(); } finally { await admin.query('DROP DATABASE ' + schema); }
			}
		}
	}
}

/** Copies only reviewed starter source and resolves the same framework package in each release. */
async function stageTypeScript(source, destination, modules) {
	await mkdir(destination, { recursive: true });
	for (const file of await listStarterFiles(source)) {
		const target = resolve(destination, file);
		await mkdir(dirname(target), { recursive: true });
		await cp(resolve(source, file), target);
	}
	await symlink(modules, resolve(destination, 'node_modules'), 'dir');
}

/** Runs a Notes migration command and returns its public receipt. */
function typescriptReceipt(edition, cwd, env, args, expected = 0) {
	const result = command(edition, args, cwd, env);
	assert.equal(result.status, expected, result.stderr + '\n' + result.stdout);
	return JSON.parse(result.stdout);
}

/** Applies TypeScript's two committed release steps and checks the saved review after cleanup. */
async function retireTypeScript(edition, { connection, folder, next, modules, env }) {
	const retiring = resolve(folder, 'retiring');
	await stageTypeScript(next, retiring, modules);
	const file = resolve(retiring, 'db3/tables/note_reviews.json');
	const design = JSON.parse(await readFile(file, 'utf8'));
	design.fields = design.fields.filter(field => field.name !== 'body');
	delete design.display;
	await writeFile(file, JSON.stringify(design));
	assert.equal(typescriptReceipt(edition, retiring, env, ['db:make-migration', 'review_retirement', '--retire']).generated, true);
	const cleanup = resolve(folder, 'cleanup');
	await stageTypeScript(retiring, cleanup, modules);
	assert.equal(typescriptReceipt(edition, cleanup, env, ['db:make-migration', 'review_cleanup', '--drop-retired']).generated, true);
	const premature = command(edition, ['db:migrate'], cleanup, env);
	assert.equal(premature.status, 1, premature.stderr);
	assert.match(premature.stderr + premature.stdout, /deploy the retiring release first/i);
	const column = "SHOW COLUMNS FROM note_reviews LIKE 'body'";
	assert.equal((await connection.query(column))[0][0].Null, 'NO');
	typescriptReceipt(edition, retiring, env, ['db:migrate']);
	assert.equal((await connection.query(column))[0][0].Null, 'YES');
	assert.equal(typescriptReceipt(edition, next, env, ['db:check'], 1).compatible, true);
	await connection.execute('INSERT INTO note_reviews (id) VALUES (?)', ['01KEXM9V59996ZFKXKFJ935JKP']);
	await assertRetainedReview(connection);
	typescriptReceipt(edition, cleanup, env, ['db:migrate']);
	assert.deepEqual((await connection.query(column))[0], []);
	assert.equal(typescriptReceipt(edition, cleanup, env, ['db:check']).matches, true);
	assert.equal(typescriptReceipt(edition, next, env, ['db:check'], 1).compatible, false);
	assert.deepEqual((await connection.query('SELECT id,topic FROM note_reviews ORDER BY id'))[0],
		[{ id: reviewId, topic: topicId }, { id: '01KEXM9V59996ZFKXKFJ935JKP', topic: null }]);
}

/** Uses TypeScript's public generation and migration commands on the same Notes table designs. */
async function exerciseTypeScript(web) {
	const edition = { ...web, prefix: [resolve(web.cwd, ...web.prefix)] };
	const modules = resolve(web.cwd, process.env.DB3_NOTES_TEST_TYPESCRIPT_APP ? 'node_modules' : '../../node_modules');
	const folder = resolve(root, edition.name);
	const first = resolve(folder, 'first');
	const next = resolve(folder, 'next');
	// Generate a fresh release using the gate's starter and its selected dependencies.
	await mkdir(folder);
	await createProject(first);
	await symlink(modules, resolve(first, 'node_modules'), 'dir');
	await writeSource(first);
	const schema = 'db3_table_release_' + randomBytes(7).toString('hex');
	const origin = 'http://127.0.0.1:' + await availablePort();
	const database = new URL(base);
	database.pathname = '/' + schema;
	const env = environment(database, origin, resolve(folder, 'data'));
	await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [schema]);
	let connection;
	let stopPrevious;
	let stopNext;
	try {
		connection = await createConnection({ ...login, database: schema });
		assert.equal(typescriptReceipt(edition, first, env, ['db:check'], 1).modelsMatchSnapshot, false);
		assert.equal(typescriptReceipt(edition, first, env, ['db:make-migration', 'review_tables']).generated, true);
		assert.equal((await connection.query("SHOW TABLES LIKE 'note_reviews'"))[0].length, 0);
		typescriptReceipt(edition, first, env, ['db:migrate']);
		assert.equal(typescriptReceipt(edition, first, env, ['db:check']).matches, true);
		await assertSettings(connection, false);
		await seedReview(connection);

		stopPrevious = await start({ ...edition, cwd: first, env });
		const { cookie, note } = await saveNote(origin);
		await stageTypeScript(first, next, modules);
		await writeSource(next, { ...reviewer, required: true });
		const blocked = typescriptReceipt(edition, next, env, ['db:make-migration', 'required_reviewer'], 1);
		assert.equal(blocked.generated, false);
		assert.equal(blocked.blocked, true);
		assert.match(JSON.stringify(blocked.plan.blockedChanges), /reviewer/);
		await writeSource(next, reviewer);
		assert.equal(typescriptReceipt(edition, next, env, ['db:make-migration', 'optional_reviewer']).generated, true);
		assert.equal(typescriptReceipt(edition, next, env, ['db:check'], 1).compatible, false);
		assert.equal((await connection.query("SHOW COLUMNS FROM note_reviews LIKE 'reviewer'"))[0].length, 0);
		typescriptReceipt(edition, next, env, ['db:migrate']);
		assert.equal(typescriptReceipt(edition, first, env, ['db:check'], 1).compatible, true);
		assert.equal(typescriptReceipt(edition, next, env, ['db:check']).matches, true);
		await assertRetainedReview(connection);
		await assertSettings(connection, true);
		await readSavedNote(origin, note, cookie);

		const port = await availablePort();
		const newOrigin = 'http://127.0.0.1:' + port;
		stopNext = await start({ ...edition, cwd: next, env: { ...env, APP_ORIGIN: newOrigin, PORT: String(port) } });
		await readSavedNote(newOrigin, note, cookie);
		assert.equal((await stopPrevious()).code, 0);
		stopPrevious = undefined;
		assert.equal((await stopNext()).code, 0);
		stopNext = undefined;

		await renameTopicLabel(next);
		assert.equal(typescriptReceipt(edition, next, env, ['db:make-migration', 'metadata_only']).generated, false);
		assert.deepEqual(typescriptReceipt(edition, next, env, ['db:migrate']).applied, []);
		await assertSettings(connection, true, 'Review subject');
		await retireTypeScript(edition, { connection, folder, next, modules, env });
		console.log('TypeScript Notes preserved linked review rows through expansion and staged cleanup.');
	} finally {
		try { await stopNext?.(); } finally {
			try { await stopPrevious?.(); } finally {
				try { await connection?.end(); } finally { await admin.query('DROP DATABASE ??', [schema]); }
			}
		}
	}
}

try {
	admin = await createConnection(login);
	assert.match((await admin.query('SELECT VERSION() AS version'))[0][0].version, /MariaDB/i);
	const binaries = notesFixtureBinaries(go, rust, root, { rustDefaults: !allEditions });
	if (allEditions) {
		const [typescript] = notesWebRoles(go, rust, binaries);
		await verifyCompatibilityCase(caseId, typescript.name, () => exerciseTypeScript(typescript));
	}
	for (const edition of [
		{ name: 'Go', command: binaries.go, ready: 'db3 Go Notes ready at', web: ['-role=web'], migrate: ['-migrate'],
			snapshot: ['-schema-owner=db3/tables', '-schema-snapshot'],
			plan: (previous, id, mode) => ['-schema-owner=db3/tables', '-schema-plan=' + previous, '-migration-id=' + id, ...(mode ? ['-schema-' + mode] : [])] },
		{ name: 'Rust', command: binaries.rust, ready: 'db3 Rust demo ready at', web: ['--web'], migrate: ['--migrate'],
			snapshot: ['db:table-schema'], plan: (previous, id, mode) => ['db:table-plan', previous, id, ...(mode ? ['--' + mode] : [])] },
	]) await verifyCompatibilityCase(caseId, edition.name, () => exercise(edition));
} finally {
	try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
}
