import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import {
	buildNotesAuthoringProject as buildMigrationNotes, migrationNotesCommand as command,
	notesAuthoringEditions as migrationNotesEditions, stageNotesAuthoringProject as stageMigrationProject,
} from './notes-authoring-projects.mjs';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { authorNotesReversal, verifyNotesFeatureLifecycle } from './verify-notes-feature-lifecycle.mjs';

const parameters = process.argv.slice(2);
const cloudLifecycle = parameters.length === 4 && parameters.at(-1) === '--cloud-lifecycle';
const [goCheckout, rustCheckout, ...options] = parameters.slice(cloudLifecycle ? 1 : 0);
assert.ok(goCheckout && rustCheckout && (cloudLifecycle || options.length === 0),
	'Use test-notes-app-migrations.mjs GO_CHECKOUT RUST_CHECKOUT or CLOUD_CHECKOUT GO_CHECKOUT RUST_CHECKOUT --cloud-lifecycle.');
const endpoint = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(endpoint.protocol) && endpoint.hostname === '127.0.0.1',
	'Use disposable loopback MariaDB.');
const login = { host: endpoint.hostname, port: Number(endpoint.port || 3306), user: decodeURIComponent(endpoint.username),
	password: decodeURIComponent(endpoint.password), connectTimeout: 5000 };
const fixture = JSON.parse(await readFile(new URL('fixtures/app-model-migration-v1.json', import.meta.url), 'utf8'));
const localFeature = join('apps', fixture.app);
const fields = {
	TypeScript: { model: join(localFeature, 'App.ts'),
		versionFile: join(localFeature, 'manifest.json'), history: join(localFeature, 'database/migrations'), host: 'server/database',
		modelField: 'label: field.string(', makeField: required => `\t\t${fixture.field.name}: field.string({ length: ${fixture.field.length}, required: ${required} }),\n` },
	Go: { model: 'apps/notes/review_labels.go', versionFile: 'apps/notes/review_labels.go',
		history: join('db3/app-migrations', fixture.app), host: 'db3/model-migrations', modelField: 'db.Text("label"',
		makeField: required => `\t\t\tdb.Text("${fixture.field.name}", db.TextOptions{Required: ${required}, Max: ${fixture.field.length}}),\n` },
	Rust: { model: 'src/review_labels.rs', versionFile: 'src/review_labels.rs',
		history: join('db3/app-migrations', fixture.app), host: 'db3/model-migrations', modelField: 'Field::new("label"',
		makeField: required => `\t\t\tField::new("${fixture.field.name}", StringField::new(${fixture.field.length}))${required ? '.required()' : ''},\n` },
};

/** Verifies that previously committed migration sources have kept their original bytes. */
async function fingerprints(path) {
	const entries = await readdir(path, { recursive: true });
	const sources = entries.filter(file => /\.(?:json|mjs|ts|sql)$/.test(file)).sort();
	return Object.fromEntries(await Promise.all(sources.map(async file => [file,
		createHash('sha256').update(await readFile(join(path, file))).digest('hex'),
	])));
}

/** Adds the same field through each language's ordinary model declaration. */
function addField(edition, model, required) {
	const index = model.indexOf(edition.modelField);
	assert.ok(index >= 0);
	const line = model.lastIndexOf('\n', index) + 1;
	return model.slice(0, line) + edition.makeField(required) + model.slice(line);
}

/** Builds the same reviewed native migration into a release without its editable history on disk. */
async function embedArtifact(edition, project, artifact, history) {
	const model = join(project, edition.model);
	const file = basename(artifact);
	let code = await readFile(model, 'utf8');
	if (edition.name === 'Go') {
		const folder = join(dirname(model), 'review_label_assets');
		await mkdir(folder);
		await cp(artifact, join(folder, file));
		assert.ok(code.includes('_ "embed"') && code.includes('ModelMigrations{Baseline:'));
		code = code.replace('_ "embed"', '"embed"\n\t"io/fs"')
			.replace('ModelMigrations{Baseline:', 'ModelMigrations{Assets: reviewLabelAssets(), Baseline:') + `
//go:embed review_label_assets/*.json
var reviewLabelArchive embed.FS

// reviewLabelAssets exposes the packaged migration files at their immutable names.
func reviewLabelAssets() fs.FS {
	assets, err := fs.Sub(reviewLabelArchive, "review_label_assets")
	if err != nil {
		panic(err)
	}
	return assets
}
`;
	} else {
		assert.ok(code.includes('assets: None,'));
		await cp(artifact, join(dirname(model), '../assets', file));
		code = code.replace('assets: None,', `assets: Some(&[(${JSON.stringify(file)}, include_bytes!("../assets/${file}"))]),`);
	}
	await writeFile(model, code);
	await rm(history, { recursive: true });
}

/** Exercises offline authoring and independent installation around the same retained MariaDB row. */
async function exercise(admin, edition, location) {
	const project = join(location, 'source');
	await stageMigrationProject(edition, project);
	const schema = 'db3_feature_model_' + randomBytes(6).toString('hex');
	const database = new URL(endpoint);
	database.protocol = 'mysql:';
	database.pathname = '/' + schema;
	const env = { ...process.env, NODE_ENV: 'test', DB_CONNECTION: 'mariadb', DATABASE_URL: database.href,
		DB3_DEMO_DATABASE_URL: database.href, DB3_DATABASE_DSN: `${login.user}:${login.password}@tcp(${login.host}:${login.port})/${schema}?parseTime=true`,
		APP_ORIGIN: 'http://127.0.0.1:5173', APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		DB3_DEMO_DATA_ROOT: join(location, 'data'), APP_ADMIN_USER_ID: '', APPS_MANAGE_ONLINE: '',
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '', DB3_DEMO_AI_MODE: 'simulated', STRIPE_SECRET_KEY: '', DB3_NOTES_STRIPE_WEBHOOK_SECRET: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
		DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_WEB_PUSH: '',
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false' };
	const offline = { ...env, DATABASE_URL: 'mysql://fixture@127.0.0.1:9/db3_unavailable',
		DB3_DEMO_DATABASE_URL: 'invalid', DB3_DATABASE_DSN: 'invalid' };
	const binary = join(location, 'notes');
	let runtime = edition.command ?? await buildMigrationNotes(edition, project, binary);
	const history = join(project, edition.history);
	const host = join(project, edition.host);
	await mkdir(history, { recursive: true });
	await mkdir(host, { recursive: true });
	const originalHost = await fingerprints(host);
	const originalHistory = await fingerprints(history);
	/** Invokes offline generation with no reachable database. */
	const make = async (args = [], status = 0) => JSON.parse(await command(edition, runtime, project, offline,
		['apps:make-migration', fixture.app, ...args], status));
	/** Runs the normal application console with its disposable database. */
	const run = (args, status = 0) => command(edition, runtime, project, env, args, status);
	await command(edition, runtime, project, offline, ['apps:make-migration', 'unregistered_feature'], 1);
	await command(edition, runtime, project, { ...offline, NODE_ENV: 'production' }, ['apps:make-migration', fixture.app], 1);
	assert.deepEqual(await fingerprints(history), originalHistory);
	assert.equal((await make()).generated, false);
	const model = join(project, edition.model);
	const originalModel = await readFile(model, 'utf8');
	await admin.query('CREATE DATABASE ?? DEFAULT CHARACTER SET utf8mb4', [schema]);
	let connection;
	try {
		connection = await createConnection({ ...login, database: schema });
		await run(['db:migrate']);
		const [beforeInstall] = await connection.query('SHOW TABLES LIKE ?', [fixture.table]);
		assert.deepEqual(beforeInstall, [], 'a host migration must leave the feature uninstalled');
		await run(['apps:install', fixture.app]);
		await connection.query('INSERT INTO ?? (id,label) VALUES (?,?)', [fixture.table, fixture.row.id, fixture.row.label]);
		const previous = cloudLifecycle ? { cwd: join(location, 'previous'), command: runtime } : undefined;
		if (previous) {
			await stageMigrationProject(edition, previous.cwd, project);
			if (runtime === binary) {
				previous.command = join(location, 'previous-notes');
				await cp(binary, previous.command);
			}
		}
		await writeFile(model, addField(edition, originalModel, true));
		runtime = await buildMigrationNotes(edition, project, binary);
		const blocked = await make(['require_colour']);
		assert.equal(blocked.blocked, true);
		assert.deepEqual(await fingerprints(history), originalHistory);
		await writeFile(model, addField(edition, originalModel, false));
		const manifest = join(project, edition.versionFile);
		const versioned = await readFile(manifest, 'utf8');
		assert.ok(versioned.includes(fixture.initialVersion));
		await writeFile(manifest, versioned.replace(fixture.initialVersion, fixture.upgradeVersion));
		runtime = await buildMigrationNotes(edition, project, binary);
		const generated = await make([fixture.migration]);
		assert.equal(generated.generated, true);
		const artifact = resolve(project, generated.file);
		assert.equal(dirname(await realpath(artifact)), await realpath(history));
		assert.ok(basename(artifact).includes(fixture.migration));
		assert.match(await readFile(artifact, 'utf8'), new RegExp(fixture.table));
		const next = await fingerprints(history);
		for (const [file, hash] of Object.entries(originalHistory)) assert.equal(next[file], hash);
		assert.equal(Object.keys(next).length, Object.keys(originalHistory).length + 1);
		assert.equal((await make()).generated, false);
		assert.deepEqual(await fingerprints(history), next);
		assert.deepEqual(await fingerprints(host), originalHost);
		const [pending] = await connection.query('SHOW COLUMNS FROM ?? LIKE ?', [fixture.table, fixture.field.name]);
		assert.deepEqual(pending, [], 'source generation must leave the database untouched');
		if (previous) {
			await authorNotesReversal(edition, artifact, fixture.table, fixture.field.name);
			await verifyNotesFeatureLifecycle({ edition, fixture, previous,
				replacement: { cwd: project, command: runtime }, env, connection });
			return;
		}
		await run(['apps:install', fixture.app]);
		const [rows] = await connection.query('SELECT id,label,?? FROM ??', [fixture.field.name, fixture.table]);
		assert.deepEqual(rows, [{ ...fixture.row, [fixture.field.name]: null }]);
		await run(['apps:uninstall', fixture.app]);
		if (edition.name !== 'TypeScript') {
			await embedArtifact(edition, project, artifact, history);
			runtime = await buildMigrationNotes(edition, project, binary);
			await command(edition, runtime, project, offline, ['apps:make-migration', fixture.app], 1);
		}
		await run(['apps:install', fixture.app]);
		assert.deepEqual((await connection.query('SELECT id,label FROM ??', [fixture.table]))[0], [fixture.row]);
		console.log(edition.name + ' generated and installed a feature-only migration while preserving existing feature data.');
	} finally {
		try { await connection?.end(); } finally { await admin.query('DROP DATABASE ??', [schema]); }
	}
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'db3-app-model-migrations-')));
let admin;
try {
	admin = await createConnection(login);
	for (const role of migrationNotesEditions(goCheckout, rustCheckout)) {
		const edition = { ...role, ...fields[role.name] };
		if (edition.name === 'Rust' && !edition.packaged) {
			edition.model = 'apps/demo/' + edition.model;
			edition.versionFile = edition.model;
		}
		const location = join(root, edition.name);
		await mkdir(location);
		await verifyCompatibilityCase(cloudLifecycle ? 'cloud.feature-migration-lifecycle.v1' : 'data.notes-feature-migrations.v1',
			edition.name, () => exercise(admin, edition, location));
		await rm(location, { recursive: true, force: true });
	}
} finally {
	try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
}
