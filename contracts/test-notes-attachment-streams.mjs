import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { localAttachmentBudget, remoteAttachmentBudget, startNotesAttachmentBucket, typedAttachmentBudget,
	verifyNotesAttachments, verifyNotesAttachmentsAfterRestart, verifyRemoteAttachment, verifyTypedAttachmentBudget,
	verifyUnavailableAttachmentDisk } from './verify-notes-attachments.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && rest.length === 0, 'Supply the Go and Rust projects.');
const caseId = 'data.notes-attachment-streams.v1';
const accounts = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const webRoles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', mediaTable: 'media_files' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at', mediaTable: 'db3_go_media_files' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at', mediaTable: 'db3_media_files' },
};

/** Uses one isolated Notes database while exercising its local and bucket storage bindings. */
async function exercise({ admin, schema, edition, env, root }) {
	const { mediaTable, ...role } = webRoles[edition.name];
	const directory = resolve(root, edition.name);
	const files = resolve(directory, 'files');
	const spool = resolve(directory, 'spool');
	await mkdir(files, { recursive: true });
	await mkdir(spool);
	const port = String(await availablePort());
	const origin = `http://127.0.0.1:${port}`;
	const settings = {
		...env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: port, APP_ORIGIN: origin,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_PORT: port, DB3_DEMO_DATA_ROOT: directory,
		DB3_DEMO_AI_MODE: 'simulated', QUEUE_WORKER: 'false', DB3_NOTES_FILES: files, DB3_NOTES_S3_SPOOL: spool,
		DB3_NOTES_DISK: 'local', DB3_STORAGE_DISKS: '', DB3_NOTES_ATTACHMENT_MAX_BYTES: String(localAttachmentBudget),
		DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '',
		DB3_NOTES_IMAGE_CACHE_DISK: '', DB3_NOTES_HTTP_ERROR_BOUNDARY: '',
	};

	/** Runs a normal web role for one phase and stops it before replacing its disk configuration. */
	async function serve(overrides, verify) {
		const stop = await start({ ...edition, ...role, env: { ...settings, ...overrides } });
		try { return await verify(); } finally { assert.equal((await stop()).code, 0); }
	}

	/** Checks that rejected uploads and completed deletions leave no private media rows. */
	async function verifyMediaRows(files) {
		const [rows] = await admin.query('SELECT id FROM ??.??', [schema, mediaTable]);
		assert.deepEqual(rows.map(row => row.id).sort(), files.map(([file]) => file.id).sort());
	}

	const { state, other } = await serve({}, async () => {
		const { cookie: owner } = await request(origin, '/api/register', 201, { method: 'POST', body: accounts.owner });
		const { cookie: other } = await request(origin, '/api/register', 201, { method: 'POST', body: accounts.other });
		return { state: await verifyNotesAttachments(origin, owner, other, request, files), other };
	});
	await verifyMediaRows(state.files);
	await serve({ DB3_NOTES_ATTACHMENT_MAX_BYTES: String(typedAttachmentBudget) }, () => verifyTypedAttachmentBudget(origin, state));
	await verifyMediaRows(state.files);

	const bucket = await startNotesAttachmentBucket();
	try {
		const archive = { DB3_STORAGE_DISKS: JSON.stringify({ archive: bucket.config }) };
		const remote = await serve({ ...archive, DB3_NOTES_DISK: 'archive', DB3_NOTES_ATTACHMENT_MAX_BYTES: String(remoteAttachmentBudget) },
			() => verifyRemoteAttachment(origin, state, other, bucket));
		await verifyMediaRows(state.files);
		assert.deepEqual(await readdir(spool), [], 'The bucket driver must release any staged parts.');
		await serve({}, () => verifyUnavailableAttachmentDisk(origin, state, remote, bucket.objects));
		await verifyMediaRows(state.files);
		await serve(archive, () => verifyNotesAttachmentsAfterRestart(origin, state, request));
		await verifyMediaRows([]);
		assert.equal(bucket.objects.size, 0, 'Deletion must release the object from its recorded bucket.');
		assert.equal(bucket.multipart.uploads.size, 0);
	} finally {
		await bucket.close();
	}
	console.log(edition.name + ' Notes verified local and multipart attachment streams, refusal cleanup and retained disk bindings.');
}

await withNotesDatabase(go, rust, context => verifyCompatibilityCase(caseId, context.edition.name, () => exercise(context)),
	{ goExample: 'notes-s3', rustFeatures: ['s3-storage'] });
