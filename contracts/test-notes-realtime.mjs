import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { createClient } from '@redis/client';
import { createConnection } from 'mysql2/promise';
import { tsImport } from 'tsx/esm/api';
import WebSocket from 'ws';
import { remoteAttachmentBudget, startNotesAttachmentBucket, verifyNotesAttachments, verifyNotesAttachmentsAfterRestart, verifyRemoteAttachment, verifyUnavailableAttachmentDisk } from './verify-notes-attachments.mjs';
import { verifyNotesInbox, verifyNotesInboxAfterRestart } from './verify-notes-inbox.mjs';
import { availablePort, bounded, databaseLink, oneJobTickMarker, prepare, preparedNativeNotes, request, start, typescriptNotesProject, verifyCompatibilityCase, workerStartupMarker } from './notes-process-fixture.mjs';
import { rooms, verifyNotesRooms, verifyNotesRoomsAfterRestart, verifyNotesRoomCapacity } from './verify-notes-rooms.mjs';
import { verifyNotesRoomsBrowser } from './notes-rooms-browser.mjs';
import { verifyNotesWebSocketClient } from './verify-notes-websocket-client.mjs';
import { queueFailureSummaries } from './verify-queue-failures.mjs';
import { verifyNotesPreviewDrain } from './verify-notes-preview-drain.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
const modes = new Set(options);
assert.ok(goCheckout && rustCheckout && options.length === modes.size && options.every(option =>
	['--named-disks', '--redis', '--redis-drain', '--browser', '--socket-limits', '--workflow-previews'].includes(option)),
	'Usage: node contracts/test-notes-realtime.mjs GO_CHECKOUT RUST_CHECKOUT [--named-disks] [--redis | --redis-drain | --workflow-previews] [--browser] [--socket-limits]');
const namedDisks = modes.has('--named-disks');
const previewDrainOnly = modes.has('--redis-drain');
const socketLimitsOnly = modes.has('--socket-limits');
const workflowPreviews = modes.has('--workflow-previews');
assert.ok(!(previewDrainOnly || socketLimitsOnly || workflowPreviews) || modes.size === 1, 'Run the dedicated cases independently.');
const sharedRedis = modes.has('--redis') || previewDrainOnly || workflowPreviews;
const caseId = workflowPreviews ? 'workflows.redis-note-previews.v1' : socketLimitsOnly ? 'realtime.websocket-limits.v1'
	: previewDrainOnly ? 'realtime.redis-preview-drain.v1' : sharedRedis ? 'realtime.redis-handoff.v1' : 'realtime.channels.v1';
const socketLimits = {
	maxConnections: 3, maxPublicConnections: 2, maxPublicConnectionsPerSource: 1, maxPayloadBytes: 256, maxBufferedBytes: 96,
	maxPendingMessages: 2, authTimeoutMs: 8_000, shutdownTimeoutMs: 250,
};
if (sharedRedis) {
	assert.ok(process.env.DB3_TEST_REDIS_URL, 'Set DB3_TEST_REDIS_URL to a disposable Redis/Valkey server.');
	const redis = new URL(process.env.DB3_TEST_REDIS_URL);
	assert.ok(redis.protocol === 'redis:' && ['127.0.0.1', '[::1]', 'localhost'].includes(redis.hostname),
		'Use a disposable Redis/Valkey listener on loopback.');
}
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Set DB3_TEST_DATABASE_URL to a disposable MariaDB login.');
const base = new URL(process.env.DB3_TEST_DATABASE_URL);
const host = base.hostname.replace(/^\[|\]$/g, '');
assert.ok(['mysql:', 'mariadb:'].includes(base.protocol) && ['127.0.0.1', '::1', 'localhost'].includes(host),
	'Use a disposable MariaDB listener on loopback.');

const fixture = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const { cwd: starter, prefix: typescriptConsole } = typescriptNotesProject();
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
for (const checkout of [starter, go, rust]) {
	const profile = JSON.parse(await readFile(resolve(checkout, 'db3.app.json'), 'utf8'));
	assert.equal(profile.processes.find(process => process.kind === 'web')?.health, fixture.readiness.path);
}
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-realtime-'));
let browser;
let page;
const username = decodeURIComponent(base.username);
const password = decodeURIComponent(base.password);
const admin = await createConnection({ host, port: Number(base.port || 3306), user: username, password, connectTimeout: 5_000 }).catch(async error => {
	await rm(root, { recursive: true, force: true });
	throw error;
});

/** Constructs the Notes socket URL without exposing credentials in its query string. */
function socketUrl(origin, path = fixture.socketPath) {
	return origin.replace(/^http/, 'ws') + path;
}

/** Uses a real WebSocket upgrade to verify an expected HTTP origin rejection. */
async function rejectOrigin(origin, cookie, sentOrigin, path) {
	const status = await bounded(new Promise((accept, reject) => {
		const repeated = Array.isArray(sentOrigin);
		const headers = { ...(cookie ? { Cookie: cookie } : {}), ...(repeated ? { Origin: sentOrigin } : {}) };
		const socket = new WebSocket(socketUrl(origin, path), { origin: repeated ? undefined : sentOrigin, headers, handshakeTimeout: 5_000 });
		socket.once('error', reject);
		socket.once('open', () => {
			socket.terminate();
			reject(new Error('Forbidden WebSocket origin was accepted'));
		});
		socket.once('unexpected-response', (_request, reply) => {
			accept(reply.statusCode);
			reply.destroy();
			socket.terminate();
		});
	}), 6_000, 'origin refusal');
	assert.equal(status, 403);
}

/** Opens a client and records frames before initiating the protocol. */
async function connect(origin, cookie, sockets, { path, pending = false, originHeader = origin, publicRoom = false } = {}) {
	const socket = new WebSocket(socketUrl(origin, path), {
		origin: originHeader ?? undefined, headers: cookie ? { Cookie: cookie } : {}, handshakeTimeout: 5_000,
	});
	sockets.add(socket);
	const frames = on(socket, 'message', { close: ['close'], signal: AbortSignal.timeout(45_000) });
	const { promise: closed, resolve: ended } = Promise.withResolvers();
	socket.once('close', (code) => { sockets.delete(socket); ended(code); });
	socket.on('error', () => { /* Open or the expected next frame will report transport failures. */ });
	await once(socket, 'open');
	/** Reads the next frame so unexpected private events cannot be skipped. */
	async function next() {
		const { value, done } = await bounded(frames.next(), 8_000, 'WebSocket frame');
		if (done) assert.fail(`${path ?? fixture.socketPath} closed with ${await waitForClose()} before its expected frame`);
		const frame = JSON.parse(value[0].toString());
		if (frame.type === 'ready') return frame;
		assert.equal(frame.type, 'message', 'Channel frames use the server message envelope');
		return frame.data;
	}
	/** Sends an ordinary client message using the public framing contract. */
	function send(data) {
		socket.send(JSON.stringify({ type: 'message', data }));
	}
	/** Reads the peer's close code and bounds cleanup for this connection. */
	async function waitForClose() {
		return bounded(closed, 8_000, 'WebSocket close');
	}
	/** Confirms no unconsumed payload was delivered before the expected close. */
	async function expectCloseWithoutFrame(code) {
		assert.equal(await waitForClose(), code);
		assert.equal((await bounded(frames.next(), 8_000, 'Closed WebSocket frame stream')).done, true);
	}
	/** Closes a client intentionally and waits before reconnecting. */
	async function close() {
		socket.close();
		await waitForClose();
	}
	/** Starts application authentication on a successfully upgraded transport. */
	function authenticate(token = 'ignored-for-cookie-endpoints') {
		socket.send(JSON.stringify({ type: 'authenticate', token }));
	}
	if (!pending) {
		if (publicRoom) socket.send(JSON.stringify({ type: 'connect' }));
		else authenticate();
	}
	return { socket, next, send, waitForClose, expectCloseWithoutFrame, close, authenticate };
}

/** Exercises a separate machine identity, its fresh account scope and grant revocation over real sockets. */
async function verifyMachineSocket(origin, sockets, grantFile, owner, other) {
	const path = fixture.machineSocketPath;
	const firstToken = randomBytes(32).toString('base64url');
	const secondToken = randomBytes(32).toString('base64url');
	const originalMachine = 'notes-worker';
	const replacementMachine = 'notes-worker-replacement';
	const ownerId = (await request(origin, '/api/me', 200, { cookie: owner })).data.user.id;
	const otherId = (await request(origin, '/api/me', 200, { cookie: other })).data.user.id;
	const ownerCount = (await request(origin, '/api/notes/stats', 200, { cookie: owner })).data.count;
	const otherCount = (await request(origin, '/api/notes/stats', 200, { cookie: other })).data.count;

	/** Changes the trusted grant atomically while keeping the bearer separate from the file. */
	async function grant({ id = originalMachine, user = ownerId, token = firstToken, enabled = true } = {}) {
		const temporary = grantFile + '.new';
		const tokenHash = createHash('sha256').update(token).digest('hex');
		await writeFile(temporary, JSON.stringify({ id, ownerId: user, tokenHash, enabled }), { mode: 0o600, flag: 'wx' });
		await rename(temporary, grantFile);
	}

	/** Opens a service client with only the bearer frame, even when a browser cookie is supplied. */
	async function machine(token, cookie, originHeader = null) {
		const peer = await connect(origin, cookie, sockets, { path, pending: true, originHeader });
		peer.authenticate(token);
		return peer;
	}

	/** Reads server-selected principal identity before accepting any command replies. */
	async function ready(peer, principalId) {
		assert.deepEqual(await peer.next(), { type: 'ready' });
		assert.deepEqual(await peer.next(), { type: 'machine.ready', principalId });
	}

	/** Reads a count only when app policy grants access to the account in the command. */
	async function count(peer, requested, expected) {
		peer.send({ type: 'notes.count', ownerId: requested });
		assert.deepEqual(await peer.next(), expected === undefined
			? { type: 'notes.denied' }
			: { type: 'notes.count', ownerId: requested, count: expected });
	}

	const missing = await machine(firstToken);
	await missing.expectCloseWithoutFrame(4401);
	const overflowingOwner = 'Z' + ownerId.slice(1);
	await grant({ user: overflowingOwner });
	const invalidGrant = await machine(firstToken);
	await invalidGrant.expectCloseWithoutFrame(4401);
	await grant();
	await rejectOrigin(origin, owner, fixture.foreignOrigin, path);
	await rejectOrigin(origin, owner, [origin, fixture.foreignOrigin], path);
	const cookieOnly = await machine('', owner, origin);
	await cookieOnly.expectCloseWithoutFrame(4401);
	const browserBearer = await machine(owner.split('=')[1], owner);
	await browserBearer.expectCloseWithoutFrame(4401);
	const first = await machine(firstToken, other);
	await ready(first, originalMachine);
	await count(first, otherId);
	await count(first, ownerId, ownerCount);

	await grant({ user: otherId });
	await count(first, ownerId);
	await count(first, otherId, otherCount);
	await grant({ user: otherId, enabled: false });
	first.send({ type: 'notes.count', ownerId: otherId });
	await first.expectCloseWithoutFrame(4403);

	await grant();
	const changed = await machine(firstToken);
	await ready(changed, originalMachine);
	await grant({ id: replacementMachine });
	changed.send({ type: 'notes.count', ownerId });
	await changed.expectCloseWithoutFrame(4401);

	const revoked = await machine(firstToken);
	await ready(revoked, replacementMachine);
	await grant({ id: replacementMachine, token: secondToken });
	revoked.send({ type: 'notes.count', ownerId });
	await revoked.expectCloseWithoutFrame(4401);

	const replacement = await machine(secondToken, undefined, origin);
	await ready(replacement, replacementMachine);
	await count(replacement, ownerId, ownerCount);
	replacement.send({ type: 'channel.subscribe', channel: 'notes:' + ownerId });
	await replacement.expectCloseWithoutFrame(1008);
	const invalidCommand = await machine(secondToken);
	await ready(invalidCommand, replacementMachine);
	invalidCommand.send({ type: 'notes.count', ownerId: overflowingOwner });
	await invalidCommand.expectCloseWithoutFrame(1008);
}

/** Subscribes and checks the exact acknowledgement as the next frame. */
async function subscribe(client, channel, allowed = true) {
	client.send({ type: 'channel.subscribe', channel });
	assert.deepEqual(await client.next(), { type: allowed ? 'channel.subscribed' : 'channel.denied', channel });
}

/** Constructs the complete private invalidation envelope. */
function changed(channel, noteId, operation) {
	return { type: 'channel.event', channel, event: 'changed', data: { noteId, operation } };
}

/** Checks the public readiness response against the Notes database and application contract. */
async function verifyReadiness(origin, databaseUnavailable = false) {
	const { readiness } = fixture;
	const { data, headers } = await request(origin, readiness.path, databaseUnavailable ? 503 : 200);
	assert.equal(headers.get('cache-control'), readiness.cacheControl);
	assert.deepEqual(Object.keys(data).sort(), ['checks', 'service', 'status', 'timestamp']);
	assert.equal(data.service, readiness.service);
	assert.equal(data.status, databaseUnavailable ? 'unhealthy' : readiness.status);
	assert.ok(Number.isFinite(Date.parse(data.timestamp)));
	assert.deepEqual(Object.keys(data.checks).sort(), readiness.components);
	for (const [name, check] of Object.entries(data.checks)) {
		assert.ok(Number.isInteger(check.durationMs) && check.durationMs >= 0);
		if (databaseUnavailable && name === 'database') {
			assert.deepEqual(check, { status: 'unhealthy', durationMs: check.durationMs, message: 'Health check failed.' });
		} else {
			assert.deepEqual(check, { status: readiness.status, durationMs: check.durationMs });
		}
	}
}

/** Routes one web launch through the test-owned MariaDB link using its edition's normal configuration. */
function linkedWebRole(edition, database, link) {
	const address = new URL(database);
	address.hostname = '127.0.0.1';
	address.port = String(link.port);
	return {
		...edition, args: edition.readinessArgs ?? edition.args,
		env: {
			...edition.env, DATABASE_URL: address.href, DB3_DEMO_DATABASE_URL: address.href,
			DB_HOST: address.hostname, DB_PORT: address.port,
			DB3_DATABASE_DSN: username + ':' + password + '@tcp(' + address.host + ')' + address.pathname + '?parseTime=true',
		},
	};
}

/** Interrupts the database connection of one dedicated web process, then verifies recovery. */
async function verifyEditionReadiness(edition, origin, database) {
	const link = await databaseLink(host, Number(base.port || 3306));
	try {
		let output = '';
		const stop = await start({
			...linkedWebRole(edition, database, link),
			onOutput(chunk) { output = (output + chunk).slice(-2_000); },
		});
		let verified = false;
		try {
			await verifyReadiness(origin);
			if (edition.name === 'Go') {
				assert.deepEqual((await request(origin, '/healthz', 200)).data, { ok: true });
			}
			link.interrupt();
			try {
				await verifyReadiness(origin, true);
				if (edition.name === 'Go') {
					assert.deepEqual((await request(origin, '/healthz', 503)).data, { message: 'database_unavailable' });
				}
			} finally {
				link.restore();
			}
			await verifyReadiness(origin);
			process.stdout.write(edition.name + ' Notes health reported and recovered from a database outage\n');
			verified = true;
		} catch (error) {
			throw new Error(edition.name + ' readiness failed\n' + output, { cause: error });
		} finally {
			const result = await stop();
			if (verified) assert.equal(result.code, 0, output);
		}
	} finally {
		await link.close();
	}
}

/** Uses ordinary Notes connections and actions to verify the configured budgets and shutdown. */
async function verifySocketLimits(origin, sockets, link, stop) {
	const method = 'POST';
	const owner = (await request(origin, '/api/register', 201, { method, body: fixture.owner })).cookie;
	assert.ok(owner);
	const userId = (await request(origin, '/api/me', 200, { cookie: owner })).data.user.id;
	const noteId = (await request(origin, '/api/notes', 201, { method, cookie: owner, body: fixture.note })).data.note.id;
	const pending = { pending: true };
	const guest = await connect(origin, undefined, sockets, { ...pending, path: rooms.lobby });
	await rejectOrigin(origin, undefined, origin, rooms.lobby);
	const privatePeer = await connect(origin, owner, sockets, pending);

	/** Opens a pending tab and leaves an admitted tab in place until both upgrades finish. */
	async function pendingTab() {
		return bounded(new Promise((resolve, reject) => {
			const socket = new WebSocket(socketUrl(origin), { origin, headers: { Cookie: owner } });
			sockets.add(socket);
			socket.once('close', () => sockets.delete(socket));
			socket.once('error', reject);
			socket.once('open', () => resolve({ status: 101, socket }));
			socket.once('unexpected-response', (_request, reply) => {
				resolve({ status: reply.statusCode, socket });
				reply.destroy();
			});
		}), 5_000, 'pending Notes upgrade');
	}

	// One available slot admits one of the two ordinary private tabs.
	const competingTabs = await Promise.all([pendingTab(), pendingTab()]);
	assert.deepEqual(competingTabs.map(tab => tab.status).sort(), [101, 403]);
	for (const tab of competingTabs) tab.socket.terminate();
	await privatePeer.close();
	await guest.close();

	const ready = { type: 'ready' };
	const inbox = await connect(origin, owner, sockets, { path: '/ws/inbox' });
	assert.deepEqual(await inbox.next(), ready);
	assert.deepEqual(await inbox.next(), { type: 'inbox.changed' });
	const presence = await connect(origin, owner, sockets, { path: fixture.sessionSocketPath });
	assert.equal(await presence.waitForClose(), 1009, 'The valid presence frame exceeds the configured outbound budget.');
	const payload = await connect(origin, owner, sockets);
	assert.deepEqual(await payload.next(), ready);
	const subscription = { type: 'message', data: { type: 'channel.subscribe', channel: 'note:' + noteId } };
	const formatted = '\n'.repeat(socketLimits.maxPayloadBytes) + JSON.stringify(subscription, null, '\t');
	payload.socket.send(formatted);
	await payload.expectCloseWithoutFrame(1009);

	const notes = await connect(origin, owner, sockets);
	assert.deepEqual(await notes.next(), ready);
	const replies = link.holdReplies();
	try {
		notes.send({ type: 'channel.subscribe', channel: 'note:' + noteId });
		await bounded(replies.requested, 3_000, 'Notes subscription database request');
		notes.send({ type: 'channel.subscribe', channel: 'notes:' + userId });
		notes.send({ type: 'channel.unsubscribe', channel: 'note:' + noteId });
		await notes.expectCloseWithoutFrame(1008);
	} finally {
		replies.release();
	}

	inbox.socket.pause();
	try {
		const result = await bounded(stop(), 2_500, 'configured WebSocket shutdown');
		assert.equal(result.code, 0);
	} finally {
		inbox.socket.resume();
	}
	assert.equal(await inbox.waitForClose(), 1001);
}

/** Exercises the identical HTTP and WebSocket sequence against an ordinary Notes launcher. */
async function verify(origin, sockets) {
	const register = { method: 'POST' };
	const owner = (await request(origin, '/api/register', 201, { ...register, body: fixture.owner })).cookie;
	const other = (await request(origin, '/api/register', 201, { ...register, body: fixture.other })).cookie;
	assert.ok(owner && other);
	const identify = async cookie => (await request(origin, '/api/me', 200, { cookie })).data.user.id;
	const account = 'notes:' + await identify(owner);
	const otherAccount = 'notes:' + await identify(other);

	await rejectOrigin(origin, owner, fixture.foreignOrigin);
	await rejectOrigin(origin, owner, undefined);
	const anonymous = await connect(origin, undefined, sockets);
	assert.equal(await anonymous.waitForClose(), 4401);

	const browser = await connect(origin, owner, sockets);
	const stranger = await connect(origin, other, sockets);
	assert.deepEqual(await browser.next(), { type: 'ready' });
	assert.deepEqual(await stranger.next(), { type: 'ready' });
	await subscribe(browser, account);
	await subscribe(stranger, account, false);
	await subscribe(stranger, otherAccount);

	const publication = browser.next().then(async frame => {
		const { noteId } = frame.data;
		assert.deepEqual(frame, changed(account, noteId, 'created'));
		const { data } = await request(origin, '/api/notes/' + noteId, 200, { cookie: owner });
		assert.equal(data.note.body, fixture.note.body);
		return noteId;
	});
	const [original, publishedId] = await Promise.all([
		request(origin, '/api/notes', 201, { method: 'POST', cookie: owner, body: fixture.note }),
		publication,
	]);
	const id = original.data.note.id;
	const path = '/api/notes/' + id;
	const resource = 'note:' + id;
	assert.equal(publishedId, id);
	await subscribe(browser, resource);
	await subscribe(stranger, resource, false);
	await request(origin, path, 404, { cookie: other });
	const edit = title => request(origin, path, 200, { method: 'PATCH', cookie: owner, body: { title } });
	await edit(fixture.editedTitle);
	const updates = [await browser.next(), await browser.next()];
	assert.deepEqual(updates.sort((a, b) => a.channel.localeCompare(b.channel)), [
		changed(account, id, 'updated'), changed(resource, id, 'updated'),
	].sort((a, b) => a.channel.localeCompare(b.channel)));
	assert.equal((await request(origin, path, 200, { cookie: owner })).data.note.body, fixture.note.body);

	browser.send({ type: 'channel.unsubscribe', channel: resource });
	await subscribe(browser, account);
	await edit(fixture.editedTitle);
	assert.deepEqual(await browser.next(), changed(account, id, 'updated'));
	await subscribe(browser, account);
	await browser.close();
	await edit(fixture.offlineTitle);
	const reconnected = await connect(origin, owner, sockets);
	assert.deepEqual(await reconnected.next(), { type: 'ready' });
	await subscribe(reconnected, account);
	await subscribe(reconnected, resource);
	assert.equal((await request(origin, path, 200, { cookie: owner })).data.note.title, fixture.offlineTitle);

	await request(origin, path, 200, { method: 'DELETE', cookie: owner });
	const deleted = [await reconnected.next(), await reconnected.next()];
	assert.deepEqual(deleted.sort((a, b) => a.type.localeCompare(b.type)), [
		{ type: 'channel.denied', channel: resource }, changed(account, id, 'deleted'),
	]);
	await request(origin, path, 404, { cookie: owner });
	await subscribe(stranger, otherAccount);

	const { email, password } = fixture.owner;
	const anotherSession = (await request(origin, '/api/login', 200, { method: 'POST', body: { email, password } })).cookie;
	assert.ok(anotherSession && anotherSession !== owner);
	await request(origin, '/api/logout', 200, { method: 'POST', cookie: owner });
	await request(origin, '/api/notes', 201, { method: 'POST', cookie: anotherSession, body: fixture.note });
	assert.equal(await reconnected.waitForClose(), 4401);
	const invalid = await connect(origin, owner, sockets);
	assert.equal(await invalid.waitForClose(), 4401);
	await subscribe(stranger, otherAccount);
	return { final: stranger, owner: anotherSession, other };
}

/** Proves scoped local tab counts and server-selected delivery through independent browser sessions. */
async function verifyNotesSession(origin, sockets, owner, other) {
	const method = 'POST';
	const { email, password } = fixture.owner;
	const secondCookie = (await request(origin, '/api/login', 200, { method, body: { email, password } })).cookie;
	assert.ok(secondCookie && secondCookie !== owner);
	const ownerId = (await request(origin, '/api/me', 200, { cookie: owner })).data.user.id;
	const otherId = (await request(origin, '/api/me', 200, { cookie: other })).data.user.id;
	const ownGroup = 'notes-session:' + ownerId;
	const otherGroup = 'notes-session:' + otherId;
	const path = fixture.sessionSocketPath;
	/** Constructs the public projection of the viewer's presence. */
	const presence = (userId, connections) => ({ type: 'presence', users: [{ userId, connections }] });
	/** Persists a note and returns the corresponding trusted invalidation. */
	async function create(cookie) {
		const { data } = await request(origin, '/api/notes', 201, { method, cookie, body: fixture.note });
		return { type: 'notes.changed', data: { noteId: data.note.id, operation: 'created' } };
	}
	/** Waits for ready and the viewer's first snapshot without skipping unexpected frames. */
	async function ready(client, userId, connections) {
		assert.deepEqual(await client.next(), { type: 'ready' });
		assert.deepEqual(await client.next(), presence(userId, connections));
	}

	const anonymous = await connect(origin, undefined, sockets, { path });
	await anonymous.expectCloseWithoutFrame(4401);
	const second = await connect(origin, secondCookie, sockets, { path: path + '?tab=2', pending: true });
	const first = await connect(origin, owner, sockets, { path });
	await ready(first, ownerId, 1);
	const stranger = await connect(origin, other, sockets, { path });
	await ready(stranger, otherId, 1);
	second.authenticate();
	await ready(second, ownerId, 2);
	assert.deepEqual(await first.next(), presence(ownerId, 2));

	first.send({ type: 'channel.unsubscribe', channel: ownGroup });
	await subscribe(first, ownGroup, false);
	await subscribe(stranger, ownGroup, false);
	const ownerChange = await create(owner);
	assert.deepEqual(await first.next(), ownerChange);
	assert.deepEqual(await second.next(), ownerChange);
	const otherChange = await create(other);
	assert.deepEqual(await stranger.next(), otherChange);
	// A response following completed publishes exposes any unexpectedly queued frame.
	await subscribe(first, otherGroup, false);
	await subscribe(second, otherGroup, false);
	await subscribe(stranger, ownGroup, false);

	await second.close();
	assert.deepEqual(await first.next(), presence(ownerId, 1));
	const reconnected = await connect(origin, secondCookie, sockets, { path: path + '?tab=3' });
	await ready(reconnected, ownerId, 2);
	assert.deepEqual(await first.next(), presence(ownerId, 2));
	await request(origin, '/api/logout', 200, { method, cookie: secondCookie });
	const afterRevocation = await create(owner);
	await reconnected.expectCloseWithoutFrame(4401);
	const frames = [await first.next(), await first.next()];
	assert.deepEqual(frames.sort((left, right) => left.type.localeCompare(right.type)), [afterRevocation, presence(ownerId, 1)]);
	const invalid = await connect(origin, secondCookie, sockets, { path });
	await invalid.expectCloseWithoutFrame(4401);
	await subscribe(stranger, ownGroup, false);
	await Promise.all([first.close(), stranger.close()]);
}

/** Exercises the same count and ownership contract across two Notes processes. */
async function verifySharedCounts(origin, peerOrigin) {
	const owner = (await request(origin, '/api/register', 201, { method: 'POST', body: {
		...fixture.owner, email: 'shared-count-owner@example.test',
	} })).cookie;
	const other = (await request(peerOrigin, '/api/register', 201, { method: 'POST', body: {
		...fixture.other, email: 'shared-count-other@example.test',
	} })).cookie;
	assert.ok(owner && other);
	await request(peerOrigin, '/api/notes/stats', 401);
	/** Checks the owner-scoped count and prevents intermediary caching of private data. */
	async function count(endpoint, cookie, expected) {
		const { data, headers } = await request(endpoint, '/api/notes/stats', 200, { cookie });
		assert.equal(data.count, expected);
		assert.match(headers.get('cache-control') ?? '', /\bno-store\b/);
	}
	await count(origin, owner, 0);
	await count(peerOrigin, owner, 0);
	await count(peerOrigin, other, 0);
	const { data: { note } } = await request(origin, '/api/notes', 201, { cookie: owner, method: 'POST', body: fixture.note });
	await count(peerOrigin, owner, 1);
	await count(origin, owner, 1);
	await count(peerOrigin, other, 0);
	await request(peerOrigin, '/api/notes/' + note.id, 200, { cookie: owner, method: 'DELETE' });
	await count(origin, owner, 0);
	await count(origin, other, 0);
}

/** Dispatches a preview through the producer and changes the note before any worker has started. */
async function dispatchPreview(origin) {
	const owner = (await request(origin, '/api/register', 201, { method: 'POST', body: {
		...fixture.owner, email: 'preview-owner@example.test',
	} })).cookie;
	const other = (await request(origin, '/api/register', 201, { method: 'POST', body: {
		...fixture.other, email: 'preview-other@example.test',
	} })).cookie;
	assert.ok(owner && other);
	const { data: { note } } = await request(origin, '/api/notes', 201, { cookie: owner, method: 'POST', body: fixture.note });
	const otherNote = (await request(origin, '/api/notes', 201, { cookie: other, method: 'POST', body: fixture.note })).data.note;
	const notePath = '/api/notes/' + note.id;
	const previews = notePath + '/previews';
	await request(origin, previews, 401, { method: 'POST' });
	await request(origin, previews, 404, { method: 'POST', cookie: other });
	await request(origin, previews, 403, { method: 'POST', cookie: owner, requestOrigin: fixture.foreignOrigin });
	const { data } = await request(origin, previews, 202, { method: 'POST', cookie: owner });
	assert.match(data.id, /^[1-9][0-9]{0,18}$/);
	const path = previews + '/' + data.id;
	const otherPath = '/api/notes/' + otherNote.id + '/previews/' + data.id;
	assert.deepEqual(data, { id: data.id, status: 'queued' });
	assert.deepEqual((await request(origin, path, 200, { cookie: owner })).data, data);
	await request(origin, path, 404, { cookie: other });
	await request(origin, otherPath, 404, { cookie: other });
	await request(origin, previews + '/001', 400, { cookie: owner });
	const excerpt = '🧪'.repeat(159) + 'g';
	const body = excerpt + '𐐷-suffix';
	const title = 'Saved after dispatch';
	await request(origin, notePath, 200, { method: 'PATCH', cookie: owner, body: { title, body } });
	const { data: { user } } = await request(origin, '/api/me', 200, { cookie: owner });
	return { id: data.id, noteId: note.id, otherNoteId: otherNote.id, ownerId: user.id, owner, other, notePath, path, expected: {
		id: data.id, status: 'succeeded', preview: { title, excerpt, bodyBytes: Buffer.byteLength(body) },
	} };
}

/** Checks the same retained result through HTTP before and after the worker exits. */
async function verifyPreview(origin, preview, id = preview.id) {
	const path = preview.notePath + '/previews/' + id;
	const result = await request(origin, path, 200, { cookie: preview.owner });
	assert.deepEqual(result.data, { ...preview.expected, id });
	assert.match(result.headers.get('cache-control') ?? '', /\bno-store\b/);
	await request(origin, path, 404, { cookie: preview.other });
	await request(origin, '/api/notes/' + preview.otherNoteId + '/previews/' + id, 404, { cookie: preview.other });
}

/** Uses real Redis receipts to check replay, worker admission, one-shot limits and named pools. */
async function verifyPreviewReplay(edition, worker, origin, preview, sockets) {
	const { RedisQueueDriver } = await tsImport('@db3.ai/app/queue', import.meta.url);
	const driver = new RedisQueueDriver({ url: edition.env.DB3_NOTES_QUEUE_URL, keyPrefix: edition.env.DB3_NOTES_QUEUE_PREFIX });
	const { queue, repairQueue, delayedQueue, delaySeconds, previewPool, repairPool } = fixture.previewWorker;
	const entry = edition.name === 'TypeScript' ? typescriptConsole : [];
	const consoleEnv = {
		...worker.env, QUEUE_DRIVER: 'redis', QUEUE_REDIS_URL: edition.env.DB3_NOTES_QUEUE_URL,
		QUEUE_REDIS_PREFIX: edition.env.DB3_NOTES_QUEUE_PREFIX,
	};
	delete consoleEnv.DB3_QUEUES;
	const withoutDatabase = { ...consoleEnv, DATABASE_URL: '', DB3_DEMO_DATABASE_URL: '', DB3_DATABASE_DSN: '' };
	/** Drives the real installed command and checks its exit before examining output. */
	function invoke(args, env = consoleEnv, refusal) {
		const output = spawnSync(edition.command, [...entry, ...args], {
			cwd: edition.cwd, env, encoding: 'utf8', timeout: 25_000,
		});
		assert.equal(output.status, refusal ? 1 : 0, `${edition.name} ${args[0]}: ${output.stderr || output.error?.message}`);
		if (refusal) assert.match(output.stderr, refusal);
		return output.stdout;
	}
	/** Executes the normal backend-selected CLI and extracts its durable delivery ID. */
	function submit(command, ...args) {
		const output = invoke([command, ...args], edition.name === 'TypeScript' ? consoleEnv : withoutDatabase);
		const match = /\[queue\] (?:Dispatched|Retried failed job) .+ as job ([1-9][0-9]*)\./.exec(output);
		assert.ok(match, 'The operator console must acknowledge the delivery');
		return match[1];
	}
	let stop;
	let viewer;
	let consoleOutput = '';
	let failureCause;
	try {
		const saved = await driver.inspect(preview.id);
		const scope = { ownerId: preview.ownerId, noteId: preview.noteId };
		const serialized = {
			format: 'platform.serialized-object', version: 1, name: 'notes.preview.request',
			state: { ownerId: preview.ownerId, note: { $platform: 'active-record', model: 'notes.note', id: preview.noteId } },
		};
		assert.equal(saved?.status, 'succeeded');
		assert.deepEqual(saved.payload.data, { ...scope, request: serialized });
		const compatibilityQueue = 'notes-preview-compatibility';
		for (const [data, status] of [
			[scope, 'succeeded'],
			[{ ...scope, request: null }, 'failed'],
			[{ ...scope, request: { ...serialized, state: {
				...serialized.state, note: { ...serialized.state.note, id: preview.otherNoteId },
			} } }, 'failed'],
		]) {
			const id = String(await driver.push({
				queue: compatibilityQueue, payload: { ...saved.payload, uuid: randomUUID(), data },
				createdAt: Math.floor(Date.now() / 1000), delaySeconds: 0,
			}));
			invoke(['queue:work', '--queue=' + compatibilityQueue, '--once']);
			if (status === 'succeeded') {
				await verifyPreview(origin, preview, id);
			} else {
				const route = preview.notePath + '/previews/' + id;
				assert.deepEqual((await request(origin, route, 200, { cookie: preview.owner })).data, { id, status });
			}
		}
		console.log(edition.name + ' Notes verified serialized reference, legacy delivery and rejection of invalid preview scope.');

		const { data: { id: failedId } } = await request(origin, preview.notePath + '/previews', 202, { method: 'POST', cookie: preview.owner });
		const claimed = await driver.pop(queue, { retryAfterSeconds: 30 });
		assert.equal(String(claimed?.id), failedId);
		const diagnostic = 'The fixture renderer could not complete the preview. ' + '🧪'.repeat(300);
		assert.equal(await driver.fail(claimed, new Error(diagnostic + '\nFurther detail.')), true);
		const failedPath = preview.notePath + '/previews/' + failedId;
		assert.deepEqual((await request(origin, failedPath, 200, { cookie: preview.owner })).data, { id: failedId, status: 'failed' });
		await request(origin, failedPath, 404, { cookie: preview.other });
		const failure = await driver.failedJob(failedId);
		assert.ok(failure);
		const operatorEnv = edition.name === 'TypeScript' ? consoleEnv : withoutDatabase;
		const recent = queueFailureSummaries(invoke(['queue:failed', '--limit=1'], operatorEnv));
		assert.deepEqual(recent, [{
			id: failedId, connection: 'redis', queue, job: 'notes.preview', maxTries: failure.payload.maxTries,
			exception: Array.from(failure.exception.split('\n', 1)[0].trim()).slice(0, 300).join(''),
			failedAt: new Date(failure.failedAt).toISOString(),
		}]);
		const all = queueFailureSummaries(invoke(['queue:failed'], operatorEnv));
		assert.ok(all.length > 1);
		assert.deepEqual(all[0], recent[0]);
		const delayed = submit('queue:dispatch', 'notes.preview', JSON.stringify(failure.payload.data), `--queue=${delayedQueue}`, `--delay=${delaySeconds}`);
		assert.equal((await driver.inspect(delayed))?.status, 'queued');
		const replacement = submit('queue:retry', recent[0].id, '--tries=3');
		assert.notEqual(replacement, failedId);
		const staged = await driver.inspect(replacement);
		assert.equal(staged?.status, 'queued');
		assert.deepEqual(staged.payload.data, failure.payload.data);
		assert.notEqual(staged.payload.uuid, failure.payload.uuid);
		assert.deepEqual(staged.payload.retryOf, { failedJobId: failedId, jobUuid: failure.payload.uuid });
		const { data: { id: next } } = await request(origin, preview.notePath + '/previews', 202, { method: 'POST', cookie: preview.owner });
		const repair = String(await driver.push({
			queue: repairQueue, payload: { ...failure.payload, uuid: randomUUID() },
			createdAt: Math.floor(Date.now() / 1000), delaySeconds: 0,
		}));
		const nextRepair = String(await driver.push({
			queue: repairQueue, payload: { ...failure.payload, uuid: randomUUID() },
			createdAt: Math.floor(Date.now() / 1000), delaySeconds: 0,
		}));
		invoke(['queue:work', `--pool=${previewPool}`, `--queue=${queue}`, '--once'], withoutDatabase, /cannot be combined/i);
		invoke(['queue:work', '--once'], { ...withoutDatabase, DB3_QUEUES: '' }, /takes no queues/i);
		invoke(['queue:work', `--pool=${previewPool},${repairPool}`, '--once'], withoutDatabase, /one pool at a time/i);

		const channel = 'note:' + preview.noteId;
		viewer = await connect(origin, preview.owner, sockets);
		assert.deepEqual(await viewer.next(), { type: 'ready' });
		await subscribe(viewer, channel);
		const first = invoke(['queue:work', `--queues=${delayedQueue},${repairQueue},${queue}`, `--exclude-queues=${repairQueue}`, '--once']);
		assert.match(first, new RegExp(`Processed notes\\.preview#${replacement} on "${queue}"`));
		assert.deepEqual(await viewer.next(), { type: 'channel.event', channel, event: 'preview.ready', data: { previewId: replacement } });
		await verifyPreview(origin, preview, replacement);
		for (const waiting of [next, repair, nextRepair, delayed]) assert.equal((await driver.inspect(waiting))?.status, 'queued');

		const empty = invoke(['queue', `--exclude-queues=${queue},${repairQueue}`, '--once'], { ...consoleEnv, DB3_QUEUES: '*' });
		assert.match(empty, /No jobs available/);
		assert.equal((await driver.inspect(delayed))?.status, 'queued');
		const workerName = 'notes-redis-worker';
		const startup = [queue, repairQueue].map(name => workerStartupMarker(edition.name, name, workerName, 240, 1));
		stop = await start({
			...worker, name: edition.name + ' console worker', ready: startup,
			env: {
				...consoleEnv, PLATFORM_LOG_DEVTOOLS: '1', PLATFORM_DEVTOOLS_EVENTS_URL: origin + '/_fixture/worker-logs',
				QUEUE_WORKER_NAME: workerName, QUEUE_WORKER_VERBOSE: 'yes', QUEUE_WORKER_INTERVAL_MS: '1715', PLATFORM_LOG_FORMAT: 'json',
				QUEUE_WORKER_MAX_JOBS_PER_TICK: '1',
			},
			args: [...entry, 'queue:work', `--pool=${previewPool},${repairPool}`, '--interval=240'],
			/** Keeps bounded diagnostics from the isolated worker if its verification fails. */
			onOutput(chunk) { consoleOutput = (consoleOutput + chunk).slice(-5_000); },
		});
		const received = new Set();
		for (let index = 0; index < 3; index += 1) {
			const frame = await viewer.next();
			assert.deepEqual(frame, { type: 'channel.event', channel, event: 'preview.ready', data: { previewId: frame.data.previewId } });
			received.add(frame.data.previewId);
		}
		assert.deepEqual(received, new Set([next, repair, nextRepair]));
		for (const completed of received) await verifyPreview(origin, preview, completed);
		assert.ok(consoleOutput.includes(oneJobTickMarker(edition.name)), consoleOutput);
		assert.equal(await driver.cancel(delayed), true);
		assert.deepEqual(await driver.failedJob(failedId), failure);
		assert.deepEqual(queueFailureSummaries(invoke(['queue:failed', '--limit=1'], operatorEnv)), recent);
		assert.equal((await request(origin, failedPath, 200, { cookie: preview.owner })).data.status, 'failed');
	} catch (error) {
		failureCause = error;
		throw error;
	} finally {
		try { await viewer?.close(); }
		finally {
			try { if (stop) assert.equal((await stop()).code, 0, consoleOutput); }
			catch (error) {
				throw new AggregateError(failureCause ? [failureCause, error] : [error], `${edition.name} Notes console worker failed\n${consoleOutput}`);
			}
			finally { await driver.close(); }
		}
	}
	console.log(`${edition.name} Notes replayed a Redis preview, checked one eligible job and resumed both named pools across batch boundaries`);
}

/** Uses a real receiver with a different service key to prove the receipt survives publication rejection. */
async function verifyRejectedRelay(worker, origin, preview) {
	const { data: { id } } = await request(origin, preview.notePath + '/previews', 202, { method: 'POST', cookie: preview.owner });
	const { promise: observed, resolve, reject } = Promise.withResolvers();
	observed.catch(() => {});
	/** Forwards wakeup and preview requests to the real receiver and records the preview refusal. */
	async function forward(incoming, outgoing) {
		try {
			if (incoming.method === 'GET' && incoming.url === '/_internal/realtime/queue') {
				const relay = await fetch(origin + incoming.url, {
					headers: { Authorization: incoming.headers.authorization }, signal: AbortSignal.timeout(5_000),
				});
				await relay.body?.cancel();
				assert.equal(relay.status, 401);
				outgoing.writeHead(relay.status).end();
				return;
			}
			assert.equal(incoming.method, 'POST');
			assert.equal(incoming.url, fixture.publishPath);
			const chunks = [];
			let bytes = 0;
			for await (const chunk of incoming) {
				bytes += chunk.length;
				assert.ok(bytes <= 65_536);
				chunks.push(chunk);
			}
			const upstream = await fetch(origin + fixture.publishPath, {
				method: 'POST', headers: { Authorization: incoming.headers.authorization, 'Content-Type': 'application/json' },
				body: Buffer.concat(chunks), signal: AbortSignal.timeout(5_000),
			});
			const response = await upstream.text();
			outgoing.writeHead(upstream.status).end(response);
			resolve(upstream.status);
		} catch (error) {
			outgoing.writeHead(502).end();
			reject(error);
		}
	}
	const observer = createServer(forward);
	let stop;
	try {
		observer.listen(0, '127.0.0.1');
		await once(observer, 'listening');
		const url = 'http://127.0.0.1:' + observer.address().port + fixture.publishPath;
		stop = await start({ ...worker, env: { ...worker.env, DB3_NOTES_REALTIME_URL: url, DB3_NOTES_REALTIME_TOKEN: randomBytes(32).toString('base64url') } });
		assert.equal(await bounded(observed, 12_000, worker.name + ' rejected HTTP publication'), 401);
	} finally {
		try {
			if (stop) assert.equal((await stop()).code, 0);
		} finally {
			if (observer.listening) await new Promise((done, fail) => observer.close(error => error ? fail(error) : done()));
		}
	}
	await verifyPreview(origin, preview, id);
}

/** Uses the portable service envelope against each Notes API's private publishing route. */
async function verifyPublishReceiver(edition, origin, browserCookie) {
	const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + edition.env.DB3_NOTES_REALTIME_TOKEN };
	/** Checks true HTTP acknowledgements and safe rejections without browser request defaults. */
	async function publish(expected, body, requestHeaders = headers) {
		const reply = await fetch(origin + fixture.publishPath, {
			method: 'POST', headers: requestHeaders, body,
			signal: AbortSignal.timeout(5_000),
		});
		const response = await reply.text();
		assert.equal(reply.status, expected, edition.name + ' worker receiver: ' + response);
		if (expected === 204) assert.equal(response, '');
	}
	await publish(401, 'invalid JSON', { Cookie: browserCookie, 'Content-Type': 'application/json' });
	await publish(401, 'invalid JSON', { ...headers, Origin: origin });
	await publish(401, 'invalid JSON', { ...headers, Authorization: 'Bearer ' + randomBytes(32).toString('base64url') });
	await publish(400, 'invalid JSON');
	await publish(400, JSON.stringify({ channel: 'invalid channel', event: 'preview.ready', data: {} }));
	await publish(413, JSON.stringify({ channel: 'note:unsubscribed', event: 'preview.ready', data: 'x'.repeat(65_536) }));
	await publish(204, JSON.stringify({ channel: 'note:unsubscribed', event: 'preview.ready', data: { previewId: '1' } }));
}

/** Runs the edition's real dedicated worker and waits for a browser-side receipt invalidation. */
async function exerciseRedisPeer(edition, origin, editionRoot, sockets) {
	const preview = await dispatchPreview(origin);
	await verifyPublishReceiver(edition, origin, preview.owner);
	const resource = 'note:' + preview.noteId;
	const otherResource = 'note:' + preview.otherNoteId;
	const session = await request(origin, '/api/login', 200, { method: 'POST', body: {
		email: 'preview-owner@example.test', password: fixture.owner.password,
	} });
	assert.ok(session.cookie && session.cookie !== preview.owner);
	const [owner, revoked, other] = await Promise.all([preview.owner, session.cookie, preview.other].map(cookie => connect(origin, cookie, sockets)));
	for (const peer of [owner, revoked, other]) assert.deepEqual(await peer.next(), { type: 'ready' });
	await subscribe(owner, resource);
	await subscribe(revoked, resource);
	await subscribe(other, resource, false);
	await subscribe(other, otherResource);
	await request(origin, '/api/logout', 200, { method: 'POST', cookie: session.cookie });
	const worker = {
		...edition, name: edition.name + ' preview worker', ...edition.worker,
		env: { ...edition.env, DB3_NOTES_QUEUE_WORKERS: '2', DB3_NOTES_REALTIME_URL: origin + fixture.publishPath,
			DB3_DEMO_DATA_ROOT: resolve(editionRoot, 'worker') },
	};
	if (previewDrainOnly) {
		await verifyNotesPreviewDrain(worker, origin, fixture.publishPath, preview, owner, verifyPreview);
		await revoked.expectCloseWithoutFrame(4401);
		await subscribe(other, resource, false);
		await Promise.all([owner.close(), other.close()]);
		return;
	}
	/** Expects only the committed receipt ID on the app-owned resource channel. */
	async function expectPreviewReady(id) {
		try {
			assert.deepEqual(await owner.next(), { type: 'channel.event', channel: resource, event: 'preview.ready', data: { previewId: id } });
		} catch (cause) {
			throw new Error(`${edition.name} preview worker did not publish the expected committed receipt ${id}`, { cause });
		}
	}
	let stopWorker;
	try {
		stopWorker = await start(worker);
		await expectPreviewReady(preview.id);
		await revoked.expectCloseWithoutFrame(4401);
		await verifyPreview(origin, preview);
		await subscribe(other, otherResource);
		const next = await request(origin, preview.notePath + '/previews', 202, { method: 'POST', cookie: preview.owner });
		assert.notEqual(next.data.id, preview.id);
		await expectPreviewReady(next.data.id);
		await verifyPreview(origin, preview, next.data.id);
	} finally {
		if (stopWorker) assert.equal((await stopWorker()).code, 0);
	}
	await verifyRejectedRelay(worker, origin, preview);
	await subscribe(owner, resource);
	await subscribe(other, resource, false);
	await Promise.all([owner.close(), other.close()]);
	await verifyPreview(origin, preview);
	await verifyPreviewReplay(edition, worker, origin, preview, sockets);
	await request(origin, preview.notePath, 200, { method: 'DELETE', cookie: preview.owner });
	await request(origin, preview.path, 404, { cookie: preview.owner });
	process.stdout.write(edition.name + ' Notes worker relayed committed previews to authorized sockets\n');

	// A second web process checks shared count invalidation separately from worker publication.
	const port = await availablePort();
	const peerOrigin = 'http://127.0.0.1:' + port;
	const peer = {
		...edition, name: edition.name + ' peer',
		args: edition.replicaArgs?.(peerOrigin, port) ?? edition.args,
		env: { ...edition.env, APP_ORIGIN: peerOrigin, PORT: String(port), DB3_DEMO_PORT: String(port),
			DB3_DEMO_DATA_ROOT: resolve(editionRoot, 'peer') },
	};
	let stop;
	try {
		stop = await start(peer);
		await verifySharedCounts(origin, peerOrigin);
	} finally {
		if (stop) assert.equal((await stop()).code, 0);
	}
	process.stdout.write(edition.name + ' shared Valkey Notes counts passed across two processes\n');
}

/** Uses the TypeScript Starter's real Vite development proxy for browser assets and WebSocket upgrades. */
async function verifyTypeScriptRoomBrowser(edition, port, cookie) {
	const origin = 'http://127.0.0.1:' + await availablePort();
	const env = { ...edition.env, APP_ORIGIN: origin, DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: String(port) };
	const stopApi = await start({ ...edition, env });
	let stopVite;
	try {
		const require = createRequire(resolve(starter, 'package.json'));
		const vite = resolve(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
		stopVite = await start({
			name: 'Notes room development frontend', cwd: starter, command: process.execPath, env, processGroup: true,
			args: [vite, '--host', '127.0.0.1', '--port', new URL(origin).port, '--strictPort', '--configLoader', 'runner'],
			ready: origin,
		});
		await verifyNotesRoomsBrowser(page, origin, cookie, fixture.other.name);
	} finally {
		try { await stopVite?.(); } finally { assert.equal((await stopApi()).code, 0); }
	}
}

/** Uses a new named schema, synthetic credentials and the actual launcher for one edition. */
async function exercise(name, setup) {
	const schema = 'db3_rust_demo_realtime_' + randomBytes(5).toString('hex');
	await admin.query('CREATE DATABASE ' + schema);
	const sockets = new Set();
	let stop;
	let provider;
	let link;
	try {
		const port = await availablePort();
		const origin = 'http://127.0.0.1:' + port;
		const database = new URL(base);
		database.pathname = '/' + schema;
		const editionRoot = resolve(root, name.toLowerCase());
		await mkdir(editionRoot, { recursive: true });
		const machineGrant = resolve(editionRoot, 'machine-grant.json');
		const env = {
			...process.env, NODE_ENV: 'development', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port),
			APP_NAME: fixture.readiness.service,
			PLATFORM_LOG_DEVTOOLS: '0', PLATFORM_LOG_LEVEL: 'info', PLATFORM_LOG_FORMAT: 'json', PLATFORM_LOG_FILE: '',
			OPENAI_API_KEY: '', OPENAI_AGENTS_TRACING_DISABLED: 'true', GOOGLE_AUTH_CLIENT_ID: '', DB3_AI_API_KEY: '', DB3_DEMO_AI_MODE: 'simulated',
			APP_KEY: '', APPS_MANAGE_ONLINE: '', APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '',
			DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_RECOVERY_OUTBOX: '',
			DB_CONNECTION: 'mariadb', DATABASE_URL: database.toString(), DB3_DEMO_DATABASE_URL: database.toString(),
			DB3_DEMO_PORT: String(port), DB3_DEMO_DATA_ROOT: editionRoot,
			DB3_NOTES_FILES: resolve(editionRoot, 'files'),
			DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '', DB3_NOTES_ATTACHMENT_MAX_BYTES: '',
			QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '',
			DB3_NOTES_CACHE_STORE: sharedRedis ? 'shared' : 'memory',
			DB3_NOTES_CACHE_URL: sharedRedis ? process.env.DB3_TEST_REDIS_URL : 'unused-cache-setting',
			DB3_NOTES_CACHE_NAMESPACE: sharedRedis ? schema : '',
			DB3_NOTES_QUEUE_URL: sharedRedis ? process.env.DB3_TEST_REDIS_URL : '',
			DB3_NOTES_QUEUE_PREFIX: sharedRedis ? schema + '_previews' : '',
			DB3_NOTES_QUEUE_WORKERS: '0',
			DB3_NOTES_REALTIME_TOKEN: sharedRedis ? randomBytes(32).toString('base64url') : '',
			DB3_NOTES_REALTIME_URL: '',
			DB3_NOTES_MACHINE_GRANT_FILE: machineGrant,
			DB3_NOTES_WEBSOCKET_LIMITS: socketLimitsOnly ? JSON.stringify(socketLimits) : '',
			DEMO_ROOM_CODE: rooms.grantCode,
			DB3_DATABASE_DSN: username + ':' + password + '@tcp(' + base.hostname + ':' + (base.port || 3306) + ')/' + schema + '?parseTime=true',
		};
		delete env.DB3_NOTES_FLOW_FILE;
		const edition = { name, env, ...setup(env, origin, port) };
		if (socketLimitsOnly) {
			link = await databaseLink(host, Number(base.port || 3306));
			const web = linkedWebRole(edition, database, link);
			web.env.QUEUE_WORKER = 'false';
			stop = await start(web);
			await verifySocketLimits(origin, sockets, link, stop);
			stop = undefined;
			process.stdout.write(name + ' Notes WebSocket admission, actions, bytes and bounded shutdown passed\n');
			return;
		}
		await verifyEditionReadiness(edition, origin, database);
		stop = await start(edition);
		if (sharedRedis) {
			await exerciseRedisPeer(edition, origin, editionRoot, sockets);
			if (previewDrainOnly) return;
			// Give the independent local scenarios their own process admission budget.
			assert.equal((await stop()).code, 0);
			stop = await start(edition);
		}
		const { final, owner, other } = await verify(origin, sockets);
		await verifyNotesWebSocketClient(name, origin, fixture.socketPath, owner, other);
		process.stdout.write(name + ' Notes browser client paced and restored authorized subscriptions\n');
		await verifyNotesSession(origin, sockets, owner, other);
		process.stdout.write(name + ' Notes local presence and trusted delivery passed\n');
		await verifyMachineSocket(origin, sockets, machineGrant, owner, other);
		process.stdout.write(name + ' Notes scoped machine socket passed\n');
		const inbox = await verifyNotesInbox(origin, fixture, sockets, { connect, request, subscribe });
		process.stdout.write(name + ' Notes committed inbox and recipient state passed\n');
		const attachments = await verifyNotesAttachments(origin, owner, other, request, env.DB3_NOTES_FILES);
		const roomHistory = await verifyNotesRooms(origin, sockets, owner, other, { connect, rejectOrigin, request });
		const [code, result] = await Promise.all([final.waitForClose(), stop()]);
		stop = undefined;
		assert.equal(code, 1001);
		assert.equal(result.code, 0);
		process.stdout.write(name + ' Notes realtime passed\n');
		let restart = edition;
		if (namedDisks) {
			if (name === 'Go') {
				// A recorded migration must expose manual drift before the fixture recreates pre-ledger media.
				await admin.query(`ALTER TABLE \`${schema}\`.db3_go_media_files DROP COLUMN disk_name`);
				const changed = spawnSync(edition.command, [...edition.args, '-migrate-check'], {
					cwd: edition.cwd, env, encoding: 'utf8', timeout: 20_000,
				});
				assert.equal(changed.status, 1);
				assert.match(changed.stderr, /database schema is incompatible.*disk_name/);
				await admin.query(`DELETE FROM \`${schema}\`.db3_go_migrations WHERE owner=?`, ['framework/media']);
				prepare('Go stored media upgrade', edition.command, [...edition.args, '-migrate'], edition.cwd, env);
				prepare('Go stored media schema check', edition.command, [...edition.args, '-migrate-check'], edition.cwd, env);
			}
			provider = await startNotesAttachmentBucket();
			const spool = resolve(editionRoot, 'spool');
			await mkdir(spool, { recursive: true });
			restart = {
				...edition, command: edition.s3Command ?? edition.command,
				env: { ...env, DB3_NOTES_DISK: 'archive', DB3_STORAGE_DISKS: JSON.stringify({ archive: provider.config }),
					DB3_NOTES_S3_SPOOL: spool, DB3_NOTES_ATTACHMENT_MAX_BYTES: String(remoteAttachmentBudget),
					...(edition.s3Command ? { DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_URL: '', DB3_NOTES_CACHE_NAMESPACE: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_QUEUE_PREFIX: '' } : {}) },
			};
			stop = await start(restart);
			const remote = await verifyRemoteAttachment(origin, attachments, other, provider);
			assert.equal((await stop()).code, 0);
			stop = undefined;

			stop = await start(edition);
			await verifyUnavailableAttachmentDisk(origin, attachments, remote, provider.objects);
			assert.equal((await stop()).code, 0);
			stop = undefined;
			restart.env.DB3_NOTES_DISK = 'local';
			restart.env.DB3_NOTES_ATTACHMENT_MAX_BYTES = '';
		}
		stop = await start(restart);
		await verifyNotesAttachmentsAfterRestart(origin, attachments, request);
		await verifyNotesInboxAfterRestart(origin, inbox, request);
		await verifyNotesRoomsAfterRestart(origin, sockets, owner, other, roomHistory, connect);
		await verifyNotesRoomCapacity(origin, sockets, owner, { connect, rejectOrigin });
		process.stdout.write(name + ' Notes room policies, live collaboration and saved history passed\n');
		if (page && name !== 'TypeScript') await verifyNotesRoomsBrowser(page, origin, other, fixture.other.name);
		assert.equal((await stop()).code, 0);
		stop = undefined;
		if (page && name === 'TypeScript') await verifyTypeScriptRoomBrowser(restart, port, other);
		if (page) process.stdout.write(name + ' Notes room browser workflow passed\n');
		if (provider) {
			assert.equal(provider.objects.size, 0, 'Deletion must remove the bytes from the recorded bucket.');
			process.stdout.write(name + ' Notes multipart attachments and recorded disk bindings passed across restarts\n');
		}
		process.stdout.write(name + ' Notes private attachments passed across restart\n');
	} finally {
		for (const socket of sockets) socket.terminate();
		try {
			await stop?.();
		} finally {
			try {
				await provider?.close();
				await link?.close();
			} finally {
				try { await admin.query('DROP DATABASE ' + schema); }
				finally { if (sharedRedis) await clearRedisFixtures(schema); }
			}
		}
	}
}

/** Removes only the cache and queue keys created by this test's random namespace. */
async function clearRedisFixtures(schema) {
	const client = createClient({ url: process.env.DB3_TEST_REDIS_URL, socket: { connectTimeout: 2_000, reconnectStrategy: false } });
	client.on('error', () => {});
	try {
		await client.connect();
		for (const base of [schema + ':*', schema + '_previews:*']) {
			for await (const keys of client.scanIterator({ MATCH: base, COUNT: 100 })) {
				if (keys.length > 0) await client.del(keys);
			}
		}
	} finally {
		if (client.isOpen) await client.close();
	}
}

try {
	if (modes.has('--browser')) {
		const { chromium } = await import('playwright');
		browser = await chromium.launchPersistentContext(resolve(root, 'codex-notes-rooms-browser'), {
			headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
		});
		page = browser.pages()[0] ?? await browser.newPage();
		page.setDefaultTimeout(12_000);
	}
	const prepared = preparedNativeNotes();
	const goBinary = prepared?.go ?? resolve(root, 'db3-notes');
	const goS3Binary = prepared?.go ?? resolve(root, 'db3-notes-s3');
	const goRedisBinary = prepared?.go ?? resolve(root, 'db3-notes-redis');
	const rustBinary = prepared?.rust ?? resolve(root, 'db3-demo');
	if (!prepared) {
		prepare('Go Notes build', 'go', ['build', '-mod=readonly', '-o', goBinary, './cmd/db3-notes'], go);
		if (namedDisks) prepare('Go Notes S3 build', 'go', ['build', '-mod=readonly', '-o', goS3Binary, '.'],
			resolve(go, 'examples/notes-s3'), { ...process.env, GOWORK: 'off' });
		if (sharedRedis) prepare('Go Notes Redis build', 'go', ['build', '-mod=readonly', '-o', goRedisBinary, '.'],
			resolve(go, 'examples/notes-redis'), { ...process.env, GOWORK: 'off' });
		const features = [...(namedDisks ? ['s3-storage'] : []), ...(sharedRedis ? ['redis-cache', 'redis-queue'] : [])];
		prepare('Rust Notes build', 'cargo', ['build', '--locked', '-p', 'db3-demo', ...(features.length ? ['--features', features.join(',')] : [])], rust);
		// Keep the feature profile built for this fixture throughout its separate process launches.
		await copyFile(resolve(rust, process.env.CARGO_TARGET_DIR || 'target', 'debug', 'db3-demo'), rustBinary);
	}
	await verifyCompatibilityCase(caseId, 'TypeScript', () => exercise('TypeScript', env => {
		prepare('TypeScript Notes migration', 'npm', ['run', 'db:migrate'], starter, env);
		return { command: process.execPath, args: ['--import', 'tsx', 'server/index.ts'], cwd: starter, ready: 'DB3 API ready.',
			worker: { args: ['--import', 'tsx', 'server/queue.ts', 'notes:previews'], ready: 'DB3 Notes preview worker ready.' } };
	}));
	await verifyCompatibilityCase(caseId, 'Go', () => exercise('Go', (env, origin, port) => {
		/** Uses the same installed schema regardless of the process listener. */
		function replicaArgs(endpoint, port) { return ['-listen', '127.0.0.1:' + port, '-origin', endpoint]; }
		const args = replicaArgs(origin, port);
		for (const [owner, file] of [
			['apps/notes', 'schema.snapshot.json'],
			['apps/notes/attachments', 'attachment.schema.snapshot.json'],
		]) {
			const verify = spawnSync(goBinary, ['-schema-owner', owner, '-schema-plan', resolve(go, 'apps/notes', file)], {
				cwd: go, env: { ...env, DB3_DATABASE_DSN: '' }, encoding: 'utf8', timeout: 20_000,
			});
			assert.equal(verify.status, 0, verify.stderr);
			const { plan } = JSON.parse(verify.stdout);
			assert.deepEqual(plan.changes, []);
			assert.equal(plan.from, plan.to, 'The committed Notes snapshot must match the model.');
		}
		const preview = spawnSync(goBinary, [...args, '-migrate-plan'], { cwd: go, env, encoding: 'utf8', timeout: 20_000 });
		assert.equal(preview.status, 0, preview.stderr);
		const plan = JSON.parse(preview.stdout);
		assert.equal(plan.compatible, false);
		assert.ok(plan.pending.some(step => step.owner === 'apps/notes'));
		prepare('Go Notes migration', goBinary, [...args, '-migrate'], go, env);
		prepare('Go Notes schema check', goBinary, [...args, '-migrate-check'], go, env);
		return { command: sharedRedis ? goRedisBinary : goBinary, s3Command: goS3Binary, args, replicaArgs, cwd: go, ready: 'db3 Go Notes ready at',
			worker: { args: [...args, '-role=worker'], ready: 'db3 Go Notes worker ready' } };
	}));
	await verifyCompatibilityCase(caseId, 'Rust', () => exercise('Rust', env => {
		prepare('Rust Notes migration', rustBinary, ['--migrate'], rust, env);
		return { command: rustBinary, args: [], cwd: rust, ready: 'db3 Rust demo ready at', readinessArgs: ['--web'],
			worker: { args: ['--worker'], ready: 'db3 Rust Notes worker ready' } };
	}));
} finally {
	try {
		await browser?.close();
	} finally {
		try { await admin.end(); } finally { await rm(root, { recursive: true, force: true }); }
	}
}
