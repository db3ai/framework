import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as proxyRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { bounded, request, start } from './notes-process-fixture.mjs';

/** Holds two committed-result publications while forwarding the worker's real relay requests. */
async function holdPreviewPublications(origin, publishPath, channel, ids) {
	const observed = Promise.withResolvers();
	const release = Promise.withResolvers();
	const publications = new Set();
	let failure;
	observed.promise.catch(() => {});
	const upstreams = new Set();
	const queuePath = new URL('queue', origin + publishPath).pathname;

	/** Passes the authorized relay envelope to the actual Notes receiver once released. */
	async function forward(incoming, outgoing) {
		try {
			const publication = incoming.method === 'POST' && incoming.url === publishPath;
			assert.ok(publication || (incoming.method === 'GET' && incoming.url === queuePath), 'Unexpected worker relay route.');
			const chunks = [];
			let size = 0;
			for await (const chunk of incoming) {
				size += chunk.length;
				assert.ok(size <= 4096, 'Unexpected worker relay body size.');
				chunks.push(chunk);
			}
			const body = Buffer.concat(chunks);
			if (publication) {
				const envelope = JSON.parse(body.toString('utf8'));
				const previewId = envelope.data?.previewId;
				assert.ok(ids.has(previewId) && !publications.has(previewId), 'Unexpected or duplicate preview publication.');
				assert.deepEqual(envelope, { channel, event: 'preview.ready', data: { previewId } });
				publications.add(previewId);
				if (publications.size === ids.size) observed.resolve();
				await release.promise;
			}
			if (outgoing.destroyed) return;
			const upstream = proxyRequest(origin + incoming.url, {
				method: incoming.method, headers: { Authorization: incoming.headers.authorization,
					...(publication ? { 'Content-Type': 'application/json' } : {}) },
			}, reply => {
				outgoing.writeHead(reply.statusCode, reply.headers);
				reply.pipe(outgoing);
			});
			upstreams.add(upstream);
			upstream.once('close', () => upstreams.delete(upstream));
			outgoing.once('close', () => upstream.destroy());
			upstream.once('error', error => {
				if (!outgoing.destroyed) {
					failure ??= error;
					outgoing.destroy(error);
				}
			});
			upstream.end(body);
		} catch (error) {
			failure ??= error;
			observed.reject(error);
			outgoing.writeHead(502).end();
		}
	}

	const proxy = createServer(forward);
	proxy.listen(0, '127.0.0.1');
	await once(proxy, 'listening');
	return {
		url: `http://127.0.0.1:${proxy.address().port}${publishPath}`,
		held: observed.promise, release: release.resolve,
		get failure() { return failure; },
		/** Releases fixture waiters and closes the relay and its owned output connections. */
		async close() {
			release.resolve();
			for (const upstream of upstreams) upstream.destroy();
			await new Promise(done => { proxy.close(done); proxy.closeAllConnections(); });
		},
	};
}

/** Signals a saturated preview pool and checks that its pending delivery is resumed by a replacement. */
export async function verifyNotesPreviewDrain(worker, origin, publishPath, preview, ownerSocket, verifyReceipt) {
	const collection = preview.notePath + '/previews';
	const options = { cookie: preview.owner, method: 'POST' };
	const { data: second } = await request(origin, collection, 202, options);
	const admitted = new Set([preview.id, second.id]);
	assert.equal(admitted.size, 2);
	const channel = 'note:' + preview.noteId;
	const relay = await holdPreviewPublications(origin, publishPath, channel, admitted);
	let stop;
	let shutdown;
	let stopReplacement;
	/** Reads one owner-only invalidation and returns its committed result ID. */
	async function nextPreview() {
		const frame = await ownerSocket.next();
		const previewId = frame.data?.previewId;
		assert.equal(typeof previewId, 'string');
		assert.deepEqual(frame, { type: 'channel.event', channel, event: 'preview.ready', data: { previewId } });
		return previewId;
	}

	try {
		stop = await start({ ...worker, env: { ...worker.env, DB3_NOTES_REALTIME_URL: relay.url } });
		await bounded(relay.held, 12_000, worker.name + ' two admitted publications');
		const { data: waiting } = await request(origin, collection, 202, options);
		assert.ok(!admitted.has(waiting.id));
		assert.equal((await request(origin, collection + '/' + waiting.id, 200, { cookie: preview.owner })).data.status, 'queued');
		shutdown = stop();
		// The relay can respond only after the signal has had time to reach the worker.
		// A premature process exit here loses both owner notifications despite committed receipts.
		const draining = Symbol('draining');
		assert.equal(await Promise.race([shutdown, delay(400, draining)]), draining,
			worker.name + ' exited while its two admitted publications were held');
		relay.release();
		assert.equal((await shutdown).code, 0);
		assert.ifError(relay.failure);
		assert.deepEqual([await nextPreview(), await nextPreview()].sort(), [...admitted].sort());
		for (const id of admitted) await verifyReceipt(origin, preview, id);

		assert.equal((await request(origin, collection + '/' + waiting.id, 200, { cookie: preview.owner })).data.status, 'queued');
		stopReplacement = await start(worker);
		assert.equal(await nextPreview(), waiting.id);
		await verifyReceipt(origin, preview, waiting.id);
		console.log(`${worker.name} drained two committed publications and handed the queued preview to a replacement`);
	} finally {
		relay.release();
		try {
			if (stopReplacement) assert.equal((await stopReplacement()).code, 0);
		} finally {
			try { await (shutdown ?? stop?.()); }
			finally { await relay.close(); }
		}
	}
}
