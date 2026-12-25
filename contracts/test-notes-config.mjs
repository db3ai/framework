import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, request, start } from './notes-process-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && rest.length === 0, 'Use test-notes-config.mjs GO_CHECKOUT RUST_CHECKOUT');
const fixture = JSON.parse(await readFile(new URL('fixtures/config-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const { firstLimit, secondLimit, invalid } = fixture.notesAttachment;
const profiles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Uploads real bytes to the owned note and checks the effective configuration limit. */
async function upload(origin, note, cookie, name, size, status) {
	const reply = await fetch(origin + '/api/notes/' + note + '/attachments', {
		method: 'POST', body: Buffer.alloc(size, 65), signal: AbortSignal.timeout(12_000),
		headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/octet-stream', 'X-Filename': name },
	});
	const result = await reply.json();
	assert.equal(reply.status, status, JSON.stringify(result));
	return result;
}

/** Checks startup validation and observes the same app setting on either side of a restart. */
async function verify({ edition, env, root, schema }) {
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const directory = resolve(root, schema);
	const role = {
		...env, APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port), DB3_DEMO_PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_DATA_ROOT: directory,
		DB3_NOTES_FILES: resolve(directory, 'files'), DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_DEMO_AI_MODE: 'simulated', QUEUE_WORKER: 'false',
	};
	/** Launches the normal Notes web role with a single boot-time override. */
	const launch = limit => start({
		...edition, ...profiles[edition.name], env: { ...role, DB3_NOTES_ATTACHMENT_MAX_BYTES: String(limit) },
	});
	let stop;
	try {
		stop = await launch(firstLimit);
		const { cookie } = await request(origin, '/api/register', 201, {
			method: 'POST', body: { name: 'Configuration fixture', email: 'config@example.test', password: 'Configuration fixture password 1!' },
		});
		const { data: { note } } = await request(origin, '/api/notes', 201, {
			method: 'POST', cookie, body: { title: 'Boot settings', body: 'Versioned configuration fixture.' },
		});
		const initial = await upload(origin, note.id, cookie, 'first.txt', firstLimit, 201);
		assert.equal(initial.attachment.size, firstLimit);
		await upload(origin, note.id, cookie, 'oversized.txt', firstLimit + 1, 413);
		await stop();
		stop = undefined;

		stop = await launch(secondLimit);
		const next = await upload(origin, note.id, cookie, 'second.txt', secondLimit, 201);
		assert.equal(next.attachment.size, secondLimit);
		await upload(origin, note.id, cookie, 'oversized.txt', secondLimit + 1, 413);
		const { data } = await request(origin, '/api/notes/' + note.id + '/attachments', 200, { cookie });
		assert.deepEqual(data.attachments.map(file => file.id).sort(), [initial.attachment.id, next.attachment.id].sort());
		await stop();
		stop = undefined;

		await assert.rejects(async () => {
			stop = await launch(invalid);
		}, failure => /DB3_NOTES_ATTACHMENT_MAX_BYTES/.test(failure.message) && !failure.message.includes(invalid));
		console.log(edition.name + ' Notes applied the boot setting after restart and rejected malformed input before serving.');
	} finally {
		await stop?.();
	}
}

await withNotesDatabase(go, rust, verify);
