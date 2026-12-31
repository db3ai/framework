import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { listStarterFiles } from '../packages/create/src/starterFiles.mjs';
import { copySources } from './native/files.mjs';
import { buildNotesAuthoringProject, notesAuthoringEditions, stageNotesAuthoringProject } from './notes-authoring-projects.mjs';
import { prepare, preparedNativeNotes, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { stageNativeEditions } from './stage-native-editions.mjs';

const [goArg, rustArg, ...options] = process.argv.slice(2);
assert.ok(goArg && rustArg && (options.length === 0 || options.length === 1 && options[0] === '--durable'));
const durable = options.includes('--durable');
const go = resolve(goArg);
const rust = resolve(rustArg);
const typescript = fileURLToPath(new URL('..', import.meta.url));
const starter = resolve(typescript, 'apps/starter');
const db3 = resolve(typescript, 'packages/app/bin/db3.mjs');
const creator = resolve(typescript, 'packages/create/bin/create.mjs');
const fixture = JSON.parse(await readFile(new URL('fixtures/queue-job-generation-v1.json', import.meta.url), 'utf8'));
const owner = await realpath(await mkdtemp(resolve(tmpdir(), 'db3-job-generation-')));
const target = resolve(rust, process.env.CARGO_TARGET_DIR || 'target');
const runFile = promisify(execFile);
const toolchain = {
	...process.env, GOWORK: 'off', CARGO_TARGET_DIR: target,
	GOFLAGS: [process.env.GOFLAGS, '-modcacherw'].filter(Boolean).join(' '),
};
const isolated = {
	...toolchain, DATABASE_URL: 'disabled', DB3_DEMO_DATABASE_URL: 'disabled', DB3_DATABASE_DSN: 'disabled',
	APP_ORIGIN: 'invalid', OPENAI_API_KEY: '', DB3_AI_API_KEY: '', STRIPE_SECRET_KEY: '', QUEUE_NAME: 'invalid queue?',
};
const baseline = durable && preparedNativeNotes();
const authoringEditions = baseline ? notesAuthoringEditions(go, rust) : [];

/** Copies the selected Notes project so generation and edits stay out of the candidate. */
async function project(edition, release) {
	const name = 'generated-job-' + edition;
	const cwd = resolve(owner, name);
	const authoring = authoringEditions.find(item => item.name.toLowerCase() === edition);
	if (authoring) {
		await stageNotesAuthoringProject(authoring, cwd);
	} else if (release && edition !== 'typescript') {
		prepare('Generate Notes ' + edition, process.execPath, [creator, name, '--edition', edition, '--release', release], owner, toolchain);
	} else {
		await mkdir(cwd);
		if (durable) {
			await copySources(starter, cwd, await listStarterFiles(starter));
			await symlink(resolve(typescript, 'node_modules'), resolve(cwd, 'node_modules'), 'dir');
		}
	}
	const app = {
		edition, cwd, authoring, job: fixture.job, ...fixture.editions[edition],
		source: authoring && edition === 'rust' && !authoring.packaged ? resolve(cwd, 'apps/demo') : cwd,
		command: edition === 'typescript' ? process.execPath : resolve(owner, 'notes-' + edition),
		prefix: authoring?.prefix ?? (edition === 'typescript' ? [db3] : []),
	};
	if (authoring && edition !== 'typescript') await copyFile(authoring.command, app.command);
	return app;
}

/** Builds the actual Notes executable from a checkout or its generated project. */
async function build(app) {
	if (app.authoring) {
		await buildNotesAuthoringProject(app.authoring, app.cwd, app.command);
		return;
	}
	if (app.edition === 'go') {
		const args = ['build', '-mod=readonly', '-o', app.command, './cmd/db3-notes'];
		prepare('Build Go Notes', durable ? 'sh' : 'go', durable ? ['scripts/go.sh', ...args] : args, durable ? app.cwd : go, toolchain);
	}
	if (app.edition === 'rust') {
		const args = ['build', '--locked', '--no-default-features'];
		prepare('Build Rust Notes', 'cargo', durable ? args : [...args, '-p', 'db3-demo'], durable ? app.cwd : rust, toolchain);
		await copyFile(resolve(target, 'debug/db3-demo'), app.command);
	}
}

/** Runs the real console command with bounded output and no process-global environment mutation. */
function consoleCall(app, args, env = isolated) {
	const result = spawnSync(app.command, [...app.prefix, ...args], { cwd: app.cwd, env, encoding: 'utf8', timeout: 35_000 });
	assert.ifError(result.error);
	return result;
}

/** Asserts a command succeeded and returns its transcript for workflow verification. */
function succeeds(result) {
	assert.equal(result.status, 0, result.stdout + result.stderr);
	return result.stdout + result.stderr;
}

/** Verifies offline admission, collision safety, and one winner for concurrent creates. */
async function verifyGenerator(app) {
	const command = 'queue:make-job';
	assert.match(succeeds(consoleCall(app, [command, '--help'])), /queue:make-job/);
	for (const name of ['', ...fixture.invalidNames]) {
		const result = consoleCall(app, name ? [command, name] : [command]);
		assert.equal(result.status, 1, name);
	}
	const file = resolve(app.source, app.path);
	await assert.rejects(stat(file), { code: 'ENOENT' });
	const previous = await readdir(dirname(file)).catch(error => {
		if (error.code === 'ENOENT') return [];
		throw error;
	});
	assert.ok(succeeds(consoleCall(app, [command, fixture.name])).includes(file));
	const template = await readFile(file, 'utf8');
	assert.ok(template.includes(fixture.name));
	assert.match(template, /requires a message/);
	assert.match(template, /Implement .*before dispatching this job/);
	const edited = template + '\n// Retain this application-owned edit.\n';
	await writeFile(file, edited);
	assert.equal(consoleCall(app, [command, fixture.name]).status, 1);
	assert.equal(await readFile(file, 'utf8'), edited);
	const racing = await Promise.allSettled([0, 1].map(() => runFile(app.command,
		[...app.prefix, command, fixture.concurrentName], { cwd: app.cwd, env: isolated, timeout: 35_000 })));
	assert.equal(racing.filter(result => result.status === 'fulfilled').length, 1);
	assert.match(await readFile(resolve(app.source, app.concurrentPath), 'utf8'), /ReadHTTPStatusJob/);
	const added = [file, resolve(app.source, app.concurrentPath)].map(path => path.slice(dirname(file).length + 1));
	assert.deepEqual((await readdir(dirname(file))).sort(), [...previous, ...added].sort());
	console.log(app.edition + ' created its job offline and preserved existing source under competing requests.');
}

/** Changes one unique anchor in the disposable source to model an explicit app registration. */
async function replace(app, file, before, after) {
	const path = resolve(app.source, file);
	const text = await readFile(path, 'utf8');
	assert.equal(text.split(before).length, 2, 'Expected one editable anchor in ' + file);
	await writeFile(path, text.replace(before, () => after));
}

/** Declares the generated job in the independently installable Review Labels feature. */
async function register(app) {
	switch (app.edition) {
		case 'typescript':
			await replace(app, app.path, `static jobName = '${fixture.name}'`, `static jobName = '${app.job}'`);
			await replace(app, 'apps/review_labels/App.ts', "import { ActiveRecord } from '@db3.ai/app/db';",
				"import { ActiveRecord } from '@db3.ai/app/db';\nimport { ReviewSavedNoteJob } from '../../server/jobs/ReviewSavedNoteJob';");
			await replace(app, 'apps/review_labels/App.ts', '\tstatic override models = [Label];',
				'\tstatic override models = [Label];\n\tstatic override jobs = [ReviewSavedNoteJob];');
			break;
		case 'go': {
			await replace(app, app.path, `Name: "${fixture.name}"`, `Name: "${app.job}"`);
			const module = (await readFile(resolve(app.cwd, 'go.mod'), 'utf8')).match(/^module\s+(\S+)/m)?.[1];
			assert.ok(module, 'The generated Go project declares its module name.');
			const feature = 'apps/notes/review_labels.go';
			await replace(app, feature, 'import (\n\t_ "embed"',
				`import (\n\t"context"\n\t_ "embed"\n\n\t"${module}/jobs"\n\t"github.com/db3ai/framework-go/queue"`);
			await replace(app, feature, '\treturn apps.Definition{', `\tjob, handle := jobs.ReviewSavedNoteJob()
	return apps.Definition{
		Jobs: []queue.JobType{job},
		JobHandlers: map[queue.JobType]apps.JobHandler{
			job: {Run: func(ctx context.Context, _ apps.JobContext, delivery queue.Job) error { return handle(ctx, delivery) }},
		},`);
			break;
		}
		case 'rust':
			await replace(app, 'src/lib.rs', 'mod schema;', 'mod schema;\n#[path = "jobs/review_saved_note_job.rs"]\nmod generated_job;');
			await replace(app, 'src/review_labels.rs', '\tOk(feature)',
				'\tfeature.jobs.push(crate::generated_job::definition());\n\tOk(feature)');
			break;
	}
}

/** Implements an observable effect using the generated job's validated message. */
async function implement(app) {
	switch (app.edition) {
		case 'typescript':
			await replace(app, app.path, "throw new Error('Implement ReviewSavedNoteJob.handle() before dispatching this job.');",
				'console.log(this.data.message);');
			break;
		case 'go':
			await replace(app, app.path, '"errors"', '"errors"\n\t"fmt"');
			await replace(app, app.path, 'if _, err := ParseReviewSavedNoteJobData(job.Payload); err != nil {',
				'data, err := ParseReviewSavedNoteJobData(job.Payload)\n\tif err != nil {');
			await replace(app, app.path, 'return errors.New("Implement ReviewSavedNoteJob handler before dispatching this job.")',
				'fmt.Println(data.Message)\n\treturn nil');
			break;
		case 'rust':
			await replace(app, app.path, 'let _data = match', 'let data = match');
			await replace(app, app.path, 'JobOutcome::Retry("Implement ReviewSavedNoteJob handler before dispatching this job.".into())',
				'println!("{}", data.message);\n\tJobOutcome::Success');
			break;
	}
}

/** Reads the exact retained error and completion from the edition's real MariaDB queue. */
async function queueState(admin, app, schema, lane) {
	if (app.edition === 'typescript') {
		const [failed] = await admin.query('SELECT exception AS detail FROM ??.jobs_failed WHERE queue=?', [schema, lane]);
		const [pending] = await admin.query('SELECT id FROM ??.jobs WHERE queue=?', [schema, lane]);
		return { failed, pending, completed: [] };
	}
	const go = app.edition === 'go';
	const column = go ? 'state' : 'status';
	const [rows] = await admin.query('SELECT ?? AS state, last_error AS detail FROM ??.?? WHERE ??=?',
		[column, schema, go ? 'db3_go_jobs' : 'db3_queue_jobs', go ? 'queue_name' : 'queue', lane]);
	return { failed: rows.filter(row => row.state === 'failed'), pending: rows.filter(row => ['pending', 'waiting'].includes(row.state)),
		completed: rows.filter(row => row.state === 'succeeded') };
}

/** Exercises unfinished and authored handlers through independently launched Notes workers. */
async function verifyQueue(app, admin, base) {
	const schema = 'db3_job_fixture_' + randomBytes(8).toString('hex');
	const database = new URL(base);
	database.pathname = '/' + schema;
	const env = { ...toolchain, NODE_ENV: 'development', DB_CONNECTION: 'mariadb',
		DATABASE_URL: database.href, DB3_DEMO_DATABASE_URL: database.href,
		DB3_DATABASE_DSN: decodeURIComponent(base.username) + ':' + decodeURIComponent(base.password) + '@tcp(' + database.host + ')/' + schema + '?parseTime=true',
		APP_ORIGIN: 'http://127.0.0.1:3000', APP_KEY: '', OPENAI_API_KEY: '', DB3_AI_API_KEY: '', STRIPE_SECRET_KEY: '',
		QUEUE_DRIVER: 'database', QUEUE_NAME: '', DB3_DEMO_AI_MODE: 'simulated',
		DB3_DEMO_DATA_ROOT: resolve(app.cwd, 'var'), DB3_NOTES_FILES: resolve(app.cwd, 'var/files'),
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
		DB3_NOTES_CACHE_STORE: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_CACHE_NAMESPACE: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', PLATFORM_LOG_DEVTOOLS: '0',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	await admin.query('CREATE DATABASE ??', [schema]);
	try {
		await register(app);
		await build(app);
		const migrate = app.edition === 'go' ? '-migrate' : app.edition === 'rust' ? '--migrate' : 'db:migrate';
		succeeds(consoleCall(app, [migrate], env));

		const lane = 'generated-jobs';
		const dispatch = (payload, queue = lane) => consoleCall(app, ['queue:dispatch', app.job, JSON.stringify(payload), '--queue=' + queue, '--tries=1'], env);
		const work = (queue = lane) => consoleCall(app, ['queue:work', '--queue=' + queue, '--once'], env);
		assert.notEqual(dispatch(fixture.data).status, 0, 'A feature must be installed before admitting its job.');
		assert.equal((await queueState(admin, app, schema, lane)).pending.length, 0);
		succeeds(consoleCall(app, ['apps:install', fixture.feature], env));
		assert.match(succeeds(dispatch(fixture.data)), /Dispatched/);
		succeeds(work());
		const before = await queueState(admin, app, schema, lane);
		assert.equal(before.failed.length, 1);
		assert.match(before.failed[0].detail, /Implement ReviewSavedNoteJob/);
		assert.equal(before.pending.length, 0);

		await implement(app);
		await build(app);
		succeeds(dispatch(fixture.data));
		assert.ok(succeeds(work()).includes(fixture.data.message));
		const after = await queueState(admin, app, schema, lane);
		assert.equal(after.failed.length, 1);
		assert.equal(after.pending.length, 0);
		if (app.edition !== 'typescript') assert.equal(after.completed.length, 1);

		for (const [index, payload] of fixture.invalidData.entries()) {
			const testLane = 'generated-invalid-' + index;
			const invalid = dispatch(payload, testLane);
			if (invalid.status === 0) {
				succeeds(work(testLane));
				const rejected = await queueState(admin, app, schema, testLane);
				assert.equal(rejected.failed.length, 1);
				assert.match(rejected.failed[0].detail, /requires a message/);
			} else {
				assert.match(invalid.stderr, /requires a message/);
			}
		}
		succeeds(consoleCall(app, ['apps:uninstall', fixture.feature], env));
		assert.notEqual(dispatch(fixture.data).status, 0, 'An uninstalled feature must refuse new deliveries.');
		assert.deepEqual(await queueState(admin, app, schema, lane), after);
		console.log(app.edition + ' Notes ran the installed job and kept its receipts after uninstall.');
	} finally {
		await admin.query('DROP DATABASE ??', [schema]);
	}
}

let admin;
try {
	let release;
	let base;
	if (durable) {
		base = new URL(process.env.DB3_TEST_DATABASE_URL);
		assert.ok(['mysql:', 'mariadb:'].includes(base.protocol) && base.hostname === '127.0.0.1', 'Use disposable MariaDB on loopback.');
		if (!baseline) release = process.env.DB3_TEST_JOB_GENERATOR_RELEASE || await stageNativeEditions(go, rust, resolve(owner, 'release'));
		admin = await createConnection({ host: base.hostname, port: Number(base.port), user: decodeURIComponent(base.username),
			password: decodeURIComponent(base.password), connectTimeout: 5_000 });
	}
	for (const edition of ['typescript', 'go', 'rust']) {
		const app = await project(edition, release);
		/** Exercises the generator and, with a database, the authored feature lifecycle. */
		const exercise = async () => {
			if (!app.authoring) await build(app);
			await verifyGenerator(app);
			if (admin) await verifyQueue(app, admin, base);
		};
		if (app.authoring) await verifyCompatibilityCase('workflows.job-generation.v1', app.authoring.name, exercise);
		else await exercise();
		await rm(app.cwd, { recursive: true, force: true });
	}
} finally {
	try { await admin?.end(); } finally { await rm(owner, { recursive: true, force: true }); }
}
