import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, start, verifyCompatibilityCase, workerStartupMarker } from './notes-process-fixture.mjs';

const { values: paths, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		'go-notes': { type: 'string' }, 'rust-notes': { type: 'string' },
		'previous-go-notes': { type: 'string' }, 'previous-rust-notes': { type: 'string' },
		'peer-go-notes': { type: 'string' }, 'peer-rust-notes': { type: 'string' },
		'peer-go-project': { type: 'string' }, 'peer-rust-project': { type: 'string' },
		'rolling-upgrade': { type: 'boolean' },
	},
});
const goBinary = paths['go-notes'] ?? process.env.DB3_GO_NOTES_BIN;
const rustBinary = paths['rust-notes'] ?? process.env.DB3_RUST_NOTES_BIN;
const nativeBinaries = goBinary || rustBinary ? { go: goBinary, rust: rustBinary } : undefined;
assert.ok(positionals.length === 2 && (!nativeBinaries || (nativeBinaries.go && nativeBinaries.rust)),
	'Pass the Go and Rust project directories and optionally both packaged Notes binaries.');
const previousBinaries = paths['previous-go-notes'] || paths['previous-rust-notes']
	? { Go: paths['previous-go-notes'], Rust: paths['previous-rust-notes'] }
	: undefined;
assert.ok(!previousBinaries || (previousBinaries.Go && previousBinaries.Rust), 'Pass both previous Notes binaries for the schema upgrade case.');
const peerBinaries = paths['peer-go-notes'] || paths['peer-rust-notes']
	? { Go: paths['peer-go-notes'], Rust: paths['peer-rust-notes'] }
	: undefined;
assert.ok(!peerBinaries || (peerBinaries.Go && peerBinaries.Rust), 'Pass both compatible Notes binaries for the rolling upgrade case.');
const peerProjects = paths['peer-go-project'] || paths['peer-rust-project']
	? { Go: paths['peer-go-project'], Rust: paths['peer-rust-project'] }
	: undefined;
assert.ok(!peerProjects || (peerBinaries && peerProjects.Go && peerProjects.Rust), 'Pass both project directories with the peer binaries.');
assert.ok(!paths['rolling-upgrade'] || peerBinaries, 'The rolling upgrade case requires both peer binaries.');

const standalone = new URL('fixtures/note-intake.flow.json', import.meta.url);
const exec = promisify(execFile);
const { definition, child, occurrence } = JSON.parse(await readFile(new URL('fixtures/notes-schedules.json', import.meta.url), 'utf8'));
// An actual daily occurrence stays well ahead of the concurrent manual runs.
const calendarTime = new Date(Date.now() + 12 * 3_600_000).toISOString().slice(11, 16);
Object.assign(definition.triggers.digest.config, { every: 'day', at: calendarTime, timezone: 'UTC' });
definition.steps.accept.config.label = occurrence.latestLabel;
definition.triggers.entry = { type: 'trigger.form', config: { title: 'Parent catalogue form' } };
child.triggers = { entry: { type: 'trigger.form', config: { title: 'Child catalogue form' } } };

const editions = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', runs: 'flow_runs',
		steps: 'flow_step_runs', stepName: 'block_id', stepState: 'status', parentStep: 'parent_block_id' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at', runs: 'db3_go_flow_runs',
		steps: 'db3_go_flow_steps', stepName: 'name', stepState: 'state', parentStep: 'parent_step',
		schedules: 'db3_go_flow_schedules', jobs: 'db3_go_jobs', receipts: 'db3_go_queue_receipts', state: 'state', availability: 'available_at=UTC_TIMESTAMP(6)' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at', runs: 'db3_flow_graph_runs',
		steps: 'db3_flow_graph_steps', stepName: 'name', stepState: 'state', parentStep: 'parent_step',
		schedules: 'db3_flow_graph_schedules', jobs: 'db3_queue_jobs', receipts: 'db3_queue_receipts', state: 'status', availability: 'available_at_ms=0' },
};

/** Invokes the executable in a fresh process with the app's normal operator or worker command. */
function command(edition, env, args, role = edition.prefix) {
	return execFileSync(edition.command, [...role, ...args], { cwd: edition.cwd, env, encoding: 'utf8', timeout: 30_000 });
}

/** Reads the ordinary six-column operator history for this workflow. */
function history(edition, env, status, limit = 25, name = occurrence.name) {
	return command(edition, env, ['scheduler:history', `--limit=${limit}`, ...(status ? [`--status=${status}`] : [])])
		.split('\n').map(line => line.split('\t')).filter(row => row[1] === name);
}

/** Sends one manual command and reads its stable occurrence identity from stdout. */
async function submit(edition, env, name = occurrence.name) {
	const { stdout } = await exec(edition.command, [...edition.prefix, 'scheduler:run', name], {
		cwd: edition.cwd, env, encoding: 'utf8', timeout: 30_000,
	});
	const prefix = `[scheduler] Queued ${name} (`;
	const line = stdout.split('\n').find(item => item.startsWith(prefix));
	assert.ok(line, stdout);
	const id = line.slice(prefix.length, -2);
	assert.match(id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
	return id;
}

/** Returns a complete HTML page from the running app's public form route. */
async function checkForm(origin, flow, trigger, title) {
	const response = await fetch(`${origin}/_db3/flows/${flow}/${trigger}/form`, { signal: AbortSignal.timeout(8_000) });
	const html = await response.text();
	assert.equal(response.status, 200, html);
	assert.match(response.headers.get('content-type'), /^text\/html/);
	assert.ok(html.includes(title), html);
}

/** Captures the scheduled delivery created by the ordinary Notes operator or worker. */
async function admitOccurrence({ admin, schema, edition }, env, layout) {
	if (edition.name === 'TypeScript') {
		const id = await submit(edition, env);
		const [rows] = await admin.query('SELECT id,queue_job_id AS job FROM ??.scheduled_occurrences WHERE id=? AND name=?', [schema, id, occurrence.name]);
		assert.equal(rows.length, 1);
		assert.ok(rows[0].job);
		return rows[0];
	}
	const queue = 'notes-catalogue-bootstrap';
	const name = 'notes-catalogue';
	const stop = await start({ ...edition, env,
		args: [...edition.prefix, 'queue:work', `--queue=${queue}`, `--name=${name}`, '--interval=1000'],
		ready: workerStartupMarker(edition.name, queue, name, 1000),
	});
	assert.equal((await stop()).code, 0);
	const [rows] = await admin.query('SELECT due_at AS due,job_id AS job FROM ??.?? WHERE run_id IS NULL ORDER BY due_at', [schema, layout.schedules]);
	assert.equal(rows.length, 1);
	assert.ok(rows[0].job);
	// Advance the queue's availability for this test only. The actual calendar and receipt stay intact.
	const [updated] = await admin.query(`UPDATE ??.?? SET ${layout.availability} WHERE id=?`, [schema, layout.jobs, rows[0].job]);
	assert.equal(updated.affectedRows, 1);
	return rows[0];
}

/** Invokes a fresh Notes worker for one delivery on the named queue. */
function takeOne(edition, env, queue) {
	const prefix = edition.name === 'TypeScript' ? ['--import', 'tsx', 'server/queue.ts'] : edition.prefix;
	return command(edition, env, ['queue:work', `--queue=${queue}`, '--once'], prefix);
}

/** Checks successful completion through the edition's ordinary Notes worker entry point. */
function workOnce(edition, env, queue, expected) {
	const output = takeOne(edition, env, queue);
	assert.match(output, /Processed /);
	if (expected) assert.ok(output.includes(expected), output);
	return output;
}

/** Runs a persisted parent and child through distinct worker processes and checks both receipts. */
async function checkSchedule(context, env, layout) {
	const { admin, schema, edition } = context;
	const ts = edition.name === 'TypeScript';
	const stepQueue = ts ? 'flows' : 'notes-workflows';
	const accepted = await admitOccurrence(context, env, layout);
	assert.ok(history(edition, env, 'queued').some(row => row[3] === accepted.job && row[4] === '0'));
	workOnce(edition, env, ts ? 'default' : stepQueue, `#${accepted.job}`);
	const [receipts] = ts
		? await admin.query('SELECT run_id FROM ??.flow_trigger_deliveries WHERE flow_id=? AND ??=?', [schema, definition.id, 'trigger', '@schedule'])
		: await admin.query('SELECT run_id FROM ??.?? WHERE due_at=? AND job_id=?', [schema, layout.schedules, accepted.due, accepted.job]);
	assert.equal(receipts.length, 1);
	const parent = receipts[0].run_id;
	assert.ok(parent);
	workOnce(edition, env, stepQueue);
	const [steps] = await admin.query('SELECT ?? AS state,nested_run_id FROM ??.?? WHERE run_id=? AND ??=?',
		[layout.stepState, schema, layout.steps, parent, layout.stepName, 'accept']);
	assert.equal(steps.length, 1);
	assert.equal(steps[0].state, 'waiting');
	const nested = steps[0].nested_run_id;
	assert.ok(nested);
	workOnce(edition, env, stepQueue);
	const [runs] = await admin.query('SELECT id,flow_id,parent_run_id,?? AS parent_step,status,output FROM ??.?? WHERE flow_id IN (?,?)',
		[layout.parentStep, schema, layout.runs, definition.id, child.id]);
	assert.equal(runs.length, 2);
	for (const [id, flowId, parentId, parentStep] of [[parent, definition.id, null, null], [nested, child.id, parent, 'accept']]) {
		const run = runs.find(item => item.id === id);
		assert.ok(run);
		assert.deepEqual({ ...run, output: JSON.parse(String(run.output)) }, {
			id, flow_id: flowId, parent_run_id: parentId, parent_step: parentStep,
			status: 'completed', output: { saved: occurrence.output },
		});
	}
	if (ts) {
		const [[saved]] = await admin.query('SELECT status FROM ??.scheduled_occurrences WHERE id=?', [schema, accepted.id]);
		assert.equal(saved.status, 'succeeded');
	}
	assert.ok(history(edition, env, 'succeeded').some(row => row[3] === accepted.job && row[4] === '1'));
	return accepted.job;
}

/** Correlates operator receipts with their exact deliveries without reading private inputs. */
async function manualDeliveries({ admin, schema, edition }, layout, ids) {
	const [rows] = edition.name === 'TypeScript'
		? await admin.query('SELECT id,UNIX_TIMESTAMP(scheduled_for) AS due,queue_job_id AS job FROM ??.scheduled_occurrences WHERE id IN (?)', [schema, ids])
		: await admin.query(`SELECT JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.receiptId')) AS id,o.due_at AS due,j.id AS job
			FROM ??.?? o JOIN ??.?? j ON j.id=o.job_id WHERE JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.receiptId')) IN (?)`,
			[schema, layout.schedules, schema, layout.jobs, ids]);
	assert.deepEqual(rows.map(row => row.id).sort(), [...ids].sort());
	assert.equal(new Set(rows.map(row => row.due)).size, ids.length);
	assert.equal(new Set(rows.map(row => row.job)).size, ids.length);
	for (const row of rows) assert.notEqual(row.job, row.id);
	return rows;
}

/** Removes only terminal envelopes owned by the disposable fixture. */
async function removeNativeDeliveries({ admin, schema }, layout, jobs, state) {
	const [removed] = await admin.query('DELETE FROM ??.?? WHERE id IN (?) AND ??=?', [schema, layout.jobs, jobs, layout.state, state]);
	assert.equal(removed.affectedRows, jobs.length);
}

/** Verifies concurrent admission, separate completion and history after withdrawing the catalogue. */
async function checkManualStarts(context, env, layout, first) {
	const { admin, schema, edition } = context;
	const ts = edition.name === 'TypeScript';
	const stepQueue = ts ? 'flows' : 'notes-workflows';
	const [calendar] = history(edition, env, 'queued');
	assert.ok(calendar && Date.parse(calendar[0]) > Date.now() + 3_600_000, 'The calendar occurrence must remain in the future.');
	const ids = await Promise.all([submit(edition, env), submit(edition, env)]);
	assert.notEqual(ids[0], ids[1]);
	const jobs = (await manualDeliveries(context, layout, ids)).map(row => row.job);
	const pending = history(edition, env, 'queued');
	for (const job of [...jobs, calendar[3]]) assert.ok(pending.some(row => row[3] === job && row[4] === '0'));
	const claims = Array.from({ length: jobs.length }, () => workOnce(edition, env, ts ? 'default' : stepQueue));
	for (const job of jobs) assert.equal(claims.filter(line => line.includes(`#${job} on `)).length, 1);
	for (let step = 0; step < jobs.length * 2; step++) workOnce(edition, env, stepQueue);
	const [runs] = await admin.query('SELECT id,flow_id,parent_run_id,status,output FROM ??.?? WHERE flow_id IN (?,?)',
		[schema, layout.runs, definition.id, child.id]);
	const parents = runs.filter(run => run.flow_id === definition.id);
	assert.equal(parents.length, 3);
	assert.equal(runs.length, 6);
	for (const parent of parents) assert.equal(runs.filter(run => run.parent_run_id === parent.id && run.flow_id === child.id).length, 1);
	for (const run of runs) {
		assert.equal(run.status, 'completed');
		assert.deepEqual(JSON.parse(String(run.output)), { saved: occurrence.output });
	}
	assert.deepEqual(history(edition, env, 'queued').map(row => row[3]), [calendar[3]]);
	const disabled = { ...env, DB3_NOTES_FLOW_FILE: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '' };
	assert.ok(!command(edition, disabled, ['scheduler:list']).includes(occurrence.name));
	const completed = history(edition, disabled, 'succeeded');
	assert.deepEqual(completed.map(row => row[3]).sort(), [first, ...jobs].sort());
	for (const row of completed) assert.deepEqual(row.slice(4), ['1', '-']);
	const terminalJobs = [first, ...jobs];
	if (!ts) await removeNativeDeliveries(context, layout, terminalJobs, 'succeeded');
	const [[remaining]] = await admin.query('SELECT COUNT(*) AS total FROM ??.?? WHERE id IN (?)', [schema, ts ? 'jobs' : layout.jobs, terminalJobs]);
	assert.equal(remaining.total, 0, 'Scheduled history must be independent of the finished queue rows.');
	assert.deepEqual(history(edition, disabled, 'succeeded'), completed);
	assert.deepEqual(history(edition, disabled, 'succeeded', 1), completed.slice(0, 1));
	assert.deepEqual(history(edition, env, 'queued').map(row => row[3]), [calendar[3]]);
}

/** Creates a standalone scheduled workflow with a controllable admission input. */
async function writeScheduledGraph(file, id, name, input, fallback) {
	await writeFile(file, JSON.stringify({
		...child, id, name,
		inputs: fallback === undefined ? child.inputs : { label: { type: 'string', default: fallback } },
		triggers: { digest: { type: 'trigger.schedule', config: { every: 'day', at: calendarTime, timezone: 'UTC', input } } },
	}));
	return `flows.${name}.digest`;
}

/** Checks that replay preserves lineage and fails without claiming the accepted occurrence. */
async function checkFailedReplay(context, env, layout, job, uuid, flow) {
	const { admin, schema, edition } = context;
	const ts = edition.name === 'TypeScript';
	const [[original]] = ts
		? await admin.query('SELECT id,payload FROM ??.jobs_failed WHERE uuid=?', [schema, uuid])
		: await admin.query('SELECT id,payload FROM ??.?? WHERE id=? AND ??=\'failed\'', [schema, layout.jobs, job, layout.state]);
	const source = String(original.id);
	const acknowledgement = command(edition, env, ['queue:retry', source, '--tries=3']);
	const [, from, replacement] = acknowledgement.match(/^\[queue\] Retried failed job (\S+) as job (\S+)\.$/m) ?? [];
	assert.equal(from, source, acknowledgement);
	assert.ok(replacement && replacement !== job, acknowledgement);
	const mismatch = /The scheduled flow occurrence does not match this delivery\./;
	if (ts) {
		const [[queued]] = await admin.query('SELECT payload FROM ??.jobs WHERE id=?', [schema, replacement]);
		const payload = JSON.parse(queued.payload);
		assert.notEqual(payload.uuid, uuid);
		assert.deepEqual(payload.origin, JSON.parse(original.payload).origin);
		assert.equal(String(payload.retryOf.failedJobId), source);
		assert.equal(payload.retryOf.jobUuid, uuid);
		const output = takeOne(edition, env, 'default');
		assert.ok(output.includes(`#${replacement} on "default" attempt 1/3.`), output);
		const [[failed]] = await admin.query('SELECT exception FROM ??.jobs_failed WHERE uuid=?', [schema, payload.uuid]);
		assert.match(failed.exception, mismatch);
	} else {
		takeOne(edition, env, 'notes-workflows');
		const [[failed]] = await admin.query('SELECT ?? AS state,payload,attempts,max_attempts,retry_of,last_error FROM ??.?? WHERE id=?',
			[layout.state, schema, layout.jobs, replacement]);
		assert.deepEqual([failed.state, failed.attempts, failed.max_attempts, failed.retry_of], ['failed', 1, 3, source]);
		assert.deepEqual(JSON.parse(failed.payload), JSON.parse(original.payload));
		assert.match(failed.last_error, mismatch);
	}
	const [[runs]] = await admin.query('SELECT COUNT(*) AS total FROM ??.?? WHERE flow_id=?', [schema, layout.runs, flow]);
	assert.equal(runs.total, 0);
}

/** Verifies ordinary retries, a fenced replacement and diagnostics that survive queue cleanup. */
async function checkFailedHistory(context, env, layout, file) {
	const { admin, schema, edition } = context;
	const ts = edition.name === 'TypeScript';
	const flow = '01JD7V0Q8M4V7K9R2S6T3W5X32';
	const workflow = 'notes-schedule-rejected';
	const name = await writeScheduledGraph(file, flow, workflow, {});
	const settings = { ...env, DB3_NOTES_FLOW_FILE: file };
	const stepQueue = ts ? 'flows' : 'notes-workflows';
	const startQueue = ts ? 'default' : stepQueue;
	const id = await submit(edition, settings, name);
	const [{ job }] = await manualDeliveries(context, layout, [id]);
	const [[policy]] = ts
		? await admin.query(`SELECT JSON_EXTRACT(payload,'$.maxTries') AS budget,JSON_UNQUOTE(JSON_EXTRACT(payload,'$.uuid')) AS uuid FROM ??.jobs WHERE id=?`, [schema, job])
		: await admin.query('SELECT max_attempts AS budget FROM ??.?? WHERE id=?', [schema, layout.jobs, job]);
	const budget = Number(policy.budget);
	assert.ok(budget > 1 && budget <= 10);
	for (let attempt = 1; attempt <= budget; attempt++) {
		takeOne(edition, settings, startQueue);
		const state = attempt === budget ? 'failed' : 'retrying';
		const [[, , outcome, delivery, tries, diagnostic]] = history(edition, settings, state, 25, name);
		assert.deepEqual([outcome, delivery, tries], [state, job, String(attempt)]);
		assert.ok(diagnostic && diagnostic !== '-');
		if (attempt < budget) {
			const [updated] = await admin.query(`UPDATE ??.?? SET ${ts ? 'available_at=0' : layout.availability} WHERE id=?`,
				[schema, ts ? 'jobs' : layout.jobs, job]);
			assert.equal(updated.affectedRows, 1);
		}
	}
	const failed = history(edition, settings, 'failed', 25, name);
	const scheduled = history(edition, settings, 'queued', 25, name);
	assert.equal(scheduled.length, 1);
	const restored = 'Recovered memo';
	await writeScheduledGraph(file, flow, workflow, {}, restored);
	await checkFailedReplay(context, settings, layout, job, policy.uuid, flow);
	assert.deepEqual(history(edition, settings, 'failed', 25, name), failed);

	const fresh = await submit(edition, settings, name);
	assert.notEqual(fresh, id);
	const [{ job: manualJob }] = await manualDeliveries(context, layout, [fresh]);
	workOnce(edition, settings, startQueue, `#${manualJob}`);
	workOnce(edition, settings, stepQueue);
	const [runs] = await admin.query('SELECT status,output FROM ??.?? WHERE flow_id=?', [schema, layout.runs, flow]);
	assert.equal(runs.length, 1);
	assert.equal(runs[0].status, 'completed');
	assert.deepEqual(JSON.parse(runs[0].output), { saved: restored });
	assert.deepEqual(history(edition, settings, 'queued', 25, name), scheduled);
	if (ts) {
		const [removed] = await admin.query('DELETE FROM ??.jobs_failed WHERE uuid=?', [schema, policy.uuid]);
		assert.equal(removed.affectedRows, 1);
	} else {
		await removeNativeDeliveries(context, layout, [job], 'failed');
	}
	const disabled = { ...env, DB3_NOTES_FLOW_FILE: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '' };
	assert.deepEqual(history(edition, disabled, 'failed', 25, name), failed);
	assert.deepEqual(history(edition, disabled, 'succeeded', 25, name).map(row => row[3]), [manualJob]);
}

/** Binds a Notes process to this fixture's own loopback database, files and providers. */
async function notesSettings({ env, root, schema }, file) {
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	return {
		...env, APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		HOST: '127.0.0.1', PORT: String(port), DB3_DEMO_PORT: String(port), APP_ORIGIN: origin,
		DB3_DEMO_AI_MODE: 'simulated', DB3_DEMO_DATA_ROOT: resolve(root, schema), DB3_NOTES_FILES: resolve(root, schema, 'files'),
		DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', QUEUE_WORKER: 'false',
		DB3_NOTES_FLOW_FILE: file, DB3_NOTES_WORKFLOW_WEBHOOKS: '1', DB3_NOTES_WORKSPACE_SUMMARY: '',
		NOTE_INTAKE_TOKEN: 'notes-fixture-token',
	};
}

/** Launches the public web role with the catalogue and checks the supported single-file path. */
async function exercise(context) {
	const { edition, root, schema } = context;
	const layout = editions[edition.name];
	const directory = resolve(root, schema, 'workflows');
	await mkdir(resolve(directory, 'nested'), { recursive: true });
	await writeFile(resolve(directory, 'check-in.flow.json'), JSON.stringify(definition));
	await writeFile(resolve(directory, 'archive.flow.json'), JSON.stringify(child));
	await writeFile(resolve(directory, 'README.txt'), 'Source directory for the Notes workflow case.');
	await writeFile(resolve(directory, 'nested', 'ignored.flow.json'), 'ignored nested source');
	await symlink('README.txt', resolve(directory, 'linked.flow.json'));
	const settings = await notesSettings(context, directory);
	const origin = settings.APP_ORIGIN;
	command(edition, settings, [edition.migrate]);
	const list = command(edition, settings, ['scheduler:list']);
	assert.ok(list.split('\n').includes(`${occurrence.name}\tDaily at ${calendarTime} UTC`), list);
	assert.deepEqual(history(edition, settings), []);
	const stop = await start({ ...edition, ...layout, env: settings });
	try {
		await Promise.all([checkForm(origin, definition.name, 'entry', 'Parent catalogue form'),
			checkForm(origin, child.name, 'entry', 'Child catalogue form')]);
		const first = await checkSchedule(context, settings, layout);
		await checkManualStarts(context, settings, layout, first);
	} finally {
		assert.equal((await stop()).code, 0);
	}
	await checkFailedHistory(context, settings, layout, resolve(root, schema, 'rejected.flow.json'));
	const duplicate = resolve(directory, 'duplicate.flow.json');
	await writeFile(duplicate, JSON.stringify({ ...child, id: '01JD7V0Q8M4V7K9R2S6T3W5X30' }));
	assert.throws(() => command(edition, settings, ['queue:work', '--queue=notes-workflows', '--once']), error => {
		assert.match(String(error.stderr) + error.stdout, /duplicate Notes workflow (?:id or )?name/i);
		return true;
	});
	await rm(duplicate);
	const legacy = await start({ ...edition, ...layout, env: { ...settings, DB3_NOTES_FLOW_FILE: fileURLToPath(standalone) } });
	try {
		await checkForm(origin, 'note-intake', 'intake', 'Add note');
	} finally {
		assert.equal((await legacy()).code, 0);
	}
	console.log(edition.name + ' Notes rejected a replay on its first attempt, ran a fresh occurrence and kept the original history after queue cleanup.');
}

/** Upgrades two real receipts from the earlier native package, one already settled and one queued. */
async function exerciseUpgrade(context) {
	const { admin, schema, edition, root } = context;
	if (edition.name === 'TypeScript') return;
	const previous = { ...edition, command: resolve(previousBinaries[edition.name]) };
	const layout = editions[edition.name];
	const folder = resolve(root, schema);
	await mkdir(folder, { recursive: true });
	const file = resolve(folder, 'previous.flow.json');
	const name = await writeScheduledGraph(file, '01JD7V0Q8M4V7K9R2S6T3W5X31', 'notes-schedule-previous', { label: 'Historical memo' });
	const settings = await notesSettings(context, file);
	command(previous, settings, [previous.migrate]);
	const [[schemaBefore]] = await admin.query('SELECT COUNT(*) AS total FROM information_schema.tables WHERE table_schema=? AND table_name=?', [schema, layout.receipts]);
	assert.equal(schemaBefore.total, 0);
	const early = await submit(previous, settings, name);
	const [{ job: completedJob }] = await manualDeliveries(context, layout, [early]);
	workOnce(previous, settings, 'notes-workflows', `#${completedJob}`);
	workOnce(previous, settings, 'notes-workflows');
	const late = await submit(previous, settings, name);
	const [{ job: queuedJob }] = await manualDeliveries(context, layout, [late]);
	const priorHistory = history(previous, settings, 'succeeded', 25, name);
	assert.deepEqual(priorHistory.map(row => row[3]), [completedJob]);
	command(edition, settings, [edition.migrate]);
	const [backfilled] = await admin.query('SELECT job_id,metadata,status,attempts FROM ??.?? WHERE job_id IN (?)', [schema, layout.receipts, [completedJob, queuedJob]]);
	assert.equal(backfilled.length, 2);
	for (const row of backfilled) {
		const finished = row.job_id === completedJob;
		assert.deepEqual(JSON.parse(row.metadata), { schedule: name, receiptId: finished ? early : late });
		assert.equal(row.status, finished ? 'succeeded' : null);
		assert.equal(row.attempts, finished ? 1 : null);
	}
	await removeNativeDeliveries(context, layout, [completedJob], 'succeeded');
	assert.deepEqual(history(edition, settings, 'succeeded', 25, name), priorHistory);
	workOnce(edition, settings, 'notes-workflows', `#${queuedJob}`);
	workOnce(edition, settings, 'notes-workflows');
	await removeNativeDeliveries(context, layout, [queuedJob], 'succeeded');
	assert.deepEqual(history(edition, settings, 'succeeded', 25, name).map(row => row[3]).sort(), [completedJob, queuedJob].sort());
	console.log(edition.name + ' upgraded completed and queued workflow receipts from the previous Notes package.');
}

/** Exercises two-way scheduled admission and step execution while replacing native worker versions. */
async function exerciseMixedVersions(context) {
	const { admin, schema, edition, root } = context;
	const peer = {
		...edition,
		cwd: resolve(peerProjects?.[edition.name] ?? edition.cwd),
		command: resolve(peerBinaries[edition.name]),
	};
	const layout = editions[edition.name];
	const directory = resolve(root, schema);
	await mkdir(directory, { recursive: true });
	const file = resolve(directory, 'mixed.flow.json');
	const flow = '01JD7V0Q8M4V7K9R2S6T3W5X33';
	const label = 'Rolling memo';
	const name = await writeScheduledGraph(file, flow, 'notes-schedule-mixed', { label });
	const settings = await notesSettings(context, file);
	command(peer, settings, [peer.migrate]);
	command(edition, settings, [edition.migrate]);

	const jobs = [];
	for (const [producer, startWorker] of [[peer, edition], [edition, peer]]) {
		const ids = await Promise.all([submit(producer, settings, name), submit(producer, settings, name)]);
		const deliveries = await manualDeliveries(context, layout, ids);
		assert.ok(deliveries.some(row => Number(row.due) % 60 !== 0), 'Exercise an occurrence outside the calendar minute boundary.');
		const claims = deliveries.map(() => workOnce(startWorker, settings, 'notes-workflows'));
		for (const { job } of deliveries) {
			assert.equal(claims.filter(output => output.includes(`#${job} on `)).length, 1);
			workOnce(producer, settings, 'notes-workflows');
			jobs.push(job);
		}
	}
	const [runs] = await admin.query('SELECT status,output FROM ??.?? WHERE flow_id=?', [schema, layout.runs, flow]);
	assert.equal(runs.length, jobs.length);
	for (const run of runs) {
		assert.equal(run.status, 'completed');
		assert.deepEqual(JSON.parse(run.output), { saved: label });
	}
	await removeNativeDeliveries(context, layout, jobs, 'succeeded');
	const saved = history(edition, settings, 'succeeded', 25, name);
	assert.deepEqual(saved.map(row => row[3]).sort(), jobs.sort());
	for (const row of saved) assert.deepEqual(row.slice(4), ['1', '-']);
	assert.deepEqual(history(peer, settings, 'succeeded', 25, name), saved);
	const queued = history(edition, settings, 'queued', 25, name);
	assert.equal(queued.length, 1);
	assert.ok(Date.parse(queued[0][0]) > Date.now() + 3_600_000);
	console.log(edition.name + ' Notes verified two-way manual starts and retained receipts with the preceding preview.');
}

if (!paths['rolling-upgrade']) {
	await withNotesDatabase(...positionals, context =>
		verifyCompatibilityCase('workflows.scheduled-workflow.v1', context.edition.name, () => exercise(context)),
	{ migrate: false, nativeBinaries });
}
if (previousBinaries) await withNotesDatabase(...positionals, exerciseUpgrade, { migrate: false, nativeBinaries });
if (peerBinaries) {
	await withNotesDatabase(...positionals, async context => {
		if (context.edition.name === 'TypeScript') return;
		await verifyCompatibilityCase('workflows.native-rolling-upgrade.v1', context.edition.name, () => exerciseMixedVersions(context));
	}, { migrate: false, nativeBinaries });
}
