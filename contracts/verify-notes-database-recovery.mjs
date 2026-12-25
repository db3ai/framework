import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { bounded, databaseLink, request, start } from './notes-process-fixture.mjs';

const fixture = JSON.parse(await readFile(new URL('fixtures/queue-connection-recovery-v1.json', import.meta.url), 'utf8'));
const readyMessage = /Notes workspace summary: \d+ saved notes/g;

/** Verifies the same process runs durable work before and after a real database connection loss. */
export async function verifyNotesDatabaseRecovery(edition, schema, env, origin, admin, invoke) {
	const name = edition.name;
	const table = { TypeScript: 'jobs', Go: 'db3_go_jobs', Rust: 'db3_queue_jobs' }[name];
	const audit = `${schema}.fixture_connection_claims`;
	await admin.query('CREATE TABLE ??.fixture_connection_claims (job_id VARCHAR(40), attempt SMALLINT)', [schema]);
	await admin.query(
		`CREATE TRIGGER ??.fixture_connection_claim AFTER UPDATE ON ??.??
		FOR EACH ROW BEGIN
			IF NEW.attempts > OLD.attempts THEN
				INSERT INTO ??.fixture_connection_claims VALUES (NEW.id, NEW.attempts);
			END IF;
		END`,
		[schema, schema, table, schema],
	);
	/** Enqueues a real job over the direct CLI connection, outside the interrupted link. */
	function dispatch(delay = 0) {
		const output = invoke(edition, edition.command, [
			...edition.console, 'queue:dispatch', fixture.job, '{}', `--queue=${fixture.queue}`,
			...(delay > 0 ? [`--delay=${delay}`] : []),
		], env);
		const delivery = /as job ([A-Z0-9]+)\./.exec(output);
		assert.ok(delivery, output);
		return delivery[1];
	}
	const immediate = dispatch();
	const delayed = dispatch(fixture.delaySeconds);
	assert.notEqual(immediate, delayed);
	const database = new URL(env.DATABASE_URL);
	const link = await databaseLink(database.hostname, Number(database.port || 3306));
	const username = decodeURIComponent(database.username);
	const password = decodeURIComponent(database.password);
	database.port = String(link.port);
	const linked = {
		...env, QUEUE_WORKER: 'true', DATABASE_URL: database.href, DB3_DEMO_DATABASE_URL: database.href,
		DB3_DATABASE_DSN: `${username}:${password}@tcp(${database.host})/${schema}?parseTime=true`,
	};
	let output = '';
	let changed = Promise.withResolvers();
	let verified = false;
	/** Waits for real process evidence without probing a running worker on a timer. */
	async function observe(test, description, timeout = 16_000) {
		/** Revisits the evidence only as the process writes more output. */
		async function wait() {
			while (!test(output)) await changed.promise;
		}
		await bounded(wait(), timeout, name + ' ' + description);
	}
	/** Reads the committed attempt count from the database independently of the affected process. */
	async function attempts(id) {
		const [[row]] = await admin.query('SELECT COUNT(*) AS claims, MAX(attempt) AS attempt FROM ?? WHERE job_id=?', [audit, id]);
		return { claims: Number(row.claims), attempt: row.attempt === null ? null : Number(row.attempt) };
	}
	/** Validates settled state in the queue after the owning worker emits its receipt. */
	async function verifyDelivery(id, ordinal) {
		await observe(text => name === 'Go'
			? (text.match(readyMessage)?.length ?? 0) >= ordinal
			: text.includes(`Processed ${fixture.job}#${id} on `), 'never committed job ' + id);
		assert.deepEqual(await attempts(id), { claims: 1, attempt: fixture.attemptsPerJob });
		if (name === 'TypeScript') {
			const [[pending]] = await admin.query('SELECT id FROM ??.?? WHERE id=?', [schema, table, id]);
			assert.equal(pending, undefined, 'A successful delivery leaves the live TypeScript queue.');
		} else {
			const column = name === 'Go' ? 'state' : 'status';
			const [[delivery]] = await admin.query('SELECT ?? AS outcome FROM ??.?? WHERE id=?', [column, schema, table, id]);
			assert.equal(delivery?.outcome, 'succeeded');
		}
	}
	let stop;
	try {
		stop = await start({
			...edition, args: edition.combined ?? edition.web, env: linked,
			onOutput(chunk) {
				output = (output + chunk).slice(-60_000);
				changed.resolve();
				changed = Promise.withResolvers();
			},
		});
		await request(origin, '/health', 200);
		await verifyDelivery(immediate, 1);
		assert.deepEqual(await attempts(delayed), { claims: 0, attempt: null });
		link.interrupt();
		const { statusCode, status, message } = fixture.unavailable;
		const { data } = await request(origin, '/health', statusCode);
		assert.equal(data.status, status);
		assert.deepEqual(data.checks.database, { status, message, durationMs: data.checks.database.durationMs });
		await observe(text => name === 'TypeScript'
			? /\[queue\] Worker (?:tick|wait) failed/.test(text)
			: text.includes('[queue] MariaDB connection unavailable.'), 'never observed a queue connection failure', 45_000);
		if (name === 'Rust') {
			await observe(text => text.includes('[scheduler] MariaDB connection unavailable.'), 'never observed a scheduler connection failure', 45_000);
		}
		assert.deepEqual(await attempts(delayed), { claims: 0, attempt: null });
		link.restore();
		await verifyDelivery(delayed, 2);
		if (name === 'Rust') {
			await observe(text => text.includes('[scheduler] MariaDB connection restored.'), 'never resumed the scheduler');
		}
		await request(origin, '/health', 200);
		verified = true;
		console.log(name + ' Notes recovered HTTP readiness and processed both MariaDB jobs in the same combined process.');
	} catch (error) {
		throw new Error(error.message + '\n' + output.slice(-5000), { cause: error });
	} finally {
		link.restore();
		try {
			const result = await stop?.();
			if (verified) assert.equal(result.code, 0, output.slice(-5000));
		} finally {
			await link.close();
		}
	}
}
