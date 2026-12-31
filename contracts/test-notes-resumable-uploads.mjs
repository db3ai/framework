import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { availablePort, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { verifyClient, verifyDiskRoutes, verifyRoutes } from './verify-notes-resumable-uploads.mjs';

const [go, rust, ...options] = process.argv.slice(2);
assert.ok(go && rust && (!options.length || options.length === 1 && options[0] === '--packaged'),
	'Pass the Go and Rust edition paths and optionally --packaged.');

const disk = JSON.parse(await readFile(new URL('fixtures/consumer-storage-upload-v2.json', import.meta.url), 'utf8'));
assert.equal(disk.format, 2);

const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Confirms the full TypeScript starter still persists its note review notifications. */
async function verifyNoticeHistory(origin, replace, cookie) {
	const { data: { note } } = await request(origin, '/api/notes', 201, {
		method: 'POST', cookie, body: { title: 'Review the workspace import', body: 'Simulated note notification.' },
	});
	const { data: notice } = await request(origin, '/api/notifications/demo', 202, {
		method: 'POST', cookie, body: { noteId: note.id },
	});
	assert.ok(notice.inApp?.id);
	await replace();
	const { data: history } = await request(origin, '/api/notifications', 200, { cookie });
	assert.ok(history.records.some(record => record.channel === 'inApp' && record.status === 'sent' && record.inAppId === notice.inApp.id));
}

/** Boots the installed workspace feature through the edition's normal Notes entry point. */
async function exercise({ edition, env, root }) {
	const typescript = edition.name === 'TypeScript';
	const port = await availablePort();
	const origin = `http://127.0.0.1:${port}`;
	const home = resolve(root, edition.name);
	const staging = resolve(home, 'uploads');
	const settings = {
		...env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), DB3_DEMO_PORT: String(port),
		APP_ORIGIN: origin, APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		DB3_DEMO_DATA_ROOT: home, DB3_NOTES_FILES: resolve(home, 'files'),
		DB3_NOTES_UPLOAD_DIRECTORY: staging, DB3_NOTES_CACHE_STORE: 'memory',
		DB3_STORAGE_DISKS: JSON.stringify({ archive: { driver: 'local', root: resolve(home, 'archive') } }),
		DB3_DEMO_AI_MODE: 'simulated', OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
		DB3_QUEUES: '', QUEUE_WORKER: 'false',
		DB3_NOTES_MCP_WORKSPACE: '', DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '',
		DB3_NOTES_NOTIFICATION_OUTBOX: typescript ? resolve(home, 'notification-outbox') : '',
	};
	for (const args of [[edition.migrate], ['apps:install', 'workspace_notes']]) {
		prepare(edition.name + ' Notes upload setup', edition.command, [...edition.prefix, ...args], edition.cwd, settings);
	}
	const host = { ...edition, ...roles[edition.name], env: settings };
	let stop = await start(host);
	try {
		/** Replaces the listener while preserving only the intended database, app key and disk state. */
		async function replace(whileStopped) {
			assert.deepEqual(await stop(), { code: 0, signal: null });
			await whileStopped?.();
			stop = await start(host);
		}
		const session = await verifyRoutes(origin, replace, staging, typescript);
		const clientProject = typescript ? edition.cwd : fileURLToPath(new URL('..', import.meta.url));
		await verifyClient(clientProject, origin, session);
		await verifyDiskRoutes(origin, replace, disk);
		if (typescript) await verifyNoticeHistory(origin, replace, session.cookie);
	} finally {
		assert.deepEqual(await stop(), { code: 0, signal: null });
	}
}

await withNotesDatabase(go, rust, context => verifyCompatibilityCase(
	'data.notes-resumable-uploads.v1', context.edition.name, () => exercise(context),
), { migrate: false });
