import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust] = process.argv.slice(2);
assert.ok(go && rust);
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const launch = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Starts a replica with its own memory cache and the edition's ordinary Notes routes. */
async function replica({ schema, edition, env, root }) {
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const stop = await start({ ...edition, ...launch[edition.name], env: {
		...env, HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin, DB3_DEMO_PORT: String(port),
		DB3_DEMO_AI_MODE: 'simulated', QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false',
		DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
		DB3_NOTES_FILES: resolve(root, schema), DB3_DEMO_DATA_ROOT: resolve(root, schema),
		DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_CLONE: 'false',
		DB3_NOTES_CACHE_URL: 'inactive', DB3_NOTES_CACHE_NAMESPACE: '',
	} });
	return { origin, stop };
}

/** Reads a projection through an authenticated request and checks the HTTP cache boundary. */
async function checkCount(origin, cookie, expected) {
	const { data, headers } = await request(origin, '/api/notes/stats', 200, { cookie });
	assert.equal(data.count, expected);
	assert.match(headers.get('cache-control') ?? '', /\bno-store\b/);
}

/** Checks that committed writes invalidate only the affected process and account. */
async function exercise(context) {
	const primary = await replica(context);
	let peer;
	try {
		peer = await replica(context);
		await request(primary.origin, '/api/notes/stats', 401);
		const { cookie } = await request(primary.origin, '/api/register', 201, { method: 'POST', body: fixture.owner });
		const other = await request(peer.origin, '/api/register', 201, { method: 'POST', body: fixture.other });
		assert.ok(cookie && other.cookie);
		await request(primary.origin, '/api/notes', 201, { method: 'POST', cookie, body: fixture.note });
		await checkCount(primary.origin, cookie, 1);
		await checkCount(peer.origin, cookie, 1);
		await checkCount(peer.origin, other.cookie, 0);
		await request(peer.origin, '/api/notes', 201, { method: 'POST', cookie, body: fixture.note });
		await checkCount(peer.origin, cookie, 2);
		await checkCount(primary.origin, cookie, 1);
		const { data: { note } } = await request(primary.origin, '/api/notes', 201, {
			method: 'POST', cookie, body: fixture.note,
		});
		await checkCount(primary.origin, cookie, 3);
		await request(primary.origin, '/api/notes/' + note.id, 200, { method: 'DELETE', cookie });
		await checkCount(primary.origin, cookie, 2);
		await checkCount(primary.origin, other.cookie, 0);
		console.log(context.edition.name + ' Notes shared memory values stayed in their own process and owner scope.');
	} finally {
		try { if (peer) assert.equal((await peer.stop()).code, 0); }
		finally { assert.equal((await primary.stop()).code, 0); }
	}
}

await withNotesDatabase(go, rust, context =>
	verifyCompatibilityCase('data.notes-memory-ownership.v1', context.edition.name, () => exercise(context)));
