import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, prepare, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...extra] = process.argv.slice(2);
assert.ok(go && rust && !extra.length, 'Pass the Go and Rust Notes project directories.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-webhooks.json', import.meta.url), 'utf8'));
const webRoles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', runs: 'flow_runs',
		worker: ['--import', 'tsx', 'server/queue.ts'], queue: 'flows' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at', runs: 'db3_go_flow_runs', worker: [], queue: 'notes-workflows' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at', runs: 'db3_flow_graph_runs', worker: [], queue: 'notes-workflows' },
};

/** Sends the fixture's exact JSON bytes so canonical key ordering and numeric encodings are exercised. */
async function submit(origin, delivery) {
	const flow = encodeURIComponent(delivery.flow ?? fixture.definition.name);
	const trigger = encodeURIComponent(delivery.trigger ?? 'incoming');
	const headers = { 'Content-Type': 'application/json' };
	if (delivery.authorization) headers.Authorization = delivery.authorization;
	if (delivery.key !== undefined) headers['Idempotency-Key'] = delivery.key;
	const reply = await fetch(`${origin}/_db3/flows/${flow}/${trigger}`, {
		method: 'POST', headers, body: delivery.body, signal: AbortSignal.timeout(10_000),
	});
	const payload = await reply.text();
	assert.equal(reply.status, delivery.status, delivery.name + ': ' + payload);
	if (delivery.status !== 202) return;
	const receipt = JSON.parse(payload);
	assert.match(receipt.runId, /^[0-9A-HJKMNP-TV-Z]{26}$/);
	assert.equal(receipt.status, 'accepted');
	assert.equal(typeof receipt.duplicate, 'boolean');
	return receipt;
}

/** Checks webhook admission and idempotency, then processes the committed runs in separate workers. */
async function exercise({ admin, schema, edition, env, root }) {
	const role = webRoles[edition.name];
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const workflow = resolve(root, schema + '-webhook.json');
	await writeFile(workflow, JSON.stringify(fixture.definition), { mode: 0o600 });
	const settings = { ...env, APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: port, DB3_DEMO_PORT: port,
		DB3_NOTES_FLOW_FILE: workflow, DB3_NOTES_WORKFLOW_WEBHOOKS: '1', DB3_NOTES_WORKSPACE_SUMMARY: '',
		DB3_DEMO_AI_MODE: 'simulated', QUEUE_WORKER: 'false', ...fixture.settings };
	prepare(edition.name + ' webhook migration', edition.command, [...edition.prefix, edition.migrate], edition.cwd, settings);
	const expected = new Map();
	const ids = new Map();
	const stop = await start({ ...edition, args: role.args, ready: role.ready, env: settings });
	try {
		for (const delivery of fixture.deliveries) {
			const receipt = await submit(origin, delivery);
			if (!receipt) continue;
			assert.equal(receipt.duplicate, Boolean(delivery.repeats), delivery.name);
			if (delivery.repeats) {
				assert.equal(receipt.runId, ids.get(delivery.repeats), delivery.name);
			} else {
				assert.ok(!expected.has(receipt.runId), delivery.name);
				ids.set(delivery.name, receipt.runId);
				expected.set(receipt.runId, delivery.output);
			}
		}
		const concurrent = await Promise.all([submit(origin, fixture.race), submit(origin, fixture.race)]);
		assert.equal(concurrent[0].runId, concurrent[1].runId);
		assert.deepEqual(concurrent.map(receipt => receipt.duplicate).sort(), [false, true]);
		assert.ok(!expected.has(concurrent[0].runId));
		expected.set(concurrent[0].runId, fixture.race.output);
	} finally {
		assert.equal((await stop()).code, 0);
	}
	const [accepted] = await admin.query('SELECT id, status FROM ??.?? WHERE flow_id=?', [schema, role.runs, fixture.definition.id]);
	assert.deepEqual(accepted.map(row => row.id).sort(), [...expected.keys()].sort());
	assert.ok(accepted.every(row => row.status !== 'completed'));
	for (const id of expected.keys()) {
		prepare(edition.name + ' webhook worker for ' + id, edition.command,
			[...role.worker, 'queue:work', `--queue=${role.queue}`, '--once'], edition.cwd, settings);
	}
	const [completed] = await admin.query('SELECT id, status, output FROM ??.?? WHERE flow_id=?', [schema, role.runs, fixture.definition.id]);
	assert.equal(completed.length, expected.size);
	for (const row of completed) {
		assert.ok(expected.has(row.id));
		assert.equal(row.status, 'completed');
		assert.deepEqual(JSON.parse(String(row.output)), { saved: expected.get(row.id) });
	}
}

await withNotesDatabase(go, rust, context => verifyCompatibilityCase('workflows.notes-webhook.v1',
	context.edition.name, () => exercise(context)), { migrate: false });
