import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { request } from './notes-process-fixture.mjs';

const mergePath = '/api/account/merge';
const conversation = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const requestId = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const savedMessage = 'A prior question about the private note.';
const fileContents = Buffer.from('The private attachment stays with its note.');
const destinationEmail = 'merge-destination@example.test';
const destinationPassword = 'Synthetic merge destination passphrase';

/** Transfers real Notes data after the source completed Google and authenticator sign-in. */
export async function verifyNotesAccountMerge(origin, edition, admin, schema, { source, sourceId, stale, other, challenge }) {
	const { cookie: destination } = await request(origin, '/api/register', 201, { method: 'POST', body: {
		name: 'Keep this account', email: destinationEmail, password: destinationPassword,
	} });
	const original = (await request(origin, '/api/me', 200, { cookie: destination })).data.user;
	const { data: { note } } = await request(origin, '/api/notes', 201, {
		method: 'POST', cookie: source, body: { title: 'Notes account merge', body: 'This note belongs to the merging account.' },
	});
	await request(origin, '/api/notes', 201, {
		method: 'POST', cookie: destination, body: { title: 'Keep this note', body: 'The surviving account has its own records.' },
	});
	assert.deepEqual((await request(origin, '/api/notes/stats', 200, { cookie: destination })).data, { count: 1 });

	const notePath = '/api/notes/' + note.id;
	const savedNote = (await request(origin, notePath, 200, { cookie: source })).data.note;
	await verifyWriteDuringTransfer(origin, edition, admin, schema, { notePath, savedNote, source, sourceId, destination, destinationId: original.id });
	const files = notePath + '/attachments';
	const upload = await fetch(origin + files, {
		method: 'POST', body: fileContents,
		headers: { Origin: origin, Cookie: source, 'Content-Type': 'application/octet-stream', 'X-Filename': 'merge-document.bin' },
		signal: AbortSignal.timeout(12_000),
	});
	assert.equal(upload.status, 201, 'the source must own an actual uploaded attachment');
	const file = (await upload.json()).attachment;
	const inboxPath = '/api/inbox?noteId=' + note.id;
	const { data: notice } = await request(origin, '/api/notifications/demo', 202, {
		method: 'POST', cookie: source, body: { noteId: note.id, important: true },
	});
	assert.deepEqual(notice.channels, { mail: 'held' });
	const history = (await request(origin, '/api/notifications', 200, { cookie: source })).data.records;
	assert.equal(history.length, 2);
	await request(origin, '/api/notifications/preference', 200, { method: 'PUT', cookie: source, body: { level: 'inApp' } });
	await request(origin, '/api/notifications/preference', 200, { method: 'PUT', cookie: destination, body: { level: 'important' } });

	const fileIds = edition === 'Rust' ? await createWorkspaceFiles(origin, source, destination) : [];
	await request(origin, '/api/rooms/studio/join', 200, { method: 'POST', cookie: source, body: { code: 'fixture-studio-room' } });
	const historyPath = notePath + '/conversation/' + conversation;
	await seedConversation(edition, admin, schema, sourceId, note.id);
	await request(origin, historyPath, 200, { cookie: source });
	await request(origin, historyPath, 404, { cookie: other });
	await request(origin, files, 404, { cookie: destination });

	/** Submits both proofs while keeping the chosen survivor explicit in the cookie. */
	async function merge(status, sourceProof, options = {}) {
		return request(origin, mergePath, status, {
			method: 'POST', cookie: destination, body: { confirm: true },
			authorization: sourceProof ? 'Bearer ' + sourceProof : undefined,
			...options,
		});
	}
	await merge(400, token(source), { body: { confirm: false } });
	await merge(403, token(source), { requestOrigin: 'https://other.example.test' });
	await merge(401);
	await merge(401, challenge);
	await merge(400, token(destination));
	// A regular session can stay usable after its merge proof has aged out.
	await ageSession(edition, admin, schema, token(stale));
	await request(origin, '/api/me', 200, { cookie: stale });
	await merge(401, token(stale));
	await merge(409, token(source));
	await request(origin, notePath, 200, { cookie: source });
	await request(origin, notePath, 404, { cookie: destination });
	await settleConversation(edition, admin, schema);

	// A late app write failure must roll back any earlier note, history and inbox moves.
	const notificationTable = { TypeScript: 'notifications', Go: 'db3_go_notifications', Rust: 'db3_notification_deliveries' }[edition];
	await admin.query(`CREATE TRIGGER ${schema}.reject_move BEFORE UPDATE ON ${schema}.${notificationTable}
		FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture rejected notification transfer'`);
	try {
		await merge(500, token(source));
		await request(origin, notePath, 200, { cookie: source });
		await request(origin, historyPath, 200, { cookie: source });
		await request(origin, inboxPath, 200, { cookie: source });
		await request(origin, notePath, 404, { cookie: destination });
	} finally {
		await admin.query(`DROP TRIGGER ${schema}.reject_move`);
	}
	assert.deepEqual((await merge(200, token(source))).data, { ok: true });
	const snapshot = { destination, original, source, stale, other, savedNote, notePath, files, file, inboxPath, notice, history, historyPath, fileIds };
	await verifyMergedNotes(origin, snapshot);
	assert.deepEqual((await request(origin, '/api/notes/stats', 200, { cookie: destination })).data, { count: 2 });
	assert.ok((await request(origin, '/api/auth/providers', 200, { cookie: destination })).data.providers.some(provider => provider.provider === 'google'));
	assert.ok((await request(origin, '/api/login', 200, { method: 'POST', body: { email: destinationEmail, password: destinationPassword } })).cookie);
	const [grants] = await admin.query(`SELECT \`key\` FROM ${schema}.collaboration_access`);
	assert.deepEqual(grants, [{ key: 'studio:' + original.id }]);
	return snapshot;
}

/** Makes the transfer the first writer while real edit and delete requests are already authenticated. */
async function verifyWriteDuringTransfer(origin, edition, admin, schema, { notePath, savedNote, source, sourceId, destination, destinationId }) {
	const [table, owner] = { TypeScript: ['notes', 'owner_id'], Go: ['db3_go_notes', 'owner_id'], Rust: ['demo_notes', 'owner'] }[edition];
	const transfer = `UPDATE ${schema}.${table} SET ${owner}=? WHERE id=?`;
	await admin.beginTransaction();
	let writers;
	try {
		await admin.execute(transfer, [destinationId, savedNote.id]);
		writers = Promise.allSettled([
			request(origin, notePath, 404, { method: 'PATCH', cookie: source, body: { title: 'This write must wait for its owner' } }),
			request(origin, notePath, 404, { method: 'DELETE', cookie: source }),
		]);
		await waitForNoteWriters(admin, schema, table);
		await admin.commit();
	} finally {
		await admin.rollback();
		await writers;
	}
	for (const result of await writers) {
		if (result.status === 'rejected') throw result.reason;
	}
	const transferred = Object.hasOwn(savedNote, 'owner') ? { ...savedNote, owner: destinationId } : savedNote;
	assert.deepEqual((await request(origin, notePath, 200, { cookie: destination })).data.note, transferred);
	await admin.execute(transfer, [sourceId, savedNote.id]);
}

/** Waits for the test writers to reach the row before releasing the fixture transaction. */
async function waitForNoteWriters(admin, schema, table) {
	const deadline = performance.now() + 5000;
	let waiting = 0;
	while (performance.now() < deadline) {
		const [rows] = await admin.execute(`SELECT INFO AS statement FROM information_schema.PROCESSLIST WHERE DB=? AND INFO IS NOT NULL`, [schema]);
		waiting = rows.filter(({ statement }) => {
			const query = statement.toLowerCase().replaceAll('`', '');
			return query.includes(`from ${table} `) || query.startsWith(`update ${table} `);
		}).length;
		if (waiting === 2) return;
		await delay(30);
	}
	assert.equal(waiting, 2, 'Both note mutations must reach the locked record before ownership changes.');
}

/** Checks the same persisted ownership before and after replacing the HTTP host. */
export async function verifyMergedNotes(origin, state) {
	const { destination, original, source, stale, other, savedNote, notePath, files, file, inboxPath, notice, history, historyPath, fileIds } = state;
	assert.deepEqual((await request(origin, '/api/me', 200, { cookie: destination })).data.user, original);
	for (const cookie of [source, stale]) {
		assert.equal((await request(origin, '/api/me', 200, { cookie })).data.user, null);
		await request(origin, notePath, 401, { cookie });
	}
	await request(origin, notePath, 404, { cookie: other });
	const movedNote = Object.hasOwn(savedNote, 'owner') ? { ...savedNote, owner: original.id } : savedNote;
	assert.deepEqual((await request(origin, notePath, 200, { cookie: destination })).data.note, movedNote);
	assert.deepEqual((await request(origin, files, 200, { cookie: destination })).data.attachments, [file]);
	const download = await fetch(origin + files + '/' + file.id, { headers: { Cookie: destination }, signal: AbortSignal.timeout(12_000) });
	assert.equal(download.status, 200);
	assert.deepEqual(Buffer.from(await download.arrayBuffer()), fileContents);
	assert.deepEqual((await request(origin, historyPath, 200, { cookie: destination })).data.messages, [{ role: 'user', text: savedMessage }]);
	assert.ok((await request(origin, inboxPath, 200, { cookie: destination })).data.items.some(item => item.id === notice.inApp.id));
	const after = (await request(origin, '/api/notifications', 200, { cookie: destination })).data;
	assert.equal(after.level, 'important');
	assert.deepEqual(after.records, history);
	for (const { id, contents } of fileIds) {
		const path = '/demo/media/download?id=' + id;
		await request(origin, path, 404, { cookie: other });
		const reply = await fetch(origin + path, { headers: { Cookie: destination }, signal: AbortSignal.timeout(12_000) });
		assert.equal(reply.status, 200);
		assert.equal(await reply.text(), contents);
	}
}

/** Seeds compatible prior conversation rows so the HTTP history path exercises real stored ownership. */
async function seedConversation(edition, admin, schema, userId, noteId) {
	if (edition === 'Go') {
		await admin.execute(`INSERT INTO ${schema}.db3_go_ai_conversations
			(id,user_id,scope_id,agent,active_request,last_sequence,created_at,updated_at) VALUES (?,?,?,'NoteAssistant',?,1,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6))`,
			[conversation, userId, noteId, requestId]);
		await admin.execute(`INSERT INTO ${schema}.db3_go_ai_requests (id,conversation_id,status,created_at) VALUES (?,?,'completed',UTC_TIMESTAMP(6))`,
			[requestId, conversation]);
		await admin.execute(`INSERT INTO ${schema}.db3_go_ai_messages (conversation_id,sequence_number,request_id,item) VALUES (?,1,?,?)`,
			[conversation, requestId, JSON.stringify({ Role: 'user', Text: savedMessage })]);
	} else if (edition === 'Rust') {
		await admin.execute(`INSERT INTO ${schema}.db3_ai_conversations
			(id,user_id,scope_id,agent,status,active_request,next_sequence,updated_at_ms) VALUES (?,?,?,'NoteAssistant','running',?,1,0)`,
			[conversation, userId, noteId, requestId]);
		await admin.execute(`INSERT INTO ${schema}.db3_ai_messages (id,conversation_id,sequence_number,item) VALUES (?,?,1,?)`,
			[requestId, conversation, JSON.stringify({ kind: 'message', role: 'user', content: savedMessage })]);
	} else {
		await admin.execute(`INSERT INTO ${schema}.ai_conversations (id,user_id,scope_id,agent,stream_state) VALUES (?,?,?,'NoteAssistant',?)`,
			[conversation, userId, noteId, JSON.stringify({ run: { status: 'running' } })]);
		await admin.execute(`INSERT INTO ${schema}.ai_messages (id,conversation_id,user_id,scope_id,sequence,role,content) VALUES (?,?,?,?,1,'user',?)`,
			[requestId, conversation, userId, noteId, savedMessage]);
	}
}

/** Records an idle source writer after the active-work refusal was verified. */
async function settleConversation(edition, admin, schema) {
	const statement = {
		TypeScript: 'ai_conversations SET stream_state=NULL',
		Go: 'db3_go_ai_conversations SET active_request=NULL',
		Rust: "db3_ai_conversations SET active_request=NULL,status='completed'",
	}[edition];
	await admin.execute(`UPDATE ${schema}.${statement} WHERE id=?`, [conversation]);
}

/** Exercises Rust workspace files that existed separately from note attachment libraries. */
async function createWorkspaceFiles(origin, source, destination) {
	const files = [];
	for (const [cookie, contents] of [[source, 'Source workspace file'], [destination, 'Destination workspace file']]) {
		const { data: { id } } = await request(origin, '/demo/media/create', 201, { method: 'POST', cookie, body: {
			name: 'same-name.txt', mime_type: 'text/plain', bytes: [...Buffer.from(contents)],
		} });
		files.push({ id, contents });
	}
	return files;
}

/** Marks a test bearer stale without expiring its ordinary session. */
async function ageSession(edition, admin, schema, rawToken) {
	const digest = createHash('sha256').update(rawToken).digest();
	if (edition === 'Go') {
		await admin.execute(`UPDATE ${schema}.db3_go_sessions SET issued_at=UTC_TIMESTAMP(6)-INTERVAL 1 HOUR WHERE token_digest=?`, [digest]);
	} else {
		await admin.execute(`UPDATE ${schema}.auth_tokens SET created_at=UTC_TIMESTAMP(3)-INTERVAL 1 HOUR WHERE token_hash=?`, [digest.toString('hex')]);
	}
}

/** Extracts the fixture's already-issued bearer from an ordinary sign-in cookie. */
function token(cookie) {
	return cookie.slice(cookie.indexOf('=') + 1);
}
