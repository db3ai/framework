import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import {
	buildNotesAuthoringProject as buildMigrationNotes, migrationNotesCommand as command,
	notesAuthoringEditions as migrationNotesEditions, stageNotesAuthoringProject as stageMigrationProject,
} from './notes-authoring-projects.mjs';
import { availablePort, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && rest.length === 0, 'Use test-notes-model-migrations.mjs GO_CHECKOUT RUST_CHECKOUT');
const endpoint = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(endpoint.protocol) && endpoint.hostname === '127.0.0.1');
const access = {
	host: endpoint.hostname, port: Number(endpoint.port || 3306), user: decodeURIComponent(endpoint.username),
	password: decodeURIComponent(endpoint.password), connectTimeout: 5000,
};
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-model-migrations-'));

const fields = {
	TypeScript: {
		model: 'server/models/Note.ts', table: 'notes',
		history: 'server/database/migrations', original: '\t\t\tcreatedAt: field.timestamp(',
		blocked: "\t\t\treviewState: field.string({ column: 'review_state', length: 16, required: true }),\n",
		expanded: "\t\t\treviewCode: field.string({ column: 'review_code', length: 32, index: true }),\n"
			+ "\t\t\treviewState: field.string({ column: 'review_state', length: 16, required: true, default: 'draft' }),\n",
	},
	Go: {
		model: 'apps/notes/store.go', table: 'db3_go_notes',
		history: 'db3/model-migrations', original: '\t\t\tbody,\n',
		blocked: '\t\t\tdb.Text("reviewState", db.TextOptions{Column: "review_state", Required: true, Max: 16}),\n',
		expanded: '\t\t\tdb.Text("reviewCode", db.TextOptions{Column: "review_code", Max: 32}),\n'
			+ '\t\t\tdb.Text("reviewState", db.TextOptions{Column: "review_state", Required: true, Max: 16, Default: &reviewDefault}),\n',
	},
	Rust: {
		model: 'src/schema.rs', table: 'demo_notes',
		history: 'db3/model-migrations', original: '\t\t\tField::new("summary", TextField::default()),',
		blocked: '\t\t\tField::new("reviewState", StringField::new(16)).column("review_state").required(),\n',
		expanded: '\t\t\tField::new("reviewCode", StringField::new(32)).column("review_code").indexed(),\n'
			+ '\t\t\tField::new("reviewState", StringField::new(16)).column("review_state").required().default(FieldValue::Text("draft".into())),\n',
	},
};

/** Lists only committed artifacts, ignoring the planner's transient source lock. */
async function history(edition, project) {
	const files = await readdir(resolve(project, edition.history)).catch(error => {
		if (error.code !== 'ENOENT') throw error;
		return [];
	});
	return files.filter(file => !file.startsWith('.')).sort();
}

/** Supplies loopback services and synthetic accounts independently of the checkout's settings. */
function environment(database, origin, directory) {
	const port = new URL(origin).port;
	const env = {
		...process.env, NODE_ENV: 'test', DB_CONNECTION: 'mariadb',
		APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: port, DB3_DEMO_PORT: port,
		DATABASE_URL: database.toString(), DB3_DEMO_DATABASE_URL: database.toString(),
		DB_HOST: access.host, DB_PORT: String(access.port), DB_DATABASE: database.pathname.slice(1),
		DB_USER: access.user, DB_PASSWORD: access.password,
		DB3_DATABASE_DSN: access.user + ':' + access.password + '@tcp(' + access.host + ':' + access.port + ')' + database.pathname + '?parseTime=true',
		DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: resolve(directory, 'files'),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		DB3_DEMO_AI_MODE: 'simulated', OPENAI_API_KEY: '', DB3_AI_API_KEY: '', STRIPE_SECRET_KEY: '', DB3_NOTES_CACHE_STORE: 'memory',
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', DB3_NOTES_WORKFLOW_WEBHOOKS: '',
		DB3_NOTES_STRIPE_WEBHOOK_SECRET: '', DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '',
		DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '', DB3_NOTES_WEB_PUSH: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	return env;
}

/** Adds code-owned fields with the same semantics through each edition's field declarations. */
function editModel(edition, base, fields) {
	assert.equal(base.split(edition.original).length, 2, `${edition.name} Notes model fixture lost its field anchor`);
	let next = base.replace(edition.original, fields + edition.original);
	if (edition.name === 'Go' && fields === edition.expanded) {
		const model = 'func defineNoteModel(identityTable string) *db.Model {';
		const index = '{Name: "owner_id", Columns:';
		assert.ok(next.includes(model) && next.includes(index), 'Go Notes model fixture lost its model or index anchor');
		next = next.replace(model, model + '\n\treviewDefault := "draft"');
		next = next.replace(index, '{Name: "notes_review_code", Columns: []string{"reviewCode"}},\n\t\t\t' + index);
	}
	return next;
}

/** Confirms cleanup requires a previously applied retirement on the existing database. */
async function retire(edition, oldRuntime, project, env, make, run, connection) {
	assert.equal((await make(oldRuntime, ['review_retirement', '--retire'])).generated, true);
	const retiring = resolve(root, edition.name, 'retiring');
	await stageMigrationProject(edition, retiring, project);
	assert.equal((await make(oldRuntime, ['review_cleanup', '--drop-retired'])).generated, true);
	assert.equal((await make(oldRuntime, ['review_cleanup', '--drop-retired'])).generated, false);
	await run(oldRuntime, ['db:migrate'], 1);
	assert.equal((await connection.query('SELECT review_state FROM ??', [edition.table]))[0].length, 2);
	await command(edition, oldRuntime, retiring, env, ['db:migrate']);
	await run(oldRuntime, ['db:migrate']);
	assert.equal(JSON.parse(await run(oldRuntime, ['db:check'])).matches, true);
	const [columns] = await connection.query('SHOW COLUMNS FROM ??', [edition.table]);
	assert.ok(columns.every(column => !['review_state', 'review_code'].includes(column.Field)));
	assert.deepEqual((await connection.query('SELECT title FROM ?? ORDER BY title', [edition.table]))[0],
		[{ title: 'Before schema expansion' }, { title: 'Previous release can still write' }]);
}

/** Exercises generation and normal release behavior against saved Notes records. */
async function exercise(admin, edition) {
	const folder = resolve(root, edition.name);
	const old = resolve(folder, 'old');
	const project = resolve(folder, 'project');
	await mkdir(folder);
	await stageMigrationProject(edition, old);
	await stageMigrationProject(edition, project);
	const oldRuntime = edition.command ?? await buildMigrationNotes(edition, old, resolve(folder, 'old-notes'));
	const schema = 'db3_model_migration_' + randomBytes(6).toString('hex');
	const database = new URL(endpoint);
	database.protocol = 'mysql:';
	database.pathname = '/' + schema;
	const origin = 'http://127.0.0.1:' + await availablePort();
	const env = environment(database, origin, resolve(folder, 'data'));
	const original = await readFile(resolve(project, edition.model), 'utf8');
	/** Runs the current checkout's ordinary Notes command. */
	const run = (runtime, args, exit) => command(edition, runtime, project, env, args, exit);
	/** Reads the common source-generation receipt and its exit code. */
	const make = async (runtime, args = [], exit) => JSON.parse(await run(runtime, ['db:make-migration', ...args], exit));
	await admin.query('CREATE DATABASE ?? DEFAULT CHARACTER SET utf8mb4', [schema]);
	let connection;
	let stop;
	let stopUpdated;
	try {
		connection = await createConnection({ ...access, database: schema });
		assert.equal((await make(oldRuntime)).generated, false);
		await command(edition, oldRuntime, old, env, ['db:migrate']);
		assert.equal(JSON.parse(await command(edition, oldRuntime, old, env, ['db:check'])).matches, true);
		stop = await start({ ...edition, command: oldRuntime, cwd: old, env });
		const account = await request(origin, '/api/register', 201, {
			method: 'POST', body: { name: 'Schema reviewer', email: 'model-review@example.test', password: 'Disposable notes review 1!' },
		});
		const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie: account.cookie,
			body: { title: 'Before schema expansion', body: 'An existing note written by the previous release.' } });
		const before = await history(edition, project);
		await writeFile(resolve(project, edition.model), editModel(edition, original, edition.blocked));
		const blocked = await buildMigrationNotes(edition, project, resolve(folder, 'blocked-notes'));
		assert.equal((await make(blocked, ['unsafe_review_state'], 1)).blocked, true);
		assert.deepEqual(await history(edition, project), before);
		await writeFile(resolve(project, edition.model), editModel(edition, original, edition.expanded));
		const updated = await buildMigrationNotes(edition, project, resolve(folder, 'expanded-notes'));
		await command(edition, updated, project, { ...env, NODE_ENV: 'production' }, ['db:make-migration'], 1);
		assert.equal((await make(updated, ['expand_review_fields'])).generated, true);
		assert.equal((await history(edition, project)).length, before.length + 1);
		assert.equal((await make(updated, ['expand_review_fields'])).generated, false);
		assert.equal((await connection.query("SHOW COLUMNS FROM ?? LIKE 'review_code'", [edition.table]))[0].length, 0);
		await run(updated, ['db:check'], 1);
		await run(updated, ['db:migrate']);
		await run(updated, ['db:migrate']);
		assert.equal(JSON.parse(await run(updated, ['db:check'])).matches, true);
		const oldReport = JSON.parse(await command(edition, oldRuntime, old, env, ['db:check'], 1));
		assert.equal(oldReport.compatible, true);
		await request(origin, '/api/notes', 201, { method: 'POST', cookie: account.cookie,
			body: { title: 'Previous release can still write', body: 'A note created after expansion.' } });
		assert.deepEqual((await connection.query('SELECT review_code, review_state FROM ?? ORDER BY title', [edition.table]))[0],
			[{ review_code: null, review_state: 'draft' }, { review_code: null, review_state: 'draft' }]);
		await connection.query('ALTER TABLE ?? MODIFY COLUMN review_code VARCHAR(4) NULL', [edition.table]);
		const drift = JSON.parse(await run(updated, ['db:check'], 1));
		assert.equal(drift.matches, false);
		assert.equal(drift.compatible, false);
		assert.match(JSON.stringify(drift), /review_code/);
		await connection.query('ALTER TABLE ?? MODIFY COLUMN review_code VARCHAR(32) NULL', [edition.table]);
		await connection.query('ALTER TABLE ?? RENAME COLUMN review_code TO renamed_review_code', [edition.table]);
		const missing = JSON.parse(await run(updated, ['db:check'], 1));
		assert.equal(missing.matches, false);
		assert.equal(missing.compatible, false);
		await connection.query('ALTER TABLE ?? RENAME COLUMN renamed_review_code TO review_code', [edition.table]);
		assert.equal(JSON.parse(await run(updated, ['db:check'])).matches, true);
		const updatedPort = String(await availablePort());
		const updatedOrigin = 'http://127.0.0.1:' + updatedPort;
		stopUpdated = await start({ ...edition, command: updated, cwd: project, env: {
			...env, APP_ORIGIN: updatedOrigin, PORT: updatedPort, DB3_DEMO_PORT: updatedPort,
		} });
		const { data: { note: saved } } = await request(updatedOrigin, '/api/notes/' + note.id, 200, { cookie: account.cookie });
		for (const key of ['id', 'title', 'body']) assert.equal(saved[key], note[key]);
		assert.equal((await stopUpdated()).code, 0);
		stopUpdated = undefined;
		assert.equal((await stop()).code, 0);
		stop = undefined;
		await writeFile(resolve(project, edition.model), original);
		await retire(edition, oldRuntime, project, env, make, run, connection);
		console.log(edition.name + ' Notes verified generated model migrations, compatible expansion, drift and staged cleanup.');
	} finally {
		try { await stopUpdated?.(); } finally {
			try { await stop?.(); } finally {
				try { await connection?.end(); } finally { await admin.query('DROP DATABASE ??', [schema]); }
			}
		}
	}
}

let admin;
try {
	admin = await createConnection(access);
	for (const role of migrationNotesEditions(go, rust)) {
		const edition = { ...role, ...fields[role.name] };
		if (edition.name === 'Rust' && !edition.packaged) edition.model = 'apps/demo/' + edition.model;
		await verifyCompatibilityCase('data.notes-model-migrations.v1', edition.name, () => exercise(admin, edition));
	}
} finally {
	try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
}
