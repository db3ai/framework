import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && !rest.length, 'Use test-notes-projections.mjs GO_CHECKOUT RUST_CHECKOUT');

const webRoles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Runs the same normal Notes routes with each edition's database and local file store. */
async function exercise({ schema, edition, env, root }) {
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const files = resolve(root, schema, 'files');
	/** Starts one web process that will reuse this scenario's saved data on replacement. */
	const launch = () => start({ ...edition, ...webRoles[edition.name], env: {
		...env, APP_ORIGIN: origin, PORT: String(port), HOST: '127.0.0.1', DB3_DEMO_PORT: String(port),
		STORAGE_PATH: files, DB3_NOTES_FILES: files, DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_DEMO_DATA_ROOT: resolve(root, schema), DB3_DEMO_AI_MODE: 'simulated',
		DB3_NOTES_HTTP_ERROR_BOUNDARY: '1', PLATFORM_QUERY_MONITOR: 'off',
	} });
	let stop;
	let completed = false;
	try {
		stop = await launch();
		/** Signs in a synthetic account through the application's normal registration route. */
		const register = async name => (await request(origin, '/api/register', 201, {
			method: 'POST',
			body: { name, email: name + '@example.test', password: 'Joined projection fixture password 1!' },
		})).cookie;
		const owner = await register('projection-owner');
		const other = await register('projection-viewer');
		const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie: owner,
			body: { title: 'Note with a joined read model', body: 'Full note text belongs to the detail route.' } });
		const { data: { note: otherNote } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie: other,
			body: { title: 'Other account note', body: 'A separate owned record.' } });
		const path = '/api/notes/' + note.id;
		const { data: { note: saved } } = await request(origin, path, 200, { cookie: owner });
		const empty = { id: saved.id, title: saved.title, createdAt: saved.createdAt, attachmentId: null, attachmentName: null };
		/** Checks the complete projection so private or unselected columns cannot silently appear. */
		async function check(expected) {
			const { data } = await request(origin, path + '/overview', 200, { cookie: owner });
			assert.deepEqual(data, { overview: expected });
		}
		/** Uploads one file using the real adoption and private storage path. */
		async function upload(id, name, cookie) {
			const reply = await fetch(origin + '/api/notes/' + id + '/attachments', {
				method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/octet-stream', 'X-Filename': name },
				body: Buffer.from(name), signal: AbortSignal.timeout(12_000),
			});
			const data = await reply.json();
			assert.equal(reply.status, 201, JSON.stringify(data));
			return data.attachment;
		}
		assert.match(saved.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		await request(origin, path + '/overview', 401);
		await request(origin, path + '/overview', 404, { cookie: other });
		await upload(otherNote.id, 'other-private-file.txt', other);
		await check(empty);
		const first = await upload(note.id, 'first-attachment.txt', owner);
		await check({ ...empty, attachmentId: first.id, attachmentName: first.name });
		const second = await upload(note.id, 'second-attachment.txt', owner);
		const [latest, previous] = [first, second].sort((a, b) => b.id.localeCompare(a.id));
		const joined = { ...empty, attachmentId: latest.id, attachmentName: latest.name };
		await check(joined);

		const ended = await stop();
		assert.equal(ended.code, 0, edition.name + ' did not stop cleanly');
		stop = undefined;
		stop = await launch();
		await check(joined);
		await request(origin, path + '/overview', 404, { cookie: other });
		await request(origin, path + '/attachments/' + latest.id, 204, { method: 'DELETE', cookie: owner });
		await check({ ...empty, attachmentId: previous.id, attachmentName: previous.name });
		await request(origin, path + '/attachments/' + previous.id, 204, { method: 'DELETE', cookie: owner });
		await check(empty);
		console.log(edition.name + ' Notes verified joined projections, null attachment fields, private ownership and process replacement.');
		completed = true;
	} finally {
		await stop?.();
		if (!completed && edition.name === 'Rust') {
			const log = await readFile(resolve(root, schema, 'application.jsonl'), 'utf8').catch(() => '');
			for (const line of log.split('\n').filter(line => line.includes('/overview')).slice(-2)) console.error(line);
		}
	}
}

await withNotesDatabase(go, rust, context => verifyCompatibilityCase('data.notes-joined-projections.v1',
	context.edition.name, () => exercise(context)));
