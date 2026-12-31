import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { ulid } from '@db3.ai/pure';
import { createConnection } from 'mysql2/promise';
import { withNotesBilling as withNotes } from './notes-billing-fixture.mjs';
import { availablePort, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const { values, positionals: [go, rust, ...extra] } = parseArgs({
	allowPositionals: true,
	options: { 'go-notes': { type: 'string' }, 'rust-notes': { type: 'string' }, 'process-roles': { type: 'boolean' } },
});
const goBinary = values['go-notes'] ?? process.env.DB3_GO_NOTES_BIN;
const rustBinary = values['rust-notes'] ?? process.env.DB3_RUST_NOTES_BIN;
const nativeBinaries = goBinary || rustBinary ? { go: goBinary, rust: rustBinary } : undefined;
assert.ok(go && rust && !extra.length && (!nativeBinaries || (nativeBinaries.go && nativeBinaries.rust)),
	'Use test-notes-job-run-retention.mjs GO_CHECKOUT RUST_CHECKOUT with both local package binaries if supplied.');

const exec = promisify(execFile);
const schedule = 'demo.workspace-summary';
const lane = 'notes-scheduled';
const webRoles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], combined: ['-role=all'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], combined: ['--all'], ready: 'db3 Rust demo ready at' },
};
const layouts = {
	TypeScript: { jobs: 'jobs', workers: 'jobs_workers', schedules: 'scheduled_occurrences', scheduleName: 'name', scheduledJob: 'queue_job_id',
		status: "IF(reserved_at IS NULL, 'queued', 'running')", ready: '0', later: 'UNIX_TIMESTAMP() + 3600',
		capacity: 'slots', busy: 'busy', active: 'current_job_id', queue: 'queue' },
	Go: { jobs: 'db3_go_jobs', workers: 'db3_go_queue_workers', schedules: 'db3_go_scheduled_occurrences', scheduleName: 'schedule_name', scheduledJob: 'job_id',
		status: 'state', ready: 'UTC_TIMESTAMP(6)', later: 'UTC_TIMESTAMP(6) + INTERVAL 1 HOUR',
		capacity: 'concurrency', busy: 'JSON_LENGTH(active_jobs)', active: 'active_jobs', queue: 'queue_name' },
	Rust: { jobs: 'db3_queue_jobs', workers: 'db3_queue_workers', schedules: 'db3_schedule_occurrences', scheduleName: 'name', scheduledJob: 'job_id',
		status: "IF(status='pending', 'queued', status)", ready: '0', later: 'CAST(UNIX_TIMESTAMP()*1000 AS SIGNED) + 3600000',
		capacity: 'concurrency', busy: 'JSON_LENGTH(active_jobs)', active: 'active_jobs', queue: 'queue' },
};

/** Runs a normal finite Notes command and returns its console receipt. */
async function notes(edition, env, ...args) {
	const { stdout } = await exec(edition.command, [...edition.prefix, ...args], { cwd: edition.cwd, env, timeout: 30_000 });
	return stdout.trim();
}

/** Holds a recorded run's own row after dispatch so its independently claimed worker can be drained. */
async function holdRun(env, id) {
	const connection = await createConnection(env.DATABASE_URL);
	try {
		// Keep only this run's admission fence held while letting the queue claim and report its slot.
		await connection.beginTransaction();
		const [rows] = await connection.query('SELECT id FROM job_runs WHERE id=? FOR UPDATE', [id]);
		assert.deepEqual(rows.map(row => row.id), [id]);
		return connection;
	} catch (error) {
		connection.destroy();
		throw error;
	}
}

/** Reads committed MariaDB evidence until the isolated worker reaches the expected transition. */
async function observe(read, ready, description) {
	const deadline = performance.now() + 7_500;
	let snapshot;
	do {
		snapshot = await read();
		if (ready(snapshot)) return snapshot;
		await delay(35);
	} while (performance.now() < deadline);
	assert.fail(`${description}. Last observation was ${JSON.stringify(snapshot)}.`);
}

/** Proves that a stopped pool drains both active slots and leaves eligible work for its replacement. */
async function handoff({ admin, schema, edition, env, command, web }) {
	const layout = layouts[edition.name];
	const availability = edition.name === 'Rust' ? 'available_at_ms' : 'available_at';
	const recorded = [];
	for (let index = 0; index < 4; index++) recorded.push(await command('queue:record-summary'));
	const [first, second, waiting, delayed] = recorded;
	assert.equal(new Set(recorded.map(item => item.deliveryId)).size, recorded.length);
	const staged = await notes(edition, env, 'scheduler:run', schedule);
	const occurrence = /Queued demo\.workspace-summary \(([0-9A-HJKMNP-TV-Z]{26})\)\./.exec(staged)?.[1];
	assert.ok(occurrence, staged);
	const [[scheduled]] = await admin.query('SELECT ?? AS job FROM ??.?? WHERE id=?', [layout.scheduledJob, schema, layout.schedules, occurrence]);
	assert.ok(scheduled?.job, staged);
	const scheduledJob = String(scheduled.job);
	const held = [waiting.deliveryId, delayed.deliveryId, scheduledJob];
	const [deferred] = await admin.query(`UPDATE ??.?? SET ??=${layout.later} WHERE id IN (?) AND attempts=0`, [schema, layout.jobs, availability, held]);
	assert.equal(deferred.affectedRows, held.length);

	/** Reads claims independently of the worker's observation cadence. */
	async function delivery(id) {
		const [[row]] = await admin.query(`SELECT ${layout.status} AS status,attempts,?? AS lane FROM ??.?? WHERE id=?`,
			[layout.queue, schema, layout.jobs, id]);
		return row;
	}
	/** Reads the durable observation for the named pool, with its active delivery references. */
	async function presence(name) {
		const [rows] = await admin.query(`SELECT id,pid,status,${layout.capacity} AS capacity,${layout.busy} AS busy,${layout.active} AS active,processed,failed
			FROM ??.?? WHERE name=?`, [schema, layout.workers, name]);
		assert.ok(rows.length <= 1);
		return rows[0];
	}
	/** Holds an exact run until its release and closes even when a worker assertion fails. */
	async function release(connection) {
		try { await connection.rollback(); } finally { await connection.end(); }
	}
	/** Reads all calendar deliveries for this schedule apart from the manual test receipt. */
	async function calendar() {
		const [rows] = await admin.query('SELECT id,?? AS job FROM ??.?? WHERE ??=? AND id<>? ORDER BY id',
			[layout.scheduledJob, schema, layout.schedules, layout.scheduleName, schedule, occurrence]);
		return rows;
	}
	const owner = 'notes-draining';
	const replacement = 'notes-replacement';
	const locks = new Map();
	let stop;
	let stopReplacement;
	let stopWeb;
	let exited;
	try {
		if (web) assert.deepEqual(await calendar(), []);
		for (const { runId } of [first, second]) locks.set(runId, await holdRun(env, runId));
		const ready = observe(() => Promise.all([delivery(first.deliveryId), delivery(second.deliveryId)]),
			rows => rows.every(row => row?.status === 'running' && row.attempts === 1), `${edition.name} did not claim both recorded runs`);
		void ready.catch(() => {});
		if (web) {
			stop = await start({ ...web, args: web.combined ?? web.args, env: { ...env, QUEUE_WORKER: 'true', DB3_QUEUES: '*',
				DB3_NOTES_WORKER_POOLS: 'summaries', QUEUE_WORKER_NAME: owner } });
			await ready;
			assert.equal(await readiness(env.APP_ORIGIN), 200);
			const [kept] = await observe(calendar, rows => rows.length === 1 && Boolean(rows[0].job), 'The combined process did not keep its schedule');
			assert.deepEqual(await delivery(kept.job), { status: 'queued', attempts: 0, lane });
			for (const output of await Promise.all([notes(edition, env, 'scheduler:keep'), notes(edition, env, 'scheduler:keep')])) {
				assert.match(output, /Reconciled scheduled work/);
			}
			assert.deepEqual(await calendar(), [kept]);
		} else {
			stop = await start({ ...edition, env, args: [...edition.prefix, 'queue:work', '--pool=summaries', `--name=${owner}`], ready });
		}
		exited = stop();
		void exited.catch(() => {});
		const stopping = await observe(() => presence(owner), row => row?.status === 'stopping', `${edition.name} did not report a draining pool`);
		assert.equal(stopping.pid, stop.pid);
		assert.deepEqual([stopping.capacity, stopping.busy, stopping.processed, stopping.failed], [2, 2, 0, 0]);
		const activeIDs = [first.deliveryId, second.deliveryId];
		if (edition.name === 'TypeScript') assert.ok(activeIDs.includes(stopping.active));
		else assert.deepEqual(JSON.parse(stopping.active).map(row => row.id).sort(), activeIDs.sort());
		if (web) {
			await observe(() => readiness(env.APP_ORIGIN), status => status === 0, 'The combined host kept its HTTP listener open during worker drain');
			stopWeb = await start({ ...web, env: { ...env, DB3_QUEUES: '' } });
			assert.equal(await readiness(env.APP_ORIGIN), 200);
		}

		const [available] = await admin.query(`UPDATE ??.?? SET ??=${layout.ready} WHERE id IN (?) AND attempts=0`,
			[schema, layout.jobs, availability, [waiting.deliveryId, scheduledJob]]);
		assert.equal(available.affectedRows, 2);
		await release(locks.get(first.runId));
		locks.delete(first.runId);
		await observe(() => delivery(first.deliveryId), row => row === undefined || row.status === 'succeeded', 'The first admitted delivery did not finish while the second was held');
		assert.equal((await delivery(second.deliveryId)).status, 'running');
		assert.deepEqual(await delivery(waiting.deliveryId), { status: 'queued', attempts: 0, lane });

		const queues = [...new Set([lane, (await delivery(scheduledJob)).lane])].join(',');
		const selection = web ? '--pool=summaries' : `--queues=${queues}`;
		const replaced = observe(() => Promise.all([delivery(waiting.deliveryId), delivery(scheduledJob)]),
			rows => rows.every(row => row === undefined || row.status === 'succeeded' && row.attempts === 1),
			`${edition.name} replacement did not settle the eligible deliveries before the old worker exited`);
		stopReplacement = await start({ ...edition, env,
			args: [...edition.prefix, 'queue:work', selection, `--name=${replacement}`, '--interval=100'], ready: replaced });
		assert.equal((await presence(owner)).status, 'stopping');
		assert.equal((await delivery(second.deliveryId)).status, 'running');
		assert.deepEqual(await delivery(delayed.deliveryId), { status: 'queued', attempts: 0, lane });
		assert.deepEqual(await stopReplacement(), { code: 0, signal: null });
		stopReplacement = undefined;
		const newWorker = await presence(replacement);
		assert.notEqual(newWorker.id, stopping.id);
		if (web) assert.equal(await readiness(env.APP_ORIGIN), 200);
		assert.deepEqual([newWorker.status, newWorker.busy, newWorker.processed, newWorker.failed], ['stopped', 0, 2, 0]);

		await release(locks.get(second.runId));
		locks.delete(second.runId);
		assert.deepEqual(await exited, { code: 0, signal: null });
		const finished = await presence(owner);
		assert.deepEqual([finished.id, finished.status, finished.capacity, finished.busy, finished.processed, finished.failed],
			[stopping.id, 'stopped', 2, 0, 2, 0]);
	} finally {
		try { await Promise.all([...locks.values()].map(release)); }
		finally { await Promise.all([exited ?? stop?.(), stopReplacement?.(), stopWeb?.()]); }
	}

	assert.deepEqual(await delivery(delayed.deliveryId), { status: 'queued', attempts: 0, lane });
	return { completed: [first, second, waiting], delayed, scheduledJob };
}

/** Checks whether the owned Notes listener is open and returns its readiness status. */
async function readiness(origin) {
	try {
		const response = await fetch(origin + '/health', { headers: { Connection: 'close' }, signal: AbortSignal.timeout(1_000) });
		await response.arrayBuffer();
		return response.status;
	} catch (error) {
		if (error.cause?.code === 'ECONNREFUSED') return 0;
		throw error;
	}
}

/** Runs the maintenance command after handoff and checks both aged and live history. */
async function verify(context) {
	const { admin, schema, edition } = context;
	const port = values['process-roles'] ? String(await availablePort()) : '3000';
	const web = values['process-roles'] ? { ...edition, ...webRoles[edition.name] } : undefined;
	const settings = { ...context.env, APP_KEY: 'base64:' + Buffer.alloc(32, 41).toString('base64'),
		HOST: '127.0.0.1', PORT: port, APP_ORIGIN: 'http://127.0.0.1:' + port, DB3_DEMO_PORT: port,
		DB3_NOTES_WORKER_POOLS: '', DB3_NOTES_FILES: context.root + '/files',
		DB3_NOTES_WORKSPACE_SUMMARY: '1', DB3_DEMO_AI_MODE: 'simulated', QUEUE_WORKER: 'false',
		DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', QUEUE_WORKER_INTERVAL_MS: '', PLATFORM_LOG_FORMAT: 'json' };
	const command = context.consoleWith(settings);
	await notes(edition, settings, edition.migrate);
	const { completed, delayed, scheduledJob } = await handoff({ admin, schema, edition, env: settings, command, web });
	const day = 86_400_000;
	const clock = Date.now();
	const runs = [
		{ status: 'completed', id: ulid(clock - 31 * day) },
		{ status: 'cancelled', id: ulid(clock - 32 * day) },
		{ status: 'failed', id: ulid(clock - 40 * day) },
		{ status: 'blocked', id: ulid(clock - 100 * day) },
	];
	for (const { id, status } of runs) {
		await admin.query("INSERT INTO ??.job_runs (id,job_type,tenant_id,status,input,state) VALUES (?,'NotesReport','fixture',?,'{}','{}')", [schema, id, status]);
		await admin.query("INSERT INTO ??.job_run_attempts (id,run_id,tenant_id,attempt,delivery_id,status,started_at) VALUES (?,?,'fixture',1,'delivery',?,UTC_TIMESTAMP())", [schema, id, id, status]);
		await admin.query("INSERT INTO ??.job_run_events (id,run_id,tenant_id,message) VALUES (?,?,'fixture','Recorded')", [schema, id, id]);
	}
	assert.deepEqual(await command('queue:prune-runs'), { deleted: 2 });
	assert.deepEqual(await command('queue:prune-runs'), { deleted: 0 });
	const history = (await notes(edition, settings, 'scheduler:history', '--status=succeeded')).split('\n').map(line => line.split('\t'));
	assert.ok(history.some(row => row[1] === schedule && row[3] === scheduledJob && row[4] === '1'));
	const survivors = [...runs.slice(2).map(run => run.id), ...completed.map(run => run.runId)].sort();
	const [remaining] = await admin.query('SELECT id,status,result FROM ??.job_runs ORDER BY id', [schema]);
	assert.deepEqual(remaining.map(row => row.id), [...survivors, delayed.runId].sort());
	assert.equal(remaining.find(row => row.id === delayed.runId).status, 'waiting');
	const [events] = await admin.query('SELECT DISTINCT run_id FROM ??.job_run_events ORDER BY run_id', [schema]);
	assert.deepEqual(events.map(row => row.run_id), survivors);
	const [attempts] = await admin.query('SELECT run_id,attempt,delivery_id,status FROM ??.job_run_attempts ORDER BY run_id', [schema]);
	assert.deepEqual(attempts.map(row => row.run_id), survivors);
	for (const { runId, deliveryId } of completed) {
		const { status, result } = remaining.find(row => row.id === runId);
		assert.equal(status, 'completed');
		assert.deepEqual(typeof result === 'string' ? JSON.parse(result) : result, { noteCount: 0 });
		assert.deepEqual(attempts.find(row => row.run_id === runId), { run_id: runId, attempt: 1, delivery_id: deliveryId, status: 'completed' });
	}
	const mode = web ? ' with HTTP and scheduling in the same process' : '';
	console.log(edition.name + ' Notes drained both active slots' + mode + ', handed off a scheduled summary and kept recent attempts after pruning.');
}

const caseID = values['process-roles'] ? 'workflows.process-roles.v1' : 'workflows.worker-handoff.v1';
await withNotes(go, rust, context =>
	verifyCompatibilityCase(caseID, context.edition.name, () => verify(context)),
{ migrate: false, nativeBinaries });
