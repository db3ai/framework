import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { availablePort, bounded, notesFixtureBinaries, prepare, preparedNativeNotes, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { startLoopbackMail } from './loopback-mail.mjs';
import { cloudQueueReaders, openCloudQueue } from './verify-cloud-queue.mjs';
import { queueFailureSummaries } from './verify-queue-failures.mjs';

const parameters = process.argv.slice(2);
const cloudRoot = parameters.length === 4 && parameters.at(-1) === '--cloud' ? parameters.shift() : process.env.DB3_CLOUD_CHECKOUT;
const [goCheckout, rustCheckout, ...extra] = parameters;
const [mode] = extra;
assert.ok(goCheckout && rustCheckout && extra.length <= 1 && [undefined, '--cloud', '--combined-shutdown', '--workflow-delivery'].includes(mode),
	'Usage: node contracts/test-notes-notifications.mjs [CLOUD_CHECKOUT] GO_CHECKOUT RUST_CHECKOUT [--cloud | --combined-shutdown | --workflow-delivery]');
const combinedShutdown = mode === '--combined-shutdown';
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Set DB3_TEST_DATABASE_URL to a disposable MariaDB login.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && ['127.0.0.1', 'localhost'].includes(database.hostname),
	'Use a disposable IPv4 loopback MariaDB listener for the three-edition notification case.');
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const typescript = typescriptNotesProject();
assert.ok(mode !== '--cloud' || cloudRoot, '--cloud requires the local Cloud checkout');
const cloud = mode === '--cloud' ? await cloudQueueReaders(resolve(cloudRoot)) : null;
const username = decodeURIComponent(database.username);
const password = decodeURIComponent(database.password);
const port = Number(database.port || 3306);
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-notifications-'));
const queue = JSON.parse(await readFile(new URL('fixtures/queue-replay.json', import.meta.url), 'utf8'));
assert.equal(queue.version, 1);
const { deadline: retry } = JSON.parse(await readFile(new URL('fixtures/queue-retry-policy-v1.json', import.meta.url), 'utf8'));
const admin = await createConnection({ host: database.hostname, port, user: username, password, connectTimeout: 5000 })
	.catch(async error => { await rm(root, { recursive: true, force: true }); throw error; });
const inbox = '/api/inbox';
const notifications = '/api/notifications';
const runFile = promisify(execFile);

/** Uses the public HTTP and worker entry points to exercise one edition's durable delivery. */
async function exercise(edition) {
	const directory = resolve(root, edition.name);
	const outbox = resolve(directory, 'outbox');
	await mkdir(outbox, { mode: 0o700, recursive: true });
	const schema = 'db3_notes_notify_' + randomBytes(8).toString('hex');
	const origin = 'http://127.0.0.1:' + await availablePort();
	const url = new URL(database);
	url.pathname = '/' + schema;
	const env = {
		...process.env,
		NODE_ENV: 'development', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: new URL(origin).port,
		PLATFORM_LOG_DEVTOOLS: '0',
		DB_CONNECTION: 'mariadb', DATABASE_URL: url.toString(), DB3_DEMO_DATABASE_URL: url.toString(),
		DB3_DATABASE_DSN: username + ':' + password + '@tcp(' + database.hostname + ':' + port + ')/' + schema + '?parseTime=true',
		DB3_DEMO_PORT: new URL(origin).port, DB3_DEMO_DATA_ROOT: directory,
		DB3_NOTES_NOTIFICATION_OUTBOX: outbox, DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_FILES: resolve(directory, 'files'),
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '', DB3_NOTES_WORKER_POOLS: '',
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '', DB3_DEMO_AI_MODE: 'simulated', GOOGLE_AUTH_CLIENT_ID: '',
		APP_KEY: '', APPS_MANAGE_ONLINE: '', APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_RECOVERY_OUTBOX: '',
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_CACHE_NAMESPACE: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_QUEUE_PREFIX: '',
		DB3_NOTES_MACHINE_GRANT_FILE: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
		DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	await admin.query('CREATE DATABASE ' + schema);
	let stop;
	try {
		prepare(edition.name + ' notification migration', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		const host = { ...edition, env };
		if (combinedShutdown) return await verifyCombinedShutdown(host, schema, origin);
		stop = await start(host);
		await request(origin, notifications, 401);
		const owner = await register(origin, 'Owner');
		const other = await register(origin, 'Reader');
		const readNote = await note(origin, owner, 'Read before the follow-up');
		const unreadNote = await note(origin, owner, 'Leave unread');
		const archivedNote = await note(origin, owner, 'Archive before delivery');
		const quietNote = await note(origin, owner, 'Stay in the app');
		const routineNote = await note(origin, owner, 'Ordinary notice');
		const importantNote = await note(origin, owner, 'Important notice');
		await submit(origin, other, readNote, false, 403);
		assert.deepEqual(await history(origin, owner), { level: 'everything', records: [] });

		const read = await submit(origin, owner, readNote);
		const unread = await submit(origin, owner, unreadNote);
		const archived = await submit(origin, owner, archivedNote);
		for (const [notice, id] of [[read, readNote], [unread, unreadNote]]) {
			assert.equal(notice.inApp.status, 'created');
			assert.deepEqual(notice.channels, { mail: 'held' });
			const retry = await submit(origin, owner, id);
			assert.deepEqual(retry, { ...notice, inApp: { ...notice.inApp, status: 'existing' } });
		}
		await request(origin, inbox + '/read?noteId=' + readNote, 200, {
			method: 'POST', cookie: owner, body: { subject: 'note:' + readNote },
		});
		await request(origin, inbox + '/' + archived.inApp.id + '?noteId=' + archivedNote, 200, {
			method: 'POST', cookie: owner, body: { transition: 'archive' },
		});
		await level(origin, owner, 'inApp');
		const quiet = await submit(origin, owner, quietNote, true);
		assert.deepEqual(quiet.channels, {});
		await level(origin, owner, 'important');
		const routine = await submit(origin, owner, routineNote);
		assert.deepEqual(routine.channels, {});
		const priority = await submit(origin, owner, importantNote, true);
		assert.deepEqual(priority.channels, { mail: 'held' });

		const pending = await history(origin, owner);
		assert.equal(pending.records.length, 10);
		assert.equal(pending.records.filter(record => record.status === 'held').length, 4);
		assert.deepEqual(await readdir(outbox), []);
		assert.deepEqual(await history(origin, other), { level: 'everything', records: [] });
		const [[retained]] = await admin.query('SELECT COUNT(*) AS count FROM ' + schema + '.' + edition.table + ' WHERE content IS NOT NULL');
		assert.equal(Number(retained.count), 0);
		assert.equal((await stop()).code, 0);
		stop = undefined;

		// Run the same admitted worker one claim at a time. Six admissions include two duplicate follow-ups.
		for (let attempt = 0; attempt < 6; attempt++) {
			prepare(edition.name + ' notification worker', edition.command, edition.worker, edition.cwd, env);
		}
		const previewFiles = (await readdir(outbox)).filter(file => file.endsWith('.json'));
		assert.equal(previewFiles.length, 2, 'Only the two unread and eligible messages reached mail.');
		const previews = await Promise.all(previewFiles.map(async file => JSON.parse(await readFile(resolve(outbox, file), 'utf8'))));
		for (const preview of previews) {
			assert.deepEqual(preview.to, ['owner@example.test']);
			assert.equal(preview.subject, 'Review your note');
			assert.equal(preview.text, 'Open Notes to review the saved note.');
		}

		stop = await start(host);
		const settled = await history(origin, owner);
		assert.equal(settled.level, 'important', 'Preferences survive replacement.');
		assert.equal(settled.records.length, 10);
		const mail = Object.fromEntries(settled.records.filter(record => record.channel === 'mail').map(record => [record.inAppId, record]));
		assert.deepEqual(Object.fromEntries(Object.entries(mail).map(([id, record]) => [id, record.status])), {
			[read.inApp.id]: 'skipped', [archived.inApp.id]: 'skipped', [unread.inApp.id]: 'sent', [priority.inApp.id]: 'sent',
		});
		assert.equal(mail[read.inApp.id].reference, null);
		assert.deepEqual([mail[unread.inApp.id].reference, mail[priority.inApp.id].reference].sort(),
			previews.map(preview => preview.id).sort());
		assert.equal((await stop()).code, 0);
		stop = undefined;
		console.log(edition.name + ' Notes notification preferences, unread follow-ups and durable history passed');
		for (const provider of ['resend', 'mailgun']) await exerciseProvider(host, schema, origin, owner, other, provider);
		const [[afterProviders]] = await admin.query('SELECT COUNT(*) AS count FROM ' + schema + '.' + edition.table + ' WHERE content IS NOT NULL');
		assert.equal(Number(afterProviders.count), 0);
	} finally {
		try { await stop?.(); } finally { await admin.query('DROP DATABASE ' + schema); }
	}
}

/** Verifies that combined web and worker roles finish admitted mail and leave the next delivery for a replacement. */
async function verifyCombinedShutdown(host, schema, origin) {
	const simulator = await startLoopbackMail('resend');
	const edition = { ...host, env: { ...host.env, ...simulator.env } };
	const admitted = Promise.withResolvers();
	const reply = Promise.withResolvers();
	const persisted = queueTables(edition.name, schema);
	let stop;
	let draining;
	try {
		stop = await start(edition);
		const owner = await register(origin, 'Owner');
		const other = await register(origin, 'Reader');
		const firstNotice = await submit(origin, owner, await note(origin, owner, 'Finish the admitted email'));
		const nextNotice = await submit(origin, owner, await note(origin, owner, 'Leave this email for a replacement'));
		const { records } = await history(origin, owner);
		const [first, waiting] = [firstNotice, nextNotice].map(notice => records.find(row => row.inAppId === notice.inApp.id && row.channel === 'mail'));
		assert.equal(first?.status, 'held');
		assert.equal(waiting?.status, 'held');

		// Hold the second job at its stored deadline until shutdown has closed admission.
		const [postponed] = await admin.query(`UPDATE ${persisted.active} SET ${persisted.postpone} WHERE ${persisted.delivery}=? AND attempts=0`, [waiting.id]);
		assert.equal(postponed.affectedRows, 1);
		assert.equal((await stop()).code, 0);
		stop = undefined;

		simulator.next('accept', () => {
			admitted.resolve();
			return reply.promise;
		});
		stop = await start({ ...edition, args: edition.combined ?? edition.args, env: { ...edition.env, QUEUE_WORKER: 'true', DB3_QUEUES: '*' } });
		await bounded(admitted.promise, 8_000, `${edition.name} combined host entered the mail provider`);
		assert.deepEqual((await history(origin, owner)).records.find(row => row.id === first.id), { ...first, status: 'sending' });
		assert.deepEqual(await history(origin, other), { level: 'everything', records: [] });
		assert.equal(simulator.accepted.size, 0);
		draining = stop();
		void draining.catch(() => {});
		await waitForClosedListener(origin);
		const [madeDue] = await admin.query(`UPDATE ${persisted.active} SET ${persisted.makeDue} WHERE ${persisted.delivery}=? AND attempts=0`, [waiting.id]);
		assert.equal(madeDue.affectedRows, 1);
		reply.resolve();
		assert.equal((await draining).code, 0);
		stop = undefined;
		draining = undefined;

		stop = await start(edition);
		const settled = (await history(origin, owner)).records;
		assert.deepEqual(settled.find(row => row.id === first.id), { ...first, status: 'sent', reference: 'resend-accepted-1' },
			`${edition.name} must save the accepted provider receipt before leaving the combined role`);
		assert.deepEqual(settled.find(row => row.id === waiting.id), waiting);
		assert.equal(simulator.requests.length, 1);
		const [deliveries] = await admin.query(`SELECT ${persisted.delivery} AS notification, ${persisted.state} AS state, attempts
			FROM ${persisted.active} WHERE ${persisted.delivery} IN (?,?)`, [first.id, waiting.id]);
		const completed = deliveries.find(row => row.notification === first.id);
		assert.deepEqual(completed, edition.name === 'TypeScript' ? undefined : { notification: first.id, state: 'succeeded', attempts: 1 });
		assert.deepEqual(deliveries.find(row => row.notification === waiting.id), { notification: waiting.id, state: 'queued', attempts: 0 });

		await runQueueProcess(edition, edition.worker);
		const resumed = (await history(origin, owner)).records.find(row => row.id === waiting.id);
		assert.deepEqual(resumed, { ...waiting, status: 'sent', reference: 'resend-accepted-2' });
		assert.deepEqual(await history(origin, other), { level: 'everything', records: [] });
		assert.deepEqual([...simulator.accepted], ['resend-accepted-1', 'resend-accepted-2']);
		assert.equal(simulator.requests.length, 2);
		assert.equal(new Set(simulator.requests.map(row => row.retryKey)).size, 2);
		simulator.verify();
		assert.equal((await stop()).code, 0);
		stop = undefined;
		console.log(`${edition.name} drained combined Notes mail and preserved the waiting delivery for a replacement`);
	} finally {
		reply.resolve();
		try { await (draining ?? stop?.()); } finally { await simulator.close(); }
	}
}

/** Observes the closing test listener on fresh connections while an external response is still held. */
async function waitForClosedListener(origin) {
	const deadline = performance.now() + 4_000;
	do {
		try {
			const response = await fetch(origin + '/health', { headers: { Connection: 'close' }, signal: AbortSignal.timeout(1_000) });
			await response.arrayBuffer();
		} catch (error) {
			const code = error.cause?.code;
			if (code === 'ECONNREFUSED') return;
			if (code !== 'UND_ERR_SOCKET' && code !== 'ECONNRESET') throw error;
		}
		await delay(25);
	} while (performance.now() < deadline);
	assert.fail('The combined Notes listener kept accepting connections while its worker drained');
}

/** Replaces the file transport with a simulated provider and checks immediate and queued delivery. */
async function exerciseProvider(host, schema, origin, owner, other, provider) {
	const simulator = await startLoopbackMail(provider);
	const edition = { ...host, env: {
		...host.env, ...simulator.env,
		QUEUE_RETRY_BACKOFF: retry.policy.strategy,
		QUEUE_RETRY_DELAY_SECONDS: String(retry.policy.initialSeconds),
		QUEUE_RETRY_MAX_DELAY_SECONDS: String(retry.policy.maxSeconds),
		QUEUE_RETRY_JITTER: String(retry.policy.jitter),
	} };
	let stop;
	try {
		stop = await start(edition);
		await level(origin, owner, 'inApp');
		const directNote = await note(origin, owner, 'Direct delivery');
		const rejectedNote = await note(origin, owner, 'Provider refusal');
		const redirectedNote = await note(origin, owner, 'Provider redirect');
		const queuedNote = await note(origin, owner, 'Provider notification from a worker');
		await direct(origin, other, directNote, 403);
		assert.equal(simulator.requests.length, 0);
		const before = await history(origin, owner);
		const accepted = await direct(origin, owner, directNote);
		assert.equal(accepted.status, 'sent');
		assert.equal(accepted.reference, provider + '-accepted-1');
		const repeated = await direct(origin, owner, directNote);
		assert.notEqual(repeated.id, accepted.id);
		assert.equal(repeated.reference, provider === 'resend' ? accepted.reference : provider + '-accepted-2');
		if (provider === 'resend') {
			assert.deepEqual(simulator.requests.slice(0, 2).map(call => call.retryKey), Array(2).fill('notes/direct/' + directNote));
			assert.equal(simulator.accepted.size, 1);
		}

		simulator.next('quota');
		assert.deepEqual(await direct(origin, owner, rejectedNote, 502), { message: 'Notification delivery failed.' });
		simulator.next('redirect');
		await direct(origin, owner, redirectedNote, 502);
		assert.equal(simulator.requests.length, 4);
		let expectedDirect = 4;
		if (provider === 'resend') {
			simulator.next('lose-acknowledgement');
			const uncertainNote = await note(origin, owner, 'Unconfirmed provider receipt');
			await direct(origin, owner, uncertainNote, 502);
			assert.equal(simulator.accepted.size, 2);
			const recovered = await direct(origin, owner, uncertainNote);
			assert.equal(recovered.reference, 'resend-accepted-2');
			assert.equal(simulator.accepted.size, 2);
			expectedDirect += 2;
		}
		const mailed = (await history(origin, owner)).records.filter(record => !record.inAppId);
		const priorIds = new Set(before.records.map(record => record.id));
		const newDirect = mailed.filter(record => !priorIds.has(record.id));
		assert.equal(newDirect.length, expectedDirect);
		assert.equal(newDirect.filter(record => record.status === 'sent').length, provider === 'resend' ? 3 : 2);
		assert.ok(newDirect.filter(record => record.status === 'failed').every(record => record.reference === null));
		assert.deepEqual(newDirect.find(record => record.id === accepted.id),
			{ ...accepted, channel: 'mail', inAppId: null });

		await level(origin, owner, 'everything');
		const queued = await submit(origin, owner, queuedNote);
		assert.deepEqual(queued.channels, { mail: 'held' });
		assert.equal(simulator.requests.length, expectedDirect);
		assert.deepEqual(await history(origin, other), { level: 'everything', records: [] });
		assert.equal((await stop()).code, 0);
		stop = undefined;

		// The fixture HTTP listener shares this process and must be able to answer the worker.
		await runFile(host.command, host.worker, { cwd: host.cwd, env: edition.env, timeout: 30000, killSignal: 'SIGKILL' });
		assert.equal(simulator.requests.length, expectedDirect + 1);
		stop = await start(edition);
		const delivery = (await history(origin, owner)).records.find(record => record.inAppId === queued.inApp.id && record.channel === 'mail');
		assert.equal(delivery?.status, 'sent');
		assert.ok(simulator.accepted.has(delivery.reference));
		assert.equal((await stop()).code, 0);
		stop = undefined;
		if (provider === queue.notes.provider) await verifyQueueReplay(edition, schema, origin, owner, simulator);
		simulator.verify();
		console.log(host.name + ' Notes ' + provider + ' direct records, provider outcomes and queued mail passed');
	} finally {
		try { await stop?.(); } finally { await simulator.close(); }
	}
}

/** Verifies ordinary retry, a missed deadline and replay through the actual notification worker. */
async function verifyQueueReplay(edition, schema, origin, owner, simulator) {
	let stop;
	let monitor;
	try {
		stop = await start(edition);
		const id = await note(origin, owner, 'Recover a refused notification');
		const notice = await submit(origin, owner, id);
		const { id: delivery } = (await history(origin, owner)).records.find(row => row.inAppId === notice.inApp.id && row.channel === 'mail');
		assert.equal((await stop()).code, 0);
		stop = undefined;
		const persisted = queueTables(edition.name, schema);
		const [[original]] = await admin.query(`SELECT id, payload, ${persisted.queue} AS lane,
			${persisted.maximum} AS budget, CAST(${persisted.backoff} AS CHAR) AS policy
			FROM ${persisted.active} WHERE ${persisted.delivery}= ?`, [delivery]);
		assert.ok(original?.id, 'The ordinary HTTP action queued a notification');
		assert.ok(Number(original.budget) > 2);
		assert.deepEqual(JSON.parse(original.policy), retry.policy);

		const requests = simulator.requests.length;
		const [[before]] = await admin.query('SELECT UNIX_TIMESTAMP() AS seconds');
		if (cloud) monitor = await openCloudQueue(cloud, admin, { host: database.hostname, port, database: schema });
		simulator.next(queue.notes.refusal, monitor && (() => monitor.running(String(original.id), original.lane)));
		await runQueueProcess(edition, edition.worker);
		assert.equal(simulator.requests.length, requests + 1);
		simulator.verify();
		const [[scheduled]] = await admin.query(`SELECT attempts, ${persisted.availability} AS available, UNIX_TIMESTAMP() AS seconds
			FROM ${persisted.active} WHERE id=?`, [original.id]);
		assert.equal(Number(scheduled.attempts), 1);
		assert.ok(Number(scheduled.available) >= Number(before.seconds) + retry.firstDelaySeconds);
		assert.ok(Number(scheduled.available) <= Number(scheduled.seconds) + retry.firstDelaySeconds + 1);

		// Advance the queued delivery to its deadline without sleeping through the retry delay.
		const [aged] = await admin.query(`UPDATE ${persisted.active} SET ${persisted.ageRetry} WHERE id=?`, [original.id]);
		assert.equal(aged.affectedRows, 1);
		simulator.next(queue.notes.refusal);
		await runQueueProcess(edition, edition.worker);
		assert.equal(simulator.requests.length, requests + 2);
		assert.equal(simulator.requests.at(-1).outcome, queue.notes.refusal);
		/** Reads retained failure evidence without acquiring a new delivery. */
		const readFailure = async () => (await admin.query(`SELECT id, payload, ${persisted.error} AS diagnostic,
			${persisted.queue} AS lane, ${persisted.job} AS job, ${persisted.maximum} AS budget,
			${edition.name === 'TypeScript' ? 'NULL' : 'attempts'} AS attempts
			FROM ${persisted.failures} WHERE ${persisted.delivery}= ? ${persisted.terminal}`, [delivery]))[0];
		const [failure] = await readFailure();
		assert.ok(failure?.id, 'The actual worker must retain a terminal queue failure');
		const savedPayload = JSON.parse(failure.payload);
		assert.deepEqual(edition.name === 'TypeScript' ? savedPayload.data : savedPayload,
			edition.name === 'TypeScript' ? JSON.parse(original.payload).data : JSON.parse(original.payload));

		const consoleArgs = edition.console ?? [];
		await assert.rejects(runQueueProcess(edition, [...consoleArgs, 'queue:failed', '--limit=0']),
			error => error.code === 1 && /limit/i.test(error.stderr));
		const listed = await runQueueProcess(edition, [...consoleArgs, 'queue:failed', '--limit', '1']);
		const recent = queueFailureSummaries(listed.stdout);
		const [[after]] = await admin.query('SELECT UNIX_TIMESTAMP() AS seconds');
		assert.equal(recent.length, 1);
		const [{ id: failureId, failedAt }] = recent;
		assert.deepEqual(recent, [{
			id: String(failure.id), connection: 'database', queue: failure.lane, job: failure.job,
			maxTries: Number(failure.budget), failedAt,
			exception: Array.from(failure.diagnostic.split('\n', 1)[0].trim()).slice(0, 300).join(''),
		}]);
		const failureTime = Date.parse(failedAt);
		assert.ok(failureTime >= Number(before.seconds) * 1000 && failureTime < (Number(after.seconds) + 1) * 1000);
		assert.equal(simulator.requests.length, requests + 2, 'Listing failures does not call the provider');
		const jobData = edition.name === 'TypeScript' ? savedPayload.data : savedPayload;
		await monitor?.retained(recent[0], edition.name, failure.attempts, failure.diagnostic, jobData);
		const delayed = await runQueueProcess(edition, [...consoleArgs, 'queue:retry', failureId,
			`--queue=${queue.retryQueue}`, '--tries', String(queue.retryAttempts), `--delay=${queue.delaySeconds}`]);
		const laterId = replacementID(delayed.stdout, failureId);
		const immediate = await runQueueProcess(edition, [...consoleArgs, 'queue:retry', failureId]);
		const nowId = replacementID(immediate.stdout, failureId);
		assert.equal(new Set([String(original.id), nowId, laterId]).size, 3);
		assert.equal(simulator.requests.length, requests + 2, 'Enqueueing a replay runs no provider');
		const [[deferred]] = await admin.query(`SELECT ${persisted.queue} AS lane, attempts, payload,
			${persisted.maximum} AS budget, ${persisted.lineage} AS source, (${persisted.delayed}) AS future_claim,
			CAST(${persisted.backoff} AS CHAR) AS policy, ${persisted.retryUntil} AS deadline
			FROM ${persisted.active} WHERE id=?`, [laterId]);
		assert.equal(deferred.lane, queue.retryQueue);
		assert.equal(Number(deferred.attempts), 0);
		assert.equal(Number(deferred.budget), queue.retryAttempts);
		assert.equal(String(deferred.source), failureId);
		assert.equal(Number(deferred.future_claim), 1);
		assert.deepEqual(JSON.parse(deferred.policy), retry.policy);
		assert.equal(deferred.deadline, null);

		await runQueueProcess(edition, edition.worker);
		assert.equal(simulator.requests.length, requests + 3);
		assert.equal(simulator.requests.at(-1).outcome, 'accept');
		assert.equal(simulator.requests.at(-1).retryKey, simulator.requests.at(-2).retryKey);
		assert.deepEqual(await readFailure(), [failure]);
		const retained = await runQueueProcess(edition, [...consoleArgs, 'queue:failed', '--limit=1']);
		assert.deepEqual(queueFailureSummaries(retained.stdout), recent);
		await monitor?.retained(recent[0], edition.name, failure.attempts, failure.diagnostic, jobData);
		stop = await start(edition);
		const restored = (await history(origin, owner)).records.find(row => row.id === delivery);
		assert.equal(restored?.status, 'sent');
		assert.ok(simulator.accepted.has(restored.reference));
		console.log(`${edition.name} Notes exhausted a provider retry deadline, listed the retained failure and replayed its ID`);
		if (monitor) console.log(`${edition.name} Notes Cloud observed the running attempt and read the retained failure after replay`);
	} finally {
		try { assert.equal((await stop?.())?.code ?? 0, 0); }
		finally { await monitor?.close(); }
	}
}

/** Normalizes only readback fields needed to compare the independently owned MariaDB queue schemas. */
function queueTables(edition, schema) {
	if (edition === 'TypeScript') return {
		active: `${schema}.jobs`, failures: `${schema}.jobs_failed`, queue: 'queue', terminal: '', error: 'exception',
		state: "IF(reserved_at IS NULL,'queued','running')",
		job: "JSON_UNQUOTE(JSON_EXTRACT(payload, '$.job'))",
		delivery: "JSON_UNQUOTE(JSON_EXTRACT(payload, '$.data.notificationId'))",
		maximum: "JSON_EXTRACT(payload, '$.maxTries')",
		lineage: "JSON_UNQUOTE(JSON_EXTRACT(payload, '$.retryOf.failedJobId'))",
		delayed: 'available_at > UNIX_TIMESTAMP()',
		availability: 'available_at',
		postpone: 'available_at=UNIX_TIMESTAMP()+3600', makeDue: 'available_at=UNIX_TIMESTAMP()',
		backoff: "JSON_EXTRACT(payload, '$.backoff')", retryUntil: "JSON_EXTRACT(payload, '$.retryUntil')",
		ageRetry: "available_at=UNIX_TIMESTAMP(),payload=JSON_SET(payload,'$.retryUntil',UNIX_TIMESTAMP())",
	};
	const go = edition === 'Go';
	const table = `${schema}.${go ? 'db3_go_jobs' : 'db3_queue_jobs'}`;
	return {
		active: table, failures: table, queue: go ? 'queue_name' : 'queue', terminal: go ? "AND state='failed'" : "AND status='failed'", error: 'last_error',
		state: go ? 'state' : "IF(status='pending','queued',status)",
		job: go ? 'job_name' : 'job',
		delivery: "JSON_UNQUOTE(JSON_EXTRACT(payload, '$.notificationId'))",
		maximum: 'max_attempts', lineage: 'retry_of',
		delayed: go ? 'available_at > UTC_TIMESTAMP(6)' : 'available_at_ms > UNIX_TIMESTAMP() * 1000',
		availability: go ? "TIMESTAMPDIFF(MICROSECOND,'1970-01-01',available_at)/1000000" : 'available_at_ms/1000',
		postpone: go ? 'available_at=UTC_TIMESTAMP(6)+INTERVAL 1 HOUR' : 'available_at_ms=(UNIX_TIMESTAMP()+3600)*1000',
		makeDue: go ? 'available_at=UTC_TIMESTAMP(6)' : 'available_at_ms=UNIX_TIMESTAMP()*1000',
		backoff: 'retry_backoff', retryUntil: 'retry_until_seconds',
		ageRetry: (go ? 'available_at=UTC_TIMESTAMP(6)' : 'available_at_ms=UNIX_TIMESTAMP()*1000') + ',retry_until_seconds=UNIX_TIMESTAMP()',
	};
}

/** Runs an owned worker or operator process while the parent can serve the simulated provider. */
function runQueueProcess(edition, args) {
	return runFile(edition.command, args, { cwd: edition.cwd, env: edition.env, timeout: 30_000, killSignal: 'SIGKILL' });
}

/** Checks the common console receipt and returns the backend's opaque replacement ID. */
function replacementID(output, source) {
	const line = output.split('\n').find(value => value.startsWith(`[queue] Retried failed job ${source} as job `));
	assert.ok(line, 'Expected the replay acknowledgement');
	const match = / as job ([A-Z0-9]+)\.$/.exec(line);
	assert.ok(match);
	return match[1];
}

/** Registers a local fixture user and returns its HttpOnly session cookie. */
async function register(origin, name) {
	const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
		name, email: name.toLowerCase() + '@example.test', password: 'Fixture password 4 notes!',
	} });
	assert.ok(cookie);
	return cookie;
}

/** Saves a real note whose scope the notification coordinator must authorize. */
async function note(origin, cookie, title) {
	const { data } = await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: { title, body: 'A saved note.' } });
	return data.note.id;
}

/** Issues the normal application-owned notification to the actor's note scope. */
async function submit(origin, cookie, noteId, important = false, status = 202) {
	return (await request(origin, notifications + '/demo', status, { method: 'POST', cookie, body: { noteId, important } })).data;
}

/** Sends one explicitly recorded transactional message for a note the caller owns. */
async function direct(origin, cookie, noteId, status = 201) {
	return (await request(origin, notifications + '/direct', status, { method: 'POST', cookie, body: { noteId } })).data;
}

/** Sets the recipient's preference through the normal authenticated setter. */
async function level(origin, cookie, preference) {
	const { data } = await request(origin, notifications + '/preference', 200, {
		method: 'PUT', cookie, body: { level: preference },
	});
	assert.deepEqual(data, { level: preference });
}

/** Reads the committed, owner-scoped delivery history and its redacted HTTP projection. */
async function history(origin, cookie) {
	const { data, headers } = await request(origin, notifications, 200, { cookie });
	assert.match(headers.get('cache-control') ?? '', /no-store/);
	for (const record of data.records) assert.deepEqual(Object.keys(record).sort(), ['channel', 'id', 'inAppId', 'reference', 'status']);
	return data;
}

try {
	const prepared = preparedNativeNotes();
	const binaries = prepared ?? notesFixtureBinaries(go, rust, root, { rustDefaults: true });
	const rustBinary = prepared?.rust ?? resolve(root, 'db3-demo');
	if (!prepared) await copyFile(binaries.rust, rustBinary);
	const editions = [
		{ name: 'TypeScript', ...typescript, args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.',
			migration: { command: 'npm', args: ['run', 'db:migrate'] }, console: typescript.prefix,
			worker: [...typescript.prefix, 'queue:work', '--once', '--queue', 'default'], table: 'notifications' },
		{ name: 'Go', command: binaries.go, args: ['-role=web'], combined: ['-role=all'], cwd: go, ready: 'db3 Go Notes ready at',
			migration: { args: ['-migrate'] }, worker: ['queue:work', '--once', '--queue', 'notifications'], table: 'db3_go_notifications' },
		{ name: 'Rust', command: rustBinary, args: ['--web'], combined: ['--all'], cwd: rust, ready: 'db3 Rust demo ready at',
			migration: { args: ['--migrate'] }, worker: ['queue:work', '--once', '--queue', 'notifications'], table: 'db3_notification_deliveries' },
	];
	const id = mode === '--cloud' ? 'cloud.queue-inspection.v1'
		: mode === '--workflow-delivery' ? 'workflows.mail-delivery.v1'
		: combinedShutdown ? 'realtime.notifications-combined-shutdown.v1' : 'realtime.notifications.v1';
	for (const edition of editions) await verifyCompatibilityCase(id, edition.name, () => exercise(edition));
} finally {
	try { await admin.end(); } finally { await rm(root, { recursive: true, force: true }); }
}
