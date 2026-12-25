import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import WebSocket from 'ws';
import { bounded, request, typescriptNotesProject } from './notes-process-fixture.mjs';

const assetPath = '/notes/websocket-client.mjs';

/** Loads the public browser module and verifies that native Notes serves the same bytes. */
async function loadBrowserModule(edition, origin) {
	const source = await readFile(resolve(typescriptNotesProject().cwd, 'public/notes/websocket-client.mjs'));
	if (edition !== 'TypeScript') {
		const response = await fetch(origin + assetPath, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
		assert.equal(response.status, 200);
		assert.match(response.headers.get('content-type') ?? '', /javascript/);
		assert.ok(Buffer.from(await response.arrayBuffer()).equals(source), 'The native package must serve the same browser module as TypeScript.');
	}
	return import('data:text/javascript;base64,' + source.toString('base64'));
}

/** Exercises subscription pacing, fresh authorization and private updates through the actual Notes socket. */
export async function verifyNotesWebSocketClient(edition, origin, socketPath, owner, other) {
	const { WebSocketClient } = await loadBrowserModule(edition, origin);
	const ownerId = (await request(origin, '/api/me', 200, { cookie: owner })).data.user.id;
	const otherId = (await request(origin, '/api/me', 200, { cookie: other })).data.user.id;
	const ownerChannel = 'notes:' + ownerId;
	const channels = [
		{ channel: ownerChannel, allowed: true },
		{ channel: 'notes:' + otherId, allowed: false },
		...Array.from({ length: 40 }, (_, index) => ({ channel: 'unused:' + index, allowed: false })),
	];
	const expectedRounds = [Promise.withResolvers(), Promise.withResolvers()];
	const reconnecting = Promise.withResolvers();
	const delivery = Promise.withResolvers();
	const sockets = [];
	let acknowledgements = [];
	let round = 0;

	/** Records the result of each authorized subscription request in wire order. */
	function acknowledge(channel, allowed) {
		acknowledgements.push({ channel, allowed });
		if (acknowledgements.length === channels.length) {
			expectedRounds[round++]?.resolve(acknowledgements);
			acknowledgements = [];
		}
	}

	const client = new WebSocketClient({
		url: origin.replace(/^http/, 'ws') + socketPath,
		auth: 'cookie',
		maxReconnectDelayMs: 25,
		onState(state) { if (state === 'reconnecting') reconnecting.resolve(); },
		onSubscribed(channel) { acknowledge(channel, true); },
		onChannelDenied(channel) { acknowledge(channel, false); },
		/** Uses a real transport and measures how many subscribe frames await an answer. */
		createSocket(url) {
			const socket = new WebSocket(url, { origin, headers: { Cookie: owner }, handshakeTimeout: 5_000 });
			const observed = { socket, outstanding: 0, peak: 0 };
			sockets.push(observed);
			const send = socket.send.bind(socket);
			socket.send = (value, ...options) => {
				if (JSON.parse(String(value)).data?.type === 'channel.subscribe') {
					observed.outstanding++;
					observed.peak = Math.max(observed.peak, observed.outstanding);
				}
				return send(value, ...options);
			};
			socket.on('message', value => {
				const type = JSON.parse(String(value)).data?.type;
				if (type === 'channel.subscribed' || type === 'channel.denied') observed.outstanding--;
			});
			return socket;
		},
	});
	const subscriptions = channels.map(({ channel }) => client.channel(channel).on('changed', data => {
		delivery.resolve({ channel, data });
	}));

	try {
		client.connect();
		const first = await bounded(expectedRounds[0].promise, 12_000, 'browser client subscriptions');
		assert.deepEqual(first, channels);
		assert.equal(sockets[0].peak, 1);
		sockets[0].socket.close(1001);
		await bounded(reconnecting.promise, 5_000, 'browser client reconnect');
		assert.equal(client.send({ type: 'offline-command' }), false);

		const second = await bounded(expectedRounds[1].promise, 12_000, 'browser client resubscriptions');
		assert.deepEqual(second, channels);
		assert.equal(sockets.length, 2);
		assert.equal(sockets[1].peak, 1);
		const { data } = await request(origin, '/api/notes', 201, {
			method: 'POST', cookie: owner, body: { title: 'Browser client contract', body: 'Saved through Notes after reconnect.' },
		});
		assert.deepEqual(await bounded(delivery.promise, 5_000, 'browser client private update'), {
			channel: ownerChannel,
			data: { noteId: data.note.id, operation: 'created' },
		});
		await request(origin, '/api/notes/' + data.note.id, 200, { method: 'DELETE', cookie: owner });
	} finally {
		client.close();
		for (const dispose of subscriptions) dispose();
		for (const { socket } of sockets) socket.terminate();
	}
}
