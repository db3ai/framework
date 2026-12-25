import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createClient } from '@redis/client';
import { tsImport } from 'tsx/esm/api';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const { values: paths, positionals } = parseArgs({
	allowPositionals: true,
	options: { 'go-notes': { type: 'string' }, 'rust-notes': { type: 'string' } },
});
const [go, rust] = positionals;
const nativeBinaries = paths['go-notes'] || paths['rust-notes']
	? { go: paths['go-notes'], rust: paths['rust-notes'] }
	: undefined;
assert.ok(positionals.length === 2 && (!nativeBinaries || (nativeBinaries.go && nativeBinaries.rust)),
	'Pass the two project paths and optionally both --go-notes and --rust-notes executables.');
const endpoint = new URL(process.env.DB3_TEST_REDIS_URL);
assert.ok(endpoint.protocol === 'redis:' && endpoint.hostname === '127.0.0.1', 'Use disposable loopback Redis.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const broker = JSON.parse(await readFile(new URL('fixtures/redis-queue-v1.json', import.meta.url), 'utf8'));
const { RedisQueueDriver } = await tsImport('@db3.ai/app/queue', import.meta.url);
const launch = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Enqueues through Notes and checks the durable model reference rather than its live row data. */
async function enqueue(driver, origin, cookie, ownerId, noteId) {
	const path = '/api/notes/' + noteId + '/previews';
	const { data: { id } } = await request(origin, path, 202, { method: 'POST', cookie });
	const receipt = await driver.inspect(id);
	assert.equal(receipt?.status, 'queued');
	assert.deepEqual(receipt.payload.data, {
		ownerId, noteId, request: {
			format: 'platform.serialized-object', version: 1, name: 'notes.preview.request',
			state: { ownerId, note: { $platform: 'active-record', model: 'notes.note', id: noteId } },
		},
	});
	return { id, path: path + '/' + id, payload: receipt.payload };
}

/** Submits a retained payload to the same worker without going through a new web dispatch. */
async function enqueueSavedPreview(driver, payload, data) {
	return String(await driver.push({
		queue: 'notes-previews',
		payload: { ...payload, data },
		createdAt: Math.floor(Date.now() / 1000),
		delaySeconds: 0,
	}));
}

/** Processes the durable queue through the normal one-shot CLI in a separate process. */
function renderOne(edition, env) {
	prepare(edition.name + ' preview worker', edition.command,
		[...edition.prefix, 'queue:work', '--queue=notes-previews', '--once'], edition.cwd,
		{ ...env, QUEUE_DRIVER: 'redis', QUEUE_REDIS_URL: env.DB3_NOTES_QUEUE_URL, QUEUE_REDIS_PREFIX: env.DB3_NOTES_QUEUE_PREFIX });
}

/** Verifies that a rejected saved request settles without exposing its private field path. */
async function expectInvalidPreview(driver, origin, previewPath, id, cookie, outsider) {
	const receipt = await driver.failedJob(id);
	assert.ok(receipt);
	assert.match(receipt.exception, /invalid preview request/i);
	assert.doesNotMatch(receipt.exception, /\$\.state|unexpected|1e400/);
	assert.deepEqual((await request(origin, previewPath + id, 200, { cookie })).data, { id, status: 'failed' });
	await request(origin, previewPath + id, 404, { cookie: outsider });
}

/** Removes retained receipts from this console's disposable Redis namespace. */
async function clearNamespace(namespace) {
	const client = createClient({ url: endpoint.href, socket: { connectTimeout: 2_000, reconnectStrategy: false } });
	try {
		await client.connect();
		for await (const keys of client.scanIterator({ MATCH: namespace + ':*' })) {
			if (keys.length) await client.del(keys);
		}
	} finally {
		if (client.isOpen) await client.close();
	}
}

/** Proves restoration and rejection through actual preview deliveries. */
async function exercise({ edition, env, root, schema }) {
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const namespace = schema + '_serialized_preview';
	const settings = { ...env, APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		HOST: '127.0.0.1', PORT: String(port), DB3_DEMO_PORT: String(port), APP_ORIGIN: origin,
		DB3_DEMO_AI_MODE: 'simulated', DB3_DEMO_DATA_ROOT: resolve(root, schema), DB3_NOTES_FILES: resolve(root, schema, 'files'),
		DB3_NOTES_QUEUE_URL: endpoint.href, DB3_NOTES_QUEUE_PREFIX: namespace, DB3_NOTES_QUEUE_WORKERS: '0',
		DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_URL: '', DB3_NOTES_CACHE_NAMESPACE: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', QUEUE_WORKER: 'false',
	};
	const driver = new RedisQueueDriver({ url: endpoint.href, keyPrefix: namespace });
	let stop;
	try {
		stop = await start({ ...edition, ...launch[edition.name], env: settings });
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: fixture.owner });
		assert.ok(cookie);
		const outsider = (await request(origin, '/api/register', 201, { method: 'POST', body: fixture.other })).cookie;
		assert.ok(outsider);
		const owner = (await request(origin, '/api/me', 200, { cookie })).data.user.id;
		const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', body: fixture.note, cookie });
		const delivery = await enqueue(driver, origin, cookie, owner, note.id);
		const title = 'Updated while the preview was queued';
		const excerpt = 'Current private note 🧪';
		await request(origin, '/api/notes/' + note.id, 200, { method: 'PATCH', cookie, body: { title, body: excerpt } });
		renderOne(edition, settings);
		const result = await request(origin, delivery.path, 200, { cookie });
		assert.deepEqual(result.data, { id: delivery.id, status: 'succeeded', preview: { title, excerpt, bodyBytes: Buffer.byteLength(excerpt) } });
		await request(origin, delivery.path, 404, { cookie: outsider });

		const { request: wire, ...legacyScope } = delivery.payload.data;
		const legacy = await enqueueSavedPreview(driver, delivery.payload, legacyScope);
		renderOne(edition, settings);
		const previewPath = '/api/notes/' + note.id + '/previews/';
		const legacyResult = await request(origin, previewPath + legacy, 200, { cookie });
		assert.deepEqual(legacyResult.data, { ...result.data, id: legacy });

		const diagnostics = JSON.parse(await readFile(new URL('fixtures/serialization-diagnostics-v1.json', import.meta.url), 'utf8'));
		const sample = diagnostics.invalid.find(item => item.id === 'authored-field-order');
		const invalid = await enqueueSavedPreview(driver, delivery.payload, {
			...legacyScope,
			request: { ...wire, state: { ...wire.state, ...JSON.parse(sample.stateJson) } },
		});
		renderOne(edition, settings);
		await expectInvalidPreview(driver, origin, previewPath, invalid, cookie, outsider);

		const depth = JSON.parse(await readFile(new URL('fixtures/serialization-depth-v1.json', import.meta.url), 'utf8'));
		const tooDeep = JSON.parse('['.repeat(depth.notesLevels) + JSON.stringify(depth.leaf) + ']'.repeat(depth.notesLevels));
		const brokerDepth = JSON.parse('['.repeat(broker.notesPreviewStateLevels) + JSON.stringify(depth.leaf) + ']'.repeat(broker.notesPreviewStateLevels));
		for (const limit of [JSON.rawJSON('1e400'), tooDeep, brokerDepth]) {
			const rejected = await enqueueSavedPreview(driver, delivery.payload, {
				...legacyScope,
				request: { ...wire, state: { ...wire.state, limit } },
			});
			assert.deepEqual((await request(origin, previewPath + rejected, 200, { cookie })).data, { id: rejected, status: 'queued' });
			await request(origin, previewPath + rejected, 404, { cookie: outsider });
			renderOne(edition, settings);
			await expectInvalidPreview(driver, origin, previewPath, rejected, cookie, outsider);
		}

		const afterRejections = await enqueue(driver, origin, cookie, owner, note.id);
		renderOne(edition, settings);
		assert.deepEqual((await request(origin, afterRejections.path, 200, { cookie })).data, { ...result.data, id: afterRejections.id });

		const { data: { note: removed } } = await request(origin, '/api/notes', 201, { method: 'POST', body: fixture.note, cookie });
		const missing = await enqueue(driver, origin, cookie, owner, removed.id);
		await request(origin, '/api/notes/' + removed.id, 200, { method: 'DELETE', cookie });
		renderOne(edition, settings);
		const failed = await driver.failedJob(missing.id);
		assert.ok(failed, 'a missing record must settle the preview as a terminal failure');
		assert.match(failed.exception, /note not found/i);
		await request(origin, missing.path, 404, { cookie });
		console.log(edition.name + ' Notes restored current and legacy previews, rejected numeric overflow and nesting beyond the broker decoder, processed later work, and kept receipts owner-scoped.');
	} finally {
		try { if (stop) assert.equal((await stop()).code, 0); }
		finally {
			try { await driver.close(); }
			finally { await clearNamespace(namespace); }
		}
	}
}

await withNotesDatabase(go, rust, context => verifyCompatibilityCase(
	'data.serialized-notes-preview.v1', context.edition.name, () => exercise(context),
), { redisCache: true, rustFeatures: ['redis-queue'], nativeBinaries });
