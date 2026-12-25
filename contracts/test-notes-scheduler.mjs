import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import { createClient } from '@redis/client';
import { availablePort, bounded, oneJobTickMarker, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase, workerStartupMarker } from './notes-process-fixture.mjs';
import { verifyNotesDatabaseRecovery } from './verify-notes-database-recovery.mjs';
import { exerciseMixedRedisChain } from './notes-redis-chain-fixture.mjs';

const [goCheckout, rustCheckout, ...extra] = process.argv.slice(2);
const batched = ['--composed', '--composed-redis'].includes(extra[0]);
const mixed = extra[0] === '--mixed-redis-chain';
const chained = batched || mixed || ['--chained', '--chained-redis'].includes(extra[0]);
const cancelled = ['--cancelled', '--cancelled-redis'].includes(extra[0]);
const databaseOutage = extra[0] === '--database-outage';
const redis = mixed || ['--recorded-redis', '--chained-redis', '--composed-redis', '--cancelled-redis'].includes(extra[0]);
assert.ok(goCheckout && rustCheckout && (!extra.length || extra.length === 1 && (redis || chained || cancelled || databaseOutage)),
	'Supply Go and Rust checkouts, optionally with --database-outage, --recorded-redis, --chained[-redis], --mixed-redis-chain, --composed[-redis] or --cancelled[-redis].');
const nativeGo = process.env.DB3_GO_NOTES_BIN;
const nativeRust = process.env.DB3_RUST_NOTES_BIN;
assert.equal(Boolean(nativeGo), Boolean(nativeRust), 'Pass both compiled Notes executables when testing a local package.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1',
	'Use disposable MariaDB on IPv4 loopback.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const queue = JSON.parse(await readFile(new URL('fixtures/queue-replay.json', import.meta.url), 'utf8'));
assert.equal(queue.version, 1);
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const auth = { user: decodeURIComponent(database.username), password: decodeURIComponent(database.password) };
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-scheduler-'));
const name = 'demo.workspace-summary';
const declaration = `${name}\tHourly\tdemo.refresh-workspace-summary`;
const broker = redis ? new URL(process.env.DB3_TEST_REDIS_URL) : undefined;
assert.ok(!broker || broker.protocol === 'redis:' && ['127.0.0.1', 'localhost'].includes(broker.hostname), 'Use disposable Redis on loopback.');
let admin;

/** Compares independent batch work with a chain held until replay succeeds. */
async function exerciseSummarySubmission(edition, schema, env, batch, addNote) {
	const lane = batch ? 'notes-summary-batch' : 'notes-summary-chain';
	const client = broker ? createClient({ url: broker.toString(), socket: { reconnectStrategy: false } }) : undefined;
	const queueTables = { TypeScript: 'jobs', Go: 'db3_go_jobs', Rust: 'db3_queue_jobs' };
	const queueColumn = edition.name === 'Go' ? 'queue_name' : 'queue';
	const activeFilters = { TypeScript: '1', Go: "state IN ('queued','running')", Rust: "status IN ('pending','running')" };
	/** Invokes the installed Notes command in a separate process. */
	const run = (...args) => invoke(edition, edition.command, [...edition.console, ...args], env);
	/** Claims at most one delivery from the isolated queue. */
	const work = () => run('queue:work', '--once', '--queue', lane);
	/** Counts live jobs without depending on a console reporter's timing. */
	async function active() {
		if (client) return client.hLen(env.QUEUE_REDIS_PREFIX + ':jobs');
		const [[row]] = await admin.query(
			'SELECT COUNT(*) AS jobs FROM ??.?? WHERE ??=? AND ' + activeFilters[edition.name],
			[schema, queueTables[edition.name], queueColumn, lane],
		);
		return Number(row.jobs);
	}
	try {
		await client?.connect();
		const submission = batch ? 'queue:batch-summary' : 'queue:chain-summary';
		const receipt = JSON.parse(run(submission, '3').split('\n').at(-1));
		const deliveryId = batch ? receipt.deliveryIds[0] : receipt.deliveryId;
		const successors = batch ? 0 : 1;
		assert.ok(deliveryId);
		if (batch) {
			assert.equal(receipt.deliveryIds.length, 2);
			assert.notEqual(receipt.deliveryIds[0], receipt.deliveryIds[1]);
			assert.equal(await active(), 2, 'Both independent jobs are ready before a worker starts.');
			const outputs = [work(), work()];
			assert.equal(outputs.filter(output => /Notes workspace summary: 2 saved notes/.test(output)).length, 1);
		} else {
			assert.equal(await active(), 1, 'Only the count check can be claimed initially.');
			work();
		}
		assert.equal(await active(), 0, 'The failed count check has left the active queue.');
		let failedId = deliveryId;
		if (client) {
			const rows = await client.lRange(env.QUEUE_REDIS_PREFIX + ':failed', 0, 1);
			assert.equal(rows.length, 1);
			const failure = JSON.parse(rows[0]);
			assert.equal(failure.id, deliveryId);
			assert.match(failure.exception, /Expected 3 saved notes\. Found 2\./);
			assert.equal(failure.payload.chained?.length ?? 0, successors);
		} else if (edition.name === 'TypeScript') {
			const [rows] = await admin.query('SELECT id, exception, payload FROM ??.jobs_failed WHERE queue=?', [schema, lane]);
			assert.equal(rows.length, 1);
			assert.match(rows[0].exception, /Expected 3 saved notes\. Found 2\./);
			assert.equal(JSON.parse(rows[0].payload).chained?.length ?? 0, successors);
			failedId = String(rows[0].id);
		} else {
			const state = edition.name === 'Go' ? 'state' : 'status';
			const [[failure]] = await admin.query(
				'SELECT last_error, chained FROM ??.?? WHERE id=? AND ??=?',
				[schema, queueTables[edition.name], deliveryId, state, 'failed'],
			);
			assert.match(failure.last_error, /Expected 3 saved notes\. Found 2\./);
			assert.equal(JSON.parse(failure.chained)?.length ?? 0, successors);
		}
		if (batch) {
			if (!client) {
				const table = queueTables[edition.name];
				const field = edition.name === 'TypeScript' ? '$.data.expectedCount' : '$.expectedCount';
				await admin.query(
					`CREATE TRIGGER ??.reject_batch_tail BEFORE INSERT ON ??.?? FOR EACH ROW
					BEGIN IF NEW.??=? AND JSON_EXTRACT(NEW.payload,?) IS NULL
					THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='reject second summary submission'; END IF; END`,
					[schema, schema, table, queueColumn, lane, field],
				);
				try {
					invokeResult(edition, edition.command, [...edition.console, submission, '3'], env,
						/batch item 2|reject second summary submission/i);
					assert.equal(await active(), 1, 'A rejected second submission leaves the first receipt intact.');
				} finally {
					await admin.query('DROP TRIGGER ??.reject_batch_tail', [schema]);
				}
			}
			console.log(`${edition.name} Notes ran both independent batch deliveries despite one failing via ${env.QUEUE_DRIVER}`);
			return;
		}
		await addNote();
		assert.match(run('queue:retry', failedId), /Retried failed job/);
		assert.equal(await active(), 1, 'Replay should release only the replaced check.');
		assert.match(work(), /Notes workspace summary: 3 saved notes/);
		assert.equal(await active(), 1, 'A successful check releases exactly one summary.');
		assert.match(work(), /Notes workspace summary: 3 saved notes/);
		assert.equal(await active(), 0, 'The summary ends the chain.');
		console.log(`${edition.name} Notes kept the summary held after failure and released it after replay via ${env.QUEUE_DRIVER}`);
	} finally {
		if (client?.isOpen) await client.quit();
	}
}

/** Runs both operator entry points against the real worker and retained history. */
async function exerciseRecordedSummary(edition, schema, env) {
	const output = invoke(edition, edition.command, [...edition.console, 'queue:record-summary'], env);
	await assertRecordedSummary(edition, schema, env, JSON.parse(output.split('\n').at(-1)));

	const kind = 'demo.record-workspace-summary';
	const source = 'named-operator';
	const data = JSON.stringify({ tenantId: 'notes-workspace', input: { source } });
	const named = invoke(edition, edition.command, [
		...edition.console, 'queue:dispatch', kind, data, '--queue', 'notes-scheduled',
	], env);
	const delivered = /^\[queue\] Dispatched demo\.record-workspace-summary as job ([A-Za-z0-9-]+)\.$/m.exec(named);
	assert.ok(delivered, named);
	const [runs] = await admin.query(
		"SELECT id FROM ??.job_runs WHERE job_type=? AND tenant_id=? AND JSON_UNQUOTE(JSON_EXTRACT(input,'$.source'))=?",
		[schema, kind, 'notes-workspace', source],
	);
	assert.equal(runs.length, 1, 'Named dispatch must retain the original input before a worker starts.');
	await assertRecordedSummary(edition, schema, env, { runId: runs[0].id, deliveryId: delivered[1] });
	console.log(`${edition.name} Notes retained direct and named dispatches via ${env.QUEUE_DRIVER}`);
}

/** Verifies progress and diagnostics before and after a separate Notes worker runs. */
async function assertRecordedSummary(edition, schema, env, { runId, deliveryId }) {
	assert.match(runId, /^[0-9A-Z]{26}$/);
	assert.ok(typeof deliveryId === 'string' && deliveryId);
	if (env.QUEUE_DRIVER === 'redis') assert.match(deliveryId, /^[1-9][0-9]*$/);
	/** Reads the retained run before and after the worker without inspecting the queue transport's table. */
	async function read() {
		const [[row]] = await admin.query("SELECT job_type,tenant_id,status,completed,total,attempt_count,JSON_EXTRACT(result,'$.noteCount') AS note_count FROM ??.job_runs WHERE id=?", [schema, runId]);
		return row;
	}
	assert.deepEqual(await read(), {
		job_type: 'demo.record-workspace-summary', tenant_id: 'notes-workspace', status: 'waiting',
		completed: 0, total: null, attempt_count: 0, note_count: null,
	});
	invoke(edition, edition.command, [...edition.console, 'queue:work', '--once', '--queue', 'notes-scheduled'], env);
	const saved = await read();
	assert.deepEqual({ ...saved, note_count: Number(saved.note_count) }, {
		job_type: 'demo.record-workspace-summary', tenant_id: 'notes-workspace', status: 'completed',
		completed: 1, total: 1, attempt_count: 1, note_count: 2,
	});
	const [attempts] = await admin.query('SELECT status,delivery_id FROM ??.job_run_attempts WHERE run_id=?', [schema, runId]);
	assert.deepEqual(attempts, [{ status: 'completed', delivery_id: deliveryId }]);
	const [events] = await admin.query('SELECT message FROM ??.job_run_events WHERE run_id=? ORDER BY message', [schema, runId]);
	assert.deepEqual(events.map(event => event.message), ['Attempt started', 'Counted saved notes', 'Run completed']);
}

/** Verifies cancellation survives a rejected SQL update and keeps the original run without creating an attempt. */
async function exerciseCancelledDelivery(edition, schema, env) {
	const client = broker ? createClient({ url: broker.toString(), socket: { reconnectStrategy: false } }) : undefined;
	const jobsKey = env.QUEUE_REDIS_PREFIX + ':jobs';
	const journalKey = env.QUEUE_REDIS_PREFIX + ':cancelled-runs';
	const queueTables = { TypeScript: 'jobs', Go: 'db3_go_jobs', Rust: 'db3_queue_jobs' };
	/** Runs one operator command and decodes its durable acknowledgement. */
	const run = (...args) => JSON.parse(invoke(edition, edition.command, [...edition.console, ...args], env).split('\n').at(-1));
	try {
		await client?.connect();
		const { runId, deliveryId } = run('queue:record-summary');
		assert.match(runId, /^[0-9A-Z]{26}$/);
		assert.ok(deliveryId);
		/** Reads the run independently of the waiting delivery and operator reporter. */
		async function savedRun() {
			const [[row]] = await admin.query(
				`SELECT id,job_type,tenant_id,input,delivery_key,status,attempt_count,error,
					cancel_requested_at,completed_at FROM ??.job_runs WHERE id=?`, [schema, runId],
			);
			return row;
		}
		/** Inspects only the exact receipt across the two supported transports. */
		async function hasDelivery() {
			if (client) return Boolean(await client.hExists(jobsKey, deliveryId));
			const [[row]] = await admin.query(
				'SELECT COUNT(*) AS n FROM ??.?? WHERE id=?', [schema, queueTables[edition.name], deliveryId],
			);
			return Number(row.n) === 1;
		}
		const waiting = await savedRun();
		assert.equal(waiting.status, 'waiting');
		assert.equal(waiting.attempt_count, 0);
		assert.equal(waiting.completed_at, null);
		assert.equal(waiting.tenant_id, 'notes-workspace');
		assert.ok(waiting.delivery_key);
		assert.equal(await hasDelivery(), true);
		await admin.query(
			`CREATE TRIGGER ??.reject_run_cancel BEFORE UPDATE ON ??.job_runs FOR EACH ROW
			 IF NEW.id=? AND NEW.status='cancelled' THEN
				SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='reject retained cancellation';
			 END IF`, [schema, schema, runId],
		);
		try {
			invokeResult(edition, edition.command, [...edition.console, 'queue:cancel-delivery', deliveryId], env,
				/reject retained cancellation|queue database operation failed/i);
			assert.deepEqual(await savedRun(), waiting);
			assert.equal(await hasDelivery(), !client, 'SQL rolls back deletion while Redis journals the removed delivery.');
			if (client) {
				const receipt = JSON.parse(await client.hGet(journalKey, deliveryId));
				assert.deepEqual(receipt, { jobType: waiting.job_type, runId, deliveryKey: waiting.delivery_key });
			}
		} finally {
			await admin.query('DROP TRIGGER ??.reject_run_cancel', [schema]);
		}
		assert.deepEqual(run('queue:cancel-delivery', deliveryId), { cancelled: true });
		const saved = await savedRun();
		assert.ok(saved.cancel_requested_at && saved.completed_at);
		assert.deepEqual(saved, {
			...waiting, status: 'cancelled', error: 'Cancelled by the operator.',
			cancel_requested_at: saved.cancel_requested_at, completed_at: saved.completed_at,
		});
		const [attempts] = await admin.query('SELECT status FROM ??.job_run_attempts WHERE run_id=?', [schema, runId]);
		assert.deepEqual(attempts, []);
		assert.equal(await hasDelivery(), false);
		if (client) assert.equal(await client.hGet(journalKey, deliveryId), null);
		assert.deepEqual(run('queue:cancel-delivery', deliveryId), { cancelled: false });
		console.log(`${edition.name} Notes cancelled a waiting recorded delivery via ${env.QUEUE_DRIVER} and recovered from a rejected history update`);
	} finally {
		if (client?.isOpen) await client.quit();
	}
}

/** Removes only the test edition's randomly allocated broker keys. */
async function clearBrokerPrefix(url, prefix) {
	const client = createClient({ url, socket: { reconnectStrategy: false } });
	await client.connect();
	try {
		for await (const keys of client.scanIterator({ MATCH: prefix + ':*' })) {
			if (keys.length) await client.del(keys);
		}
	} finally { await client.quit(); }
}

/** Runs a finite console or worker process without returning its environment in failures. */
function invoke(edition, command, args, env) {
	return invokeResult(edition, command, args, env).stdout.trim();
}

/** Collects stdout and diagnostics for finite executable invocations. */
function invokeResult(edition, command, args, env, refusal) {
	const result = spawnSync(command, args, { cwd: edition.cwd, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 1 << 20 });
	assert.equal(result.status, refusal ? 1 : 0, `${edition.name} ${args.join(' ')} exited unexpectedly: ${result.error?.message ?? result.signal ?? result.stderr}`);
	if (refusal) assert.match(result.stderr, refusal);
	return result;
}

/** Checks scheduling and admission through the public MariaDB worker command in each edition. */
async function exerciseSQLWorker(edition, schema, env, origin, first) {
	const { producerJob, producerQueue, summaryRepairQueue, summaryDelayedQueue, summaryPool, summaryRepairPool } = queue.notes;
	const table = { TypeScript: 'jobs', Go: 'db3_go_jobs', Rust: 'db3_queue_jobs' }[edition.name];
	const column = { TypeScript: "'queued'", Go: 'state', Rust: 'status' }[edition.name];
	const observations = `\`${schema}\`.fixture_claims`;
	// Observe actual database claim times, independently of stdout delivery and process scheduling.
	await admin.query(`CREATE TABLE ${observations} (job_id VARCHAR(40) PRIMARY KEY, claimed_ms BIGINT NOT NULL)`);
	await admin.query(`CREATE TRIGGER \`${schema}\`.fixture_claim AFTER UPDATE ON \`${schema}\`.\`${table}\`
		FOR EACH ROW BEGIN
			IF NEW.attempts > OLD.attempts THEN
				INSERT IGNORE INTO ${observations} VALUES (NEW.id, CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS SIGNED));
			END IF;
		END`);
	/** Runs a producer or finite worker using the test's selected schema. */
	const producer = (...args) => invoke(edition, edition.command, [...edition.console, ...args], env);
	/** Dispatches a real summary delivery through the selected SQL backend. */
	function stage(destination, ...options) {
		const output = producer('queue:dispatch', producerJob, '{}', `--queue=${destination}`, ...options);
		const staged = / as job ([A-Z0-9]+)\./.exec(output);
		assert.ok(staged, output);
		return staged[1];
	}
	/** Inspects the fixture's exact delivery using its backend's persisted representation. */
	async function state(id) {
		const [[row]] = await admin.query(`SELECT ${column} AS outcome,attempts FROM \`${schema}\`.\`${table}\` WHERE id=?`, [id]);
		return row && { ...row, outcome: row.outcome === 'pending' ? 'queued' : row.outcome };
	}

	const second = stage(producerQueue);
	const repair = stage(summaryRepairQueue);
	const secondRepair = stage(summaryRepairQueue);
	const delayed = stage(summaryDelayedQueue, `--delay=${queue.delaySeconds}`);
	const args = ['queue:work', `--queues=${summaryDelayedQueue},${summaryRepairQueue},${producerQueue}`, `--exclude-queues=${summaryRepairQueue}`, '--max-jobs=2', '--once'];
	const once = producer(...args);
	assert.equal(once.split('Notes workspace summary: 2 saved notes').length, 2, once);
	assert.ok(once.includes(`Processed ${producerJob}#${first}`), once);
	assert.deepEqual(await state(first), edition.name === 'TypeScript' ? undefined : { outcome: 'succeeded', attempts: 1 });
	for (const id of [second, repair, secondRepair, delayed]) assert.deepEqual(await state(id), { outcome: 'queued', attempts: 0 });
	const checked = invoke(edition, edition.command, [...edition.console, 'queue', '--once', `--exclude-queues=${producerQueue},${summaryRepairQueue}`],
		{ ...env, DB3_QUEUES: '*' });
	assert.match(checked, /No jobs available/);
	invokeResult(edition, edition.command, [...edition.console, 'queue:work', '--once'],
		{ ...env, DATABASE_URL: '', DB3_DATABASE_DSN: '', DB3_DEMO_DATABASE_URL: '', DB3_QUEUES: '' }, /takes no queues/i);
	invokeResult(edition, edition.command, [...edition.console, 'queue:work', '--once', '--interval=1.5'],
		{ ...env, DATABASE_URL: '', DB3_DATABASE_DSN: '', DB3_DEMO_DATABASE_URL: '' }, /(?:invalid numeric value for --interval|--interval requires a (?:positive whole )?number)/i);
	invokeResult(edition, edition.command, [...edition.console, 'queue:work', '--once', '--max-jobs=1.5'],
		{ ...env, DATABASE_URL: '', DB3_DATABASE_DSN: '', DB3_DEMO_DATABASE_URL: '' }, /(?:invalid numeric value for --max-jobs|--max-jobs requires a (?:positive whole )?number)/i);

	const native = edition.name !== 'TypeScript';
	const token = randomBytes(32).toString('base64url');
	const webEnv = { ...env, ...(native ? { DB3_NOTES_REALTIME_TOKEN: token } : {}) };
	const workerName = 'notes-sql-worker';
	const workerEnv = {
		...webEnv, ...(native ? { DB3_NOTES_REALTIME_URL: origin + '/_internal/realtime/publish' } : {}),
		QUEUE_WORKER_NAME: 'unused-environment-name', QUEUE_WORKER_INTERVAL_MS: '', QUEUE_WORKER_VERBOSE: 'yes', PLATFORM_LOG_FORMAT: 'json',
		QUEUE_WORKER_MAX_JOBS_PER_TICK: '3',
	};
	const startupMarkers = [
		workerStartupMarker(edition.name, producerQueue, workerName, 300, 1),
		workerStartupMarker(edition.name, summaryRepairQueue, workerName, 800, 1),
	];
	if (native) startupMarkers.push('Notes MariaDB queue relay ready.');
	let captured = '';
	let changed = Promise.withResolvers();
	/** Captures real worker acknowledgements as they arrive. */
	function onOutput(chunk) {
		captured = (captured + chunk).slice(-16_000);
		changed.resolve();
		changed = Promise.withResolvers();
	}
	/** Waits for the selected job's successful attempt and verifies committed storage. */
	async function delivered(id) {
		const marker = `Processed ${producerJob}#${id} on `;
		/** Rechecks only when the worker emits additional output. */
		async function receipt() {
			while (!captured.includes(marker)) await changed.promise;
		}
		try { await bounded(receipt(), 10_000, `${edition.name} MariaDB worker did not commit ${id}`); }
		catch (cause) { throw new Error(`${cause.message}\n${captured}`, { cause }); }
		assert.deepEqual(await state(id), edition.name === 'TypeScript' ? undefined : { outcome: 'succeeded', attempts: 1 });
	}
	let stopWeb;
	let stopWorker;
	try {
		if (native) stopWeb = await start({ ...edition, args: edition.web, env: webEnv });
		stopWorker = await start({ ...edition, name: edition.name + ' MariaDB console worker',
			args: [...edition.console, 'queue:work', `--pool=${summaryPool},${summaryRepairPool}`, `--name=${workerName}`, '--max-jobs=1'], env: workerEnv, onOutput,
			ready: startupMarkers,
		});
		await delivered(second);
		await delivered(repair);
		await delivered(secondRepair);
		assert.ok(captured.includes(oneJobTickMarker(edition.name)), captured);
		const [repairs] = await admin.query(`SELECT job_id,claimed_ms FROM ${observations} WHERE job_id IN (?,?) ORDER BY claimed_ms`, [repair, secondRepair]);
		assert.deepEqual(repairs.map(row => row.job_id), [repair, secondRepair]);
		assert.ok(repairs[1].claimed_ms - repairs[0].claimed_ms >= 790, `${edition.name} claimed past the batch limit: ${JSON.stringify(repairs)}`);
		const output = invokeResult(edition, edition.command,
			[...edition.console, 'queue:dispatch', producerJob, '{}', `--queue=${summaryRepairQueue}`], workerEnv);
		assert.doesNotMatch(output.stderr, /notification was unavailable/);
		const late = / as job ([A-Z0-9]+)\./.exec(output.stdout);
		assert.ok(late, output.stdout);
		await delivered(late[1]);
		assert.deepEqual(await state(delayed), { outcome: 'queued', attempts: 0 });
	} finally {
		try { assert.equal((await stopWorker?.())?.code ?? 0, 0, captured); }
		finally { assert.equal((await stopWeb?.())?.code ?? 0, 0); }
	}
	const workerTable = { TypeScript: 'jobs_workers', Go: 'db3_go_queue_workers', Rust: 'db3_queue_workers' }[edition.name];
	const [slots, busy, lastJob] = native ? ['concurrency', 'JSON_LENGTH(active_jobs)', 'last_job_at_ms'] : ['slots', 'busy', 'last_job_at'];
	const [rows] = await admin.query(`SELECT name,${slots} AS slots,status,${busy} AS busy,processed,failed,${lastJob} IS NOT NULL AS completed
		FROM \`${schema}\`.\`${workerTable}\` WHERE name=? ORDER BY slots`, [workerName]);
	assert.deepEqual(rows.map(({ name, slots, status, busy }) => ({ name, slots, status, busy })), [
		{ name: workerName, slots: 1, status: 'stopped', busy: 0 },
		{ name: workerName, slots: 2, status: 'stopped', busy: 0 },
	]);
	assert.ok(rows.every(row => row.completed === 1 && row.failed === 0 && row.processed > 0), JSON.stringify(rows));
	assert.equal(rows.reduce((total, row) => total + row.processed, 0), 4);
	const oneShot = invoke(edition, edition.command,
		[...edition.console, 'queue:work', `--pool=${summaryPool}`, '--once', '--interval=86400000'],
		{ ...env, DB3_NOTES_REALTIME_TOKEN: token, DB3_NOTES_REALTIME_URL: '' });
	assert.match(oneShot, /No jobs available/);
	// Remove the manual delayed fixture before testing the separate app retirement policy.
	const [cleanup] = await admin.query(`DELETE FROM \`${schema}\`.\`${table}\` WHERE id=? AND attempts=0`, [delayed]);
	assert.equal(cleanup.affectedRows, 1);
	console.log(`${edition.name} Notes MariaDB console enforced its batch limit, accepted work while idle and reported both drained pools`);
}

/** Delivers committed jobs to an idle native worker and verifies deadline and reconnect recovery. */
async function exerciseNativeWakeup(edition, env, origin, schema) {
	const go = edition.name === 'Go';
	const token = randomBytes(32).toString('base64url');
	const webEnv = { ...env, DB3_NOTES_REALTIME_TOKEN: token };
	const relayEnv = {
		...webEnv, DB3_NOTES_REALTIME_URL: origin + '/_internal/realtime/publish', DB3_NOTES_QUEUE_PUSH_ONLY: '1',
		QUEUE_WORKER_NAME: 'notes-relay-worker',
	};
	const relay = { ...edition, name: edition.name + ' Notes wake relay', args: edition.web, env: webEnv };
	const committed = Array.from({ length: 5 }, () => Promise.withResolvers());
	let count = 0;
	let partial = '';
	/** Resolves when the same worker has written each post-commit summary. */
	function onOutput(output) {
		const lines = (partial + output).split('\n');
		partial = lines.pop();
		for (const line of lines) {
			if (line === 'Notes workspace summary: 2 saved notes') committed[count++]?.resolve();
		}
	}
	/** Reads the retained history through a new console process. */
	function history(status) {
		return invoke(edition, edition.command, ['scheduler:history', `--status=${status}`], relayEnv)
			.split('\n').map(line => line.split('\t')).filter(line => line[1] === name);
	}
	let stopWeb;
	let stopWorker;
	try {
		stopWeb = await start(relay);
		if (!go) {
			const endpoint = origin + '/_internal/realtime/queue';
			for (const method of ['GET', 'POST']) {
				assert.equal((await fetch(endpoint, { method, signal: AbortSignal.timeout(5_000) })).status, 401);
				assert.equal((await fetch(endpoint, {
					method, headers: { Authorization: 'Bearer ' + token, Origin: origin }, signal: AbortSignal.timeout(5_000),
				})).status, 401);
			}
		}
		stopWorker = await start({
			...edition, name: edition.name + ' Notes scheduled worker', env: relayEnv,
			args: go ? ['-role=worker'] : ['queue:work', `--queue=${queue.notes.producerQueue}`, '--interval=60000'],
			ready: go ? ['db3 Go Notes worker ready', 'Notes workspace summary relay ready.'] : 'Notes MariaDB queue relay ready.',
			onOutput,
		});
		const completedBefore = new Set(history('succeeded').map(line => line[3]));
		const signalled = invokeResult(edition, edition.command, ['scheduler:run', name], relayEnv);
		assert.match(signalled.stdout, /Queued demo\.workspace-summary/);
		assert.doesNotMatch(signalled.stderr, /notification was unavailable/);
		await bounded(committed[0].promise, 6_000, edition.name + ' worker received the scheduler wakeup');
		assert.ok(history('succeeded').some(line => !completedBefore.has(line[3])));
		const submitted = invokeResult(edition, edition.command,
			['queue:dispatch', queue.notes.producerJob, '{}', '--queue', queue.notes.producerQueue], relayEnv);
		assert.match(submitted.stdout, /\[queue\] Dispatched demo\.refresh-workspace-summary/);
		assert.doesNotMatch(submitted.stderr, /notification was unavailable/);
		await bounded(committed[1].promise, 6_000, edition.name + ' worker received the queue dispatch wakeup');

		assert.equal((await stopWeb()).code, 0);
		stopWeb = undefined;
		const waitingBefore = new Set(history('queued').map(line => line[3]));
		const missed = invokeResult(edition, edition.command, ['scheduler:run', name], relayEnv);
		assert.match(missed.stdout, /Queued demo\.workspace-summary/);
		assert.match(missed.stderr, /notification was unavailable/);
		const waiting = history('queued').filter(line => !waitingBefore.has(line[3]));
		assert.equal(waiting.length, 1, 'Relay loss must leave one new durable job');
		assert.equal(count, 2, 'A disconnected worker awaits its next signal or deadline');
		stopWeb = await start(relay);
		await bounded(committed[2].promise, 12_000, edition.name + ' worker reconciled work after relay reconnection');
		assert.ok(history('succeeded').some(line => line[3] === waiting[0][3]));

		const deferred = invokeResult(edition, edition.command,
			['queue:dispatch', queue.notes.producerJob, '{}', '--queue', queue.notes.producerQueue, '--delay=3'], relayEnv);
		assert.doesNotMatch(deferred.stderr, /notification was unavailable/);
		const scheduled = / as job ([A-Z0-9]+)\./.exec(deferred.stdout);
		assert.ok(scheduled, deferred.stdout);
		const table = go ? 'db3_go_jobs' : 'db3_queue_jobs';
		const state = go ? 'state' : 'status';
		/** Reads the delayed delivery's own durable state. */
		const status = async () => {
			const [[row]] = await admin.query(`SELECT ${state} AS outcome,attempts FROM \`${schema}\`.\`${table}\` WHERE id=?`, [scheduled[1]]);
			return row;
		};
		assert.deepEqual(await status(), { outcome: go ? 'queued' : 'pending', attempts: 0 });
		await bounded(committed[3].promise, 8_000, edition.name + ' worker woke at a stored delivery deadline');
		assert.equal((await stopWorker()).code, 0);
		stopWorker = undefined;
		assert.deepEqual(await status(), { outcome: 'succeeded', attempts: 1 });
		const workerTable = go ? 'db3_go_queue_workers' : 'db3_queue_workers';
		const [workers] = await admin.query(`SELECT status,processed FROM \`${schema}\`.\`${workerTable}\`
			WHERE name=? AND JSON_CONTAINS(queues, JSON_QUOTE(?))`, [relayEnv.QUEUE_WORKER_NAME, queue.notes.producerQueue]);
		assert.deepEqual(workers, [{ status: 'stopped', processed: 4 }]);
		console.log(`${edition.name} Notes woke on a commit, reconciled after relay reconnection and delivered a delayed job`);

		if (!go) return;
		assert.equal((await stopWeb()).code, 0);
		stopWeb = undefined;
		stopWeb = await start({ ...relay, name: 'Go Notes combined web and worker', args: ['-role=all'], onOutput });
		const combinedBefore = new Set(history('succeeded').map(line => line[3]));
		assert.match(invoke(edition, edition.command, ['scheduler:run', name], relayEnv), /Queued demo\.workspace-summary/);
		await bounded(committed[4].promise, 6_000, 'Go combined role received a local wake from the console relay');
		assert.ok(history('succeeded').some(line => !combinedBefore.has(line[3])));
	} finally {
		try { assert.equal((await stopWorker?.())?.code ?? 0, 0); }
		finally { assert.equal((await stopWeb?.())?.code ?? 0, 0); }
	}
}

/** Changes the real Go Notes feature installation while preserving Notes and terminal receipts. */
async function exerciseGoInstalledApp(edition, env, origin, cookie) {
	const configured = { ...env };
	delete configured.DB3_NOTES_WORKSPACE_SUMMARY;
	/** Invokes an installed Notes command under durable app state alone. */
	const command = (...args) => invoke(edition, edition.command, args, configured);
	/** Reads the current installation state from the ordinary operator CLI. */
	function state() {
		return JSON.parse(command('apps:list')).find(app => app.id === 'workspace-summary')?.state;
	}
	assert.equal(state(), 'enabled');
	const completed = command('scheduler:history', '--status=succeeded');
	const web = { ...edition, args: edition.web, env: configured };
	let stop;
	try {
		stop = await start(web);
		const list = (await request(origin, '/api/notes', 200, { cookie })).data;
		assert.equal(list.notes.length, 2);
		const live = JSON.parse(command('apps:runtimes'));
		assert.equal(live.length, 1);
		assert.equal(live[0].ownsLock, true);
		invokeResult(edition, edition.command, ['apps:disable', 'workspace-summary'], configured, /stopped and drained runtimes/);
		assert.equal(state(), 'enabled');
		assert.equal((await stop()).code, 0);
		stop = undefined;
		assert.deepEqual(JSON.parse(command('apps:runtimes')), []);

		command('apps:disable', 'workspace-summary');
		assert.equal(state(), 'disabled');
		assert.ok(!command('scheduler:list').split('\n').includes(declaration));
		invokeResult(edition, edition.command, ['scheduler:run', name], configured, /no schedule named/);
		assert.equal(command('scheduler:history', '--status=succeeded'), completed);
		invoke(edition, edition.command, edition.migration.args, env);
		assert.equal(state(), 'disabled', 'The legacy migration option must preserve the operator decision.');
		command('apps:enable', 'workspace-summary');
		assert.equal(command('scheduler:history', '--status=succeeded'), completed);
		command('apps:uninstall', 'workspace-summary');
		assert.equal(state(), 'uninstalled');
		command('apps:install', 'workspace-summary');
		assert.equal(state(), 'enabled');
		assert.match(command('scheduler:run', name), /Queued demo\.workspace-summary/);
		assert.match(command(...edition.worker), /Notes workspace summary: 2 saved notes/);
		assert.deepEqual(JSON.parse(command('apps:runtimes')), []);
		console.log('Go Notes installed, disabled, enabled and uninstalled an optional app with its data and completed receipts retained');
	} finally {
		assert.equal((await stop?.())?.code ?? 0, 0);
	}
}

/** Seeds private Notes through ordinary HTTP and settles a scheduled job in a different process. */
async function exercise(edition, afterSeed) {
	const schema = (databaseOutage ? 'db3_rust_demo_outage_' : 'db3_notes_scheduler_') + randomBytes(6).toString('hex');
	const directory = resolve(root, edition.name);
	await mkdir(directory);
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const target = new URL(database);
	target.pathname = '/' + schema;
	const env = {
		PATH: process.env.PATH, TMPDIR: directory, NODE_ENV: 'development', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: port,
		PLATFORM_LOG_DEVTOOLS: '0',
		DB_CONNECTION: 'mariadb', DATABASE_URL: target.toString(), DB3_DEMO_DATABASE_URL: target.toString(),
		DB3_DATABASE_DSN: `${auth.user}:${auth.password}@tcp(127.0.0.1:${database.port || 3306})/${schema}?parseTime=true`,
		DB3_DEMO_PORT: port, DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: resolve(directory, 'files'),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_AI_MODE: 'simulated',
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '', QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database',
		DB3_NOTES_WORKSPACE_SUMMARY: '1',
	};
	await admin.query('CREATE DATABASE ' + schema);
	let stop;
	try {
		const helpCommand = cancelled ? 'queue:cancel-delivery' : chained ? 'queue:chain-summary' : 'queue:dispatch';
		const help = invoke(edition, edition.command, [...edition.console, helpCommand, '--help'], {
			...env, DB_CONNECTION: '', DATABASE_URL: '', DB3_DEMO_DATABASE_URL: '', DB3_DATABASE_DSN: '',
		});
		assert.ok(help.includes(helpCommand));
		invoke(edition, edition.migration.command ?? edition.command, edition.migration.args, env);
		if (databaseOutage) {
			await verifyNotesDatabaseRecovery(edition, schema, env, origin, admin, invoke);
			return;
		}
		if (cancelled) {
			const prefix = 'db3:notes-cancelled:' + randomBytes(8).toString('hex');
			const selected = broker ? {
				...env, QUEUE_DRIVER: 'redis', QUEUE_REDIS_URL: broker.toString(), QUEUE_REDIS_PREFIX: prefix,
			} : env;
			try {
				await exerciseCancelledDelivery(edition, schema, selected);
			} finally {
				if (broker) await clearBrokerPrefix(broker.toString(), prefix);
			}
			return;
		}
		/** Uses the same installed-app operator commands for reading and submitting work. */
		const scheduler = (...args) => invoke(edition, edition.command, [...edition.console, ...args], env);
		if (!chained) {
			assert.ok(scheduler('scheduler:list').split('\n').includes(declaration), edition.name);
			assert.match(scheduler('scheduler:history'), /No scheduled runs found/);
		}
		stop = await start({ ...edition, args: edition.web, env });
		const owner = await request(origin, '/api/register', 201, { method: 'POST', body: fixture.owner });
		assert.ok(owner.cookie);
		for (const title of ['First scheduled note', 'Second scheduled note']) {
			await request(origin, '/api/notes', 201, {
				method: 'POST', cookie: owner.cookie, body: { title, body: fixture.note.body },
			});
		}
		if (afterSeed) {
			assert.equal((await stop()).code, 0);
			stop = undefined;
			return await afterSeed({ edition, env, schema, admin });
		}
		if (chained) {
			for (const batch of batched ? [true, false] : [false]) {
				const prefix = 'db3:notes-submission:' + randomBytes(8).toString('hex');
				const selected = broker ? {
					...env, QUEUE_DRIVER: 'redis', QUEUE_REDIS_URL: broker.toString(), QUEUE_REDIS_PREFIX: prefix,
				} : env;
				try {
					await exerciseSummarySubmission(edition, schema, selected, batch, () => request(origin, '/api/notes', 201, {
						method: 'POST', cookie: owner.cookie, body: { title: 'Third scheduled note', body: fixture.note.body },
					}));
				} finally {
					if (broker) await clearBrokerPrefix(broker.toString(), prefix);
				}
			}
			return;
		}
		assert.equal((await stop()).code, 0);
		stop = undefined;

		if (broker) {
			const prefix = 'db3:recorded-notes:' + randomBytes(8).toString('hex');
			try {
				await exerciseRecordedSummary(edition, schema, {
					...env,
					QUEUE_DRIVER: 'redis', QUEUE_REDIS_URL: broker.toString(), QUEUE_REDIS_PREFIX: prefix,
				});
			} finally { await clearBrokerPrefix(broker.toString(), prefix); }
			return;
		}

		assert.match(scheduler('scheduler:run', name), /\[scheduler\] Queued demo\.workspace-summary \([A-Za-z0-9]+\)\./);
		const rows = scheduler('scheduler:history', '--status=queued').split('\n').map(line => line.split('\t'));
		const waiting = rows.find(line => line[1] === name && Date.parse(line[0]) <= Date.now());
		assert.ok(waiting?.[3], `${edition.name} manual schedule must be waiting`);
		assert.equal(waiting[4], '0');
		const beforeWorker = Date.now();
		const output = invoke(edition, edition.command, edition.worker, env);
		assert.match(output, /Notes workspace summary: 2 saved notes/);
		const completed = scheduler('scheduler:history', '--limit', '1', '--status=succeeded')
			.split('\n').map(line => line.split('\t')).find(line => line[1] === name);
		assert.deepEqual(completed?.slice(1, 5), [name, 'succeeded', waiting[3], '1']);
		const future = scheduler('scheduler:history', '--status=queued').split('\n').map(line => line.split('\t'))
			.find(line => line[1] === name && line[3] !== waiting[3]);
		assert.ok(future && Date.parse(future[0]) > beforeWorker, 'A worker claim must leave a future hourly receipt.');
		assert.ok(future[0].endsWith(':00:00.000Z'));
		console.log(`${edition.name} Notes queued a workspace summary, counted two saved notes in a separate worker and retained its history`);
		await exerciseRecordedSummary(edition, schema, env);
		invokeResult(edition, edition.command, [...edition.console, 'queue:dispatch', queue.notes.producerJob, '[]'], env, /job data must be a JSON object/i);
		const producer = scheduler('queue:dispatch', queue.notes.producerJob, '{}', '--queue', queue.notes.producerQueue, `--tries=${queue.retryAttempts}`);
		const staged = /\[queue\] Dispatched demo\.refresh-workspace-summary as job ([A-Z0-9]+)\./.exec(producer);
		assert.ok(staged);
		invokeResult(edition, edition.command, [...edition.console, 'queue:retry', staged[1]], env, /failed queue job.*not found/i);
		await exerciseSQLWorker(edition, schema, env, origin, staged[1]);
		if (edition.name !== 'TypeScript') {
			await exerciseNativeWakeup(edition, env, origin, schema);
		}
		if (edition.name === 'Go') {
			await exerciseGoInstalledApp(edition, env, origin, owner.cookie);
		}
	} finally {
		try { await stop?.(); } finally { await admin.query('DROP DATABASE ' + schema); }
	}
}

try {
	const goBinary = nativeGo ? resolve(nativeGo) : resolve(root, 'db3-notes');
	const rustBinary = nativeRust ? resolve(nativeRust) : resolve(root, 'db3-demo');
	if (!nativeGo) {
		prepare('Go Notes build', 'go', ['build', '-o', goBinary, redis ? '.' : './cmd/db3-notes'], redis ? resolve(go, 'examples/notes-redis') : go);
		prepare('Rust Notes API build', 'cargo', [
			'build', '--locked', '-p', 'db3-demo', '--no-default-features', ...(redis ? ['--features', 'redis-queue'] : []),
		], rust);
		// Keep this run's API binary when another fixture builds a different feature profile.
		await copyFile(resolve(rust, process.env.CARGO_TARGET_DIR || 'target', 'debug', 'db3-demo'), rustBinary);
	}
	admin = await createConnection({ host: database.hostname, port: Number(database.port || 3306), ...auth, connectTimeout: 5000 });
	const { prefix: notesConsole, ...typescriptProject } = typescriptNotesProject();
	const typescriptEdition = {
		...typescriptProject, name: 'TypeScript',
		web: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.',
		console: notesConsole,
		worker: ['--import', 'tsx', 'server/queue.ts', 'queue:work', '--queue=notes-scheduled', '--once'],
		migration: { command: 'npm', args: ['run', 'db:migrate'] },
	};
	const goEdition = {
		name: 'Go', command: goBinary, cwd: go,
		web: ['-role=web'], combined: ['-role=all'], ready: 'db3 Go Notes ready at',
		console: [], worker: ['-workspace-summary-once'], migration: { args: ['-migrate'] },
	};
	const rustEdition = {
		name: 'Rust', command: rustBinary, cwd: rust,
		web: ['--web'], combined: [], ready: 'db3 Rust demo ready at',
		console: [], worker: ['--workspace-summary-once'], migration: { args: ['--migrate'] },
	};
	if (mixed) {
		await exercise(typescriptEdition, ts => exercise(goEdition, go => exercise(rustEdition, rust =>
			exerciseMixedRedisChain([ts, go, rust], broker.href, {
				invoke, clear: clearBrokerPrefix, assertRecorded: assertRecordedSummary,
			}),
		)));
	} else {
		const caseId = {
			'': 'workflows.queue-console.v1',
			'--database-outage': 'workflows.database-recovery.v1',
			'--composed': 'workflows.queue-composition.v1',
			'--cancelled': 'workflows.queue-cancellation.v1',
		}[extra[0] ?? ''];
		for (const edition of [typescriptEdition, goEdition, rustEdition]) {
			await verifyCompatibilityCase(caseId, edition.name, () => exercise(edition));
		}
	}
} finally {
	try { await admin?.end(); } finally { await rm(root, { force: true, recursive: true }); }
}
