import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import { availablePort, bounded, prepare, request, start } from './notes-process-fixture.mjs';

const [checkout, ...extra] = process.argv.slice(2);
assert.ok(checkout && !extra.length, 'Supply the Go source checkout.');
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Use disposable MariaDB on IPv4 loopback.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1');
const go = resolve(checkout);
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const directory = await mkdtemp(resolve(tmpdir(), 'db3-go-notes-expansion-'));
const schema = 'db3_go_notes_expansion_' + randomBytes(6).toString('hex');
const credentials = {
	host: database.hostname, port: Number(database.port || 3306),
	user: decodeURIComponent(database.username), password: decodeURIComponent(database.password),
};
const schedule = 'demo.workspace-summary';
const schemaFile = resolve(go, 'scheduler/schema.go');
const summaryFile = resolve(go, 'apps/notes/workspace_summary.go');
const reversibleID = '20261212143800_scheduled_queue_lookup';
const reversibleIndex = 'scheduled_queue_lookup';
let admin;
let created = false;
const processes = new Set();

/** Builds a separate Notes release using the original scheduler assets and release declaration. */
async function buildPrevious(binary) {
	const source = await readFile(schemaFile, 'utf8');
	const addition = source.indexOf('}, {\n\tID: "20261212143700_scheduled_job_lookup"');
	const requirements = source.indexOf('}}, migrations.Table{', addition);
	assert.ok(addition >= 0 && requirements > addition, 'Find the approved Notes expansion in the current source.');
	const previous = (source.slice(0, addition) + source.slice(requirements))
		.replace(/^\tIndexes: \[\]migrations\.SchemaIndex.*scheduled_job_lookup.*\n/m, '');
	assert.doesNotMatch(previous, /scheduled_job_lookup/);
	const summary = await readFile(summaryFile, 'utf8');
	const baseline = summary.replace('Version: "1.1.0", APIVersion: 1', 'Version: "1.0.0", APIVersion: 1');
	assert.notEqual(summary, baseline, 'Select the previous compiled feature release.');
	await buildOverlay(binary, previous, baseline);
}

/** Compiles a later fixture release with a new reversible asset and the existing shipped command. */
async function buildReversible(binary) {
	const source = await readFile(schemaFile, 'utf8');
	const marker = '}}, migrations.Table{';
	assert.ok(source.includes(marker));
	const changedSchema = source.replace(marker, `}, {
	ID: "${reversibleID}", Phase: migrations.Expand,
	Up: []string{"ALTER TABLE db3_go_scheduled_occurrences ADD INDEX ${reversibleIndex} (queue_name,job_id)"},
	Down: []string{"ALTER TABLE db3_go_scheduled_occurrences DROP INDEX ${reversibleIndex}"},
${marker}`).replace(
		'Columns: []string{"job_name", "job_id"}}}',
		`Columns: []string{"job_name", "job_id"}}, {Name: "${reversibleIndex}", Columns: []string{"queue_name", "job_id"}}}`,
	);
	const summary = await readFile(summaryFile, 'utf8');
	const revised = summary.replace('Version: "1.1.0", APIVersion: 1', 'Version: "1.2.0", APIVersion: 1');
	assert.notEqual(summary, revised, 'Select the future fixture feature release.');
	await buildOverlay(binary, changedSchema, revised);
}

/** Compiles the fixture-replaced definitions without modifying any source checkout assets. */
async function buildOverlay(binary, schemaSource, summarySource) {
	const schemaOverlay = binary + '-schema.go';
	const summaryOverlay = binary + '-summary.go';
	const overlay = binary + '-overlay.json';
	await writeFile(schemaOverlay, schemaSource);
	await writeFile(summaryOverlay, summarySource);
	await writeFile(overlay, JSON.stringify({ Replace: { [schemaFile]: schemaOverlay, [summaryFile]: summaryOverlay } }));
	prepare('Build Go Notes fixture release', 'go', ['build', '-overlay', overlay, '-o', binary, './cmd/db3-notes'], go);
}

/** Runs a finite operator command using only this fixture's environment. */
function consoleRun(binary, env, ...args) {
	const result = consoleResult(binary, env, ...args);
	assert.equal(result.status, 0, result.error?.message ?? result.stderr);
	return result.stdout.trim();
}

/** Captures the exit status and diagnostics of one isolated operator invocation. */
function consoleResult(binary, env, ...args) {
	const result = spawnSync(binary, args, { cwd: go, env, encoding: 'utf8', timeout: 20_000 });
	assert.ifError(result.error);
	return result;
}

/** Keeps a process-owned shutdown handle until its clean exit is observed. */
async function launch(binary, env, role, onOutput) {
	const ready = role === 'web' ? 'db3 Go Notes ready at' : ['db3 Go Notes worker ready', 'Notes workspace summary relay ready.'];
	const stop = await start({
		name: `Go Notes ${role}`, command: binary, args: [`-role=${role}`], cwd: go, env, ready, onOutput,
	});
	processes.add(stop);
	return async () => {
		assert.equal((await stop()).code, 0);
		processes.delete(stop);
	};
}

/** Observes a committed summary from the existing worker's output without polling MariaDB. */
function watchSummary(...counts) {
	const received = new Map(counts.map(count => [count, Promise.withResolvers()]));
	let tail = '';
	return {
		/** Accepts complete lines from stdout or stderr. */
		output(chunk) {
			const lines = (tail + chunk).split('\n');
			tail = lines.pop();
			for (const line of lines) {
				const match = /^Notes workspace summary: (\d+) saved notes$/.exec(line);
				if (match) received.get(Number(match[1]))?.resolve();
			}
		},
		/** Waits for a worker to report a specified saved-note count. */
		wait(count) {
			return bounded(received.get(count).promise, 8_000, `Worker completed a summary of ${count} saved notes`);
		},
	};
}

/** Reads the actual additive index in the isolated schema while both releases can serve. */
async function scheduledIndex(index = 'scheduled_job_lookup') {
	const [columns] = await admin.query(`SELECT COLUMN_NAME AS col
		FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME='db3_go_scheduled_occurrences'
		AND INDEX_NAME=? ORDER BY SEQ_IN_INDEX`, [schema, index]);
	return columns.map(column => column.col);
}

try {
	const previous = resolve(directory, 'notes-v1');
	const current = resolve(directory, 'notes-v2');
	const reversible = resolve(directory, 'notes-reversible');
	await buildPrevious(previous);
	prepare('Build current Go Notes release', 'go', ['build', '-o', current, './cmd/db3-notes'], go);
	await buildReversible(reversible);
	admin = await createConnection({ ...credentials, connectTimeout: 5_000 });
	await admin.query('CREATE DATABASE ' + schema);
	created = true;
	const common = {
		PATH: process.env.PATH, TMPDIR: directory, HOST: '127.0.0.1', DB_CONNECTION: 'mariadb',
		DB3_DATABASE_DSN: `${credentials.user}:${credentials.password}@tcp(127.0.0.1:${credentials.port})/${schema}?parseTime=true`,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
		DB3_NOTES_FILES: resolve(directory, 'attachments'), DB3_NOTES_REALTIME_TOKEN: randomBytes(32).toString('base64url'),
	};
	const previousPort = String(await availablePort());
	const currentPort = String(await availablePort());
	const olderHost = { ...common, PORT: previousPort, APP_ORIGIN: 'http://127.0.0.1:' + previousPort };
	const newerHost = { ...common, PORT: currentPort, APP_ORIGIN: 'http://127.0.0.1:' + currentPort };
	const olderWorker = { ...olderHost, DB3_NOTES_REALTIME_URL: olderHost.APP_ORIGIN + '/_internal/realtime/publish' };
	const newerWorker = { ...newerHost, DB3_NOTES_REALTIME_URL: newerHost.APP_ORIGIN + '/_internal/realtime/publish' };

	consoleRun(previous, { ...olderHost, DB3_NOTES_WORKSPACE_SUMMARY: '1' }, '-migrate');
	const installed = JSON.parse(consoleRun(previous, olderHost, 'apps:list'))[0];
	assert.deepEqual([installed.version, installed.state], ['1.0.0', 'enabled']);
	assert.deepEqual(await scheduledIndex(), []);
	const stopOldWeb = await launch(previous, olderHost, 'web');
	const { cookie } = await request(olderHost.APP_ORIGIN, '/api/register', 201, { method: 'POST', body: fixture.owner });
	assert.ok(cookie);
	await request(olderHost.APP_ORIGIN, '/api/notes', 201, { method: 'POST', cookie, body: fixture.note });
	const older = watchSummary(1, 2);
	const stopOldWorker = await launch(previous, olderWorker, 'worker', older.output);
	assert.match(consoleRun(previous, olderWorker, 'scheduler:run', schedule), /Queued demo\.workspace-summary/);
	await older.wait(1);
	const future = consoleRun(previous, olderHost, 'scheduler:history', '--status=queued').split('\n')
		.map(line => line.split('\t')).find(row => row[1] === schedule && Date.parse(row[0]) > Date.now());
	assert.ok(future?.[3], 'The previous worker retained its next scheduled delivery.');
	assert.equal(JSON.parse(consoleRun(current, newerHost, 'apps:runtimes')).length, 2);

	consoleRun(current, { ...newerHost, DB3_NOTES_WORKSPACE_SUMMARY: '1' }, '-migrate');
	assert.deepEqual(await scheduledIndex(), [], 'The host migration cannot expand an installed feature.');
	const expanded = JSON.parse(consoleRun(current, newerHost, 'apps:expand', 'workspace-summary'));
	assert.equal(expanded[0].version, '1.1.0');
	assert.deepEqual(await scheduledIndex(), ['job_name', 'job_id']);
	const history = consoleRun(current, newerHost, 'scheduler:history');
	assert.ok(history.split('\n').some(line => line.split('\t')[3] === future[3]), 'Expansion retained the previous delivery.');
	const stopCurrentWeb = await launch(current, newerHost, 'web');
	const oldWrite = { ...fixture.note, title: 'Saved by the previous release after expansion' };
	const note = (await request(olderHost.APP_ORIGIN, '/api/notes', 201, { method: 'POST', cookie, body: oldWrite })).data.note;
	assert.equal((await request(newerHost.APP_ORIGIN, '/api/notes/' + note.id, 200, { cookie })).data.note.title, oldWrite.title);
	assert.match(consoleRun(current, olderWorker, 'scheduler:run', schedule), /Queued demo\.workspace-summary/);
	await older.wait(2);

	await stopOldWorker();
	await stopOldWeb();
	consoleRun(previous, olderHost, '-migrate-check');
	const stopRestartedWeb = await launch(previous, olderHost, 'web');
	assert.equal((await request(olderHost.APP_ORIGIN, '/api/notes/' + note.id, 200, { cookie })).data.note.title, oldWrite.title);
	await request(olderHost.APP_ORIGIN, '/api/notes', 201, {
		method: 'POST', cookie, body: { ...fixture.note, title: 'Saved after restarting the previous binary' },
	});
	const newer = watchSummary(3);
	const stopNewWorker = await launch(current, newerWorker, 'worker', newer.output);
	assert.match(consoleRun(previous, newerWorker, 'scheduler:run', schedule), /Queued demo\.workspace-summary/);
	await newer.wait(3);
	assert.equal(JSON.parse(consoleRun(current, newerHost, 'apps:list'))[0].version, '1.1.0');
	await stopNewWorker();
	await stopRestartedWeb();
	await stopCurrentWeb();
	assert.deepEqual(JSON.parse(consoleRun(current, newerHost, 'apps:runtimes')), []);
	console.log('Go Notes expanded with the old web and worker live, shared work across releases, and restarted the previous binary on the expanded schema.');

	consoleRun(reversible, newerHost, 'apps:expand', 'workspace-summary');
	consoleRun(reversible, newerHost, 'apps:uninstall', 'workspace-summary');
	assert.deepEqual(await scheduledIndex(reversibleIndex), ['queue_name', 'job_id']);
	const [beforeReverse] = await admin.query(`SELECT checksum FROM ${schema}.db3_go_migrations
		WHERE owner='framework/scheduler' AND migration_id=?`, [reversibleID]);
	const checksum = beforeReverse[0]?.checksum;
	assert.match(checksum, /^[a-f0-9]{64}$/);
	await admin.query(`CREATE TRIGGER ${schema}.reject_reverse_ack BEFORE UPDATE ON ${schema}.db3_go_migrations FOR EACH ROW
		BEGIN IF NEW.state='rolled_back' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture rejects acknowledgement'; END IF; END`);
	const failed = consoleResult(reversible, newerHost, 'apps:rollback', 'workspace-summary', '--allow-contract');
	assert.equal(failed.status, 1, failed.stderr);
	assert.ok(failed.stderr.includes(checksum), 'Show the operator the affected immutable migration.');
	assert.deepEqual(await scheduledIndex(reversibleIndex), []);
	await admin.query(`DROP TRIGGER ${schema}.reject_reverse_ack`);
	consoleRun(reversible, newerHost, 'apps:repair', 'workspace-summary', 'framework/scheduler', reversibleID, checksum, '--rolled-back');
	const [repaired] = await admin.query(`SELECT checksum,state FROM ${schema}.db3_go_migrations
		WHERE owner='framework/scheduler' AND migration_id=?`, [reversibleID]);
	assert.deepEqual(repaired[0], { checksum, state: 'rolled_back' });
	consoleRun(reversible, newerHost, 'apps:install', 'workspace-summary');
	assert.deepEqual(await scheduledIndex(reversibleIndex), ['queue_name', 'job_id']);
	const stopReinstalledWeb = await launch(reversible, newerHost, 'web');
	assert.equal((await request(newerHost.APP_ORIGIN, '/api/notes/' + note.id, 200, { cookie })).data.note.title, oldWrite.title);
	await stopReinstalledWeb();
	console.log('Go Notes repaired an interrupted authored schema reversal, reinstalled the feature and read the original note.');
} finally {
	try {
		const exits = await Promise.allSettled([...processes].map(stop => stop()));
		for (const exit of exits) {
			if (exit.status === 'rejected') throw exit.reason;
			assert.equal(exit.value.code, 0);
		}
	} finally {
		try {
			if (created) await admin.query('DROP DATABASE ' + schema);
		} finally {
			try { await admin?.end(); } finally { await rm(directory, { recursive: true, force: true }); }
		}
	}
}
