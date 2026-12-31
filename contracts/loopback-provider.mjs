import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loopbackCertificates } from './loopback-tls.mjs';

/** Reserves a loopback listener and waits for its socket before constructing client configuration. */
async function listen(server) {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

/** Simulates one HTTPS provider through a loopback proxy restricted to its fixture hostname. */
export async function startLoopbackProvider(host, name, deliver, maxBytes = 4096) {
	const directory = await mkdtemp(join(tmpdir(), 'db3-provider-'));
	const tunnels = new Set();
	const failures = [];
	let provider;
	let proxy;

	/** Closes only fixture-owned connections and removes the fixture's signing keys. */
	async function close() {
		try {
			for (const socket of tunnels) socket.destroy();
			await Promise.all([provider, proxy].filter(server => server?.listening).map(server =>
				new Promise(done => { server.close(done); server.closeAllConnections(); })));
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}

	try {
		const { key, leaf, ca } = loopbackCertificates(directory, host, `Local db3 ${name} fixture CA`);
		provider = https({ key: await readFile(key), cert: await readFile(leaf) }, async (request, response) => {
			try {
				if (request.method === 'GET' && request.url === '/fixture/ready') {
					response.writeHead(204).end();
					return;
				}
				assert.equal(request.method, 'POST');
				let bytes = 0;
				const chunks = [];
				for await (const chunk of request) {
					bytes += chunk.length;
					assert.ok(bytes <= maxBytes);
					chunks.push(chunk);
				}
				const result = await deliver(request.url, request.headers, Buffer.concat(chunks));
				if (!response.destroyed) response.writeHead(result.status, result.headers).end(result.body);
			} catch (error) {
				failures.push(error);
				if (!response.destroyed) response.writeHead(400).end();
			}
		});
		const port = await listen(provider);
		proxy = http((_request, response) => response.writeHead(403).end());
		proxy.on('connect', (request, downstream, head) => {
			if (request.url !== host + ':443') {
				failures.push(new Error(`A Notes process tried to reach a destination outside the ${name} fixture.`));
				downstream.end('HTTP/1.1 403 Forbidden\r\n\r\n');
				return;
			}
			const upstream = connect({ host: '127.0.0.1', port });
			for (const [socket, peer] of [[upstream, downstream], [downstream, upstream]]) {
				tunnels.add(socket);
				socket.once('close', () => { tunnels.delete(socket); peer.destroy(); });
				socket.on('error', () => peer.destroy());
			}
			upstream.once('connect', () => {
				downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
				if (head.length) upstream.write(head);
				downstream.pipe(upstream).pipe(downstream);
			});
		});
		const proxyUrl = 'http://127.0.0.1:' + await listen(proxy);
		return {
			ca, address: '127.0.0.1:' + port, failures, close,
			env: {
				HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl,
				NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1', ALL_PROXY: '', all_proxy: '',
				NODE_USE_ENV_PROXY: '1', NODE_EXTRA_CA_CERTS: ca,
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
}
