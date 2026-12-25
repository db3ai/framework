import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { connect as connectSocket, createServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

/** Selects the source starter or the independent app with an installed framework package. */
export function typescriptNotesProject() {
	const installed = process.env.DB3_NOTES_TEST_TYPESCRIPT_APP;
	const cwd = installed ? resolve(installed) : fileURLToPath(new URL('../apps/starter/', import.meta.url));
	return { cwd, command: process.execPath, prefix: [installed
		? resolve(cwd, 'node_modules/@db3.ai/app/bin/db3.mjs') : '../../packages/app/bin/db3.mjs'] };
}

/** Returns the paired executables supplied by the compatibility gate, when present. */
export function preparedNativeNotes() {
	const { DB3_GO_NOTES_BIN: go, DB3_RUST_NOTES_BIN: rust } = process.env;
	assert.equal(Boolean(go), Boolean(rust), 'Supply both prepared native Notes binaries.');
	return go ? { go: resolve(go), rust: resolve(rust) } : undefined;
}

/** Reuses the selected release binaries or builds Notes for a standalone fixture invocation. */
export function notesFixtureBinaries(go, rust, directory, { rustDefaults = false } = {}) {
	const prepared = preparedNativeNotes();
	if (prepared) return prepared;
	const goBinary = resolve(directory, 'db3-notes');
	const rustBinary = resolve(rust, process.env.CARGO_TARGET_DIR || 'target', 'debug',
		process.platform === 'win32' ? 'db3-demo.exe' : 'db3-demo');
	prepare('Go Notes build', 'go', ['build', '-mod=readonly', '-o', goBinary, './cmd/db3-notes'], go);
	prepare('Rust Notes build', 'cargo', ['build', '--locked', '-p', 'db3-demo',
		...(rustDefaults ? [] : ['--no-default-features'])], rust);
	return { go: goBinary, rust: rustBinary };
}

/** Selects the public web and migration entry points for the chosen Notes builds. */
export function notesWebRoles(go, rust, { go: goBinary, rust: rustBinary }) {
	const typescript = typescriptNotesProject();
	return [
		{ name: 'TypeScript', ...typescript, args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.',
			migration: { command: 'npm', args: ['run', 'db:migrate'] } },
		{ name: 'Go', cwd: go, command: goBinary, prefix: [], args: ['-role=web'], ready: 'db3 Go Notes ready at',
			migration: { args: ['-migrate'] } },
		{ name: 'Rust', cwd: rust, command: rustBinary, prefix: [], args: ['--web'], ready: 'db3 Rust demo ready at',
			migration: { args: ['--migrate'] } },
	];
}

/** Selects Notes web, migration and one-turn worker commands for each edition. */
export function notesAiRoles(go, rust, directory) {
	const worker = {
		TypeScript: ['--import', 'tsx', 'server/queue.ts', 'queue:work', '--once', '--queue', 'default'],
		Go: ['queue:work', '--once', '--queue', 'notes-ai'],
		Rust: ['queue:work', '--once', '--queue', 'default'],
	};
	return notesWebRoles(go, rust, notesFixtureBinaries(go, rust, directory)).map(edition => ({
		...edition, worker: worker[edition.name],
	}));
}

/** Reports exactly which edition entered the case and which finished all of its assertions. */
export async function verifyCompatibilityCase(id, edition, verify) {
	reportCompatibilityCase(id, edition, 'started');
	const result = await verify();
	reportCompatibilityCase(id, edition, 'passed');
	return result;
}

/** Records a boundary of a case whose editions may share writes and later reads. */
export function reportCompatibilityCase(id, edition, status) {
	if (id && process.env.DB3_COMPATIBILITY_EVIDENCE === '1') {
		console.log('DB3_COMPATIBILITY ' + JSON.stringify({ id, edition, status }));
	}
}

/** Limits a single readiness, transport or cleanup operation without keeping an idle timer alive. */
export async function bounded(operation, milliseconds, label) {
	return Promise.race([
		operation,
		delay(milliseconds, null, { ref: false }).then(() => { throw new Error(label + ' timed out'); }),
	]);
}

/** Drives the edition's regular terminal with event-driven prompts and owned process cleanup. */
export async function terminal(edition, env, use, eof = false) {
	const child = spawn(edition.command, [...edition.prefix, 'repl'], {
		cwd: edition.cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
	});
	let stdout = '';
	let stderr = '';
	const exited = new Promise((resolve, reject) => {
		child.once('error', reject);
		child.once('close', (code, signal) => resolve({ code, signal }));
	});
	child.stdout.on('data', chunk => { stdout += chunk.toString(); });
	child.stderr.on('data', chunk => { stderr += chunk.toString(); });
	child.stdin.on('error', error => { if (error.code !== 'EPIPE') stderr += error.message; });
	/** Waits for the next completed evaluation or reports premature termination. */
	async function prompt(after) {
		const ready = Promise.withResolvers();
		/** Detects the prompt even if the terminal split it across chunks. */
		function observe() {
			const end = stdout.indexOf('db3> ', after);
			if (end >= 0) ready.resolve(stdout.slice(after, end));
		}
		child.stdout.on('data', observe);
		observe();
		try {
			return await bounded(Promise.race([ready.promise, exited.then(({ code, signal }) => {
				throw new Error(edition.name + ' console exited (' + (code ?? signal) + ')\n' + stdout + '\n' + stderr);
			})]), 15_000, edition.name + ' console prompt');
		} finally {
			child.stdout.off('data', observe);
		}
	}
	try {
		await prompt(0);
		await use(async source => {
			const after = stdout.length;
			child.stdin.write(source + '\n');
			return prompt(after);
		});
		child.stdin.end(eof ? undefined : '.exit\n');
		assert.equal((await bounded(exited, 12_000, edition.name + ' console shutdown')).code, 0, stderr);
	} finally {
		child.stdin.destroy();
		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGTERM');
			await bounded(exited, 8_000, 'console cleanup').catch(async () => {
				child.kill('SIGKILL');
				await exited;
			});
		}
	}
}

/** Reads JSON from the console without depending on its inspection format. */
export async function consoleValue(evaluate, expression) {
	const marker = 'DB3 CONSOLE ';
	const written = await evaluate('void process.stdout.write("' + marker + '" + JSON.stringify((await (' + expression + ')) ?? null) + "\\n")');
	const output = written.split('\n').find(line => line.startsWith(marker));
	assert.ok(output, 'Console result missing for ' + expression + '\n' + written);
	return JSON.parse(output.slice(marker.length));
}

/** Allocates a local port for one subsequent Notes launcher. */
export async function availablePort() {
	const server = createServer();
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = server.address();
	await new Promise((accept, reject) => server.close(error => error ? reject(error) : accept()));
	return port;
}

/** Routes a test process to real loopback MariaDB and can interrupt only that process's traffic. */
export async function databaseLink(host, upstreamPort) {
	if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('Use a disposable loopback database.');
	const clients = new Map();
	let available = true;
	let held;
	const listener = createServer(client => {
		if (!available) {
			client.destroy();
			return;
		}
		const upstream = connectSocket({ host, port: upstreamPort });
		clients.set(client, upstream);
		/** Closes both halves when either side ends or reports an error. */
		function disconnect() {
			clients.delete(client);
			client.destroy();
			upstream.destroy();
		}
		client.once('error', disconnect);
		client.once('close', disconnect);
		upstream.once('error', disconnect);
		upstream.once('close', disconnect);
		client.on('data', () => held?.observed());
		client.pipe(upstream).pipe(client);
		if (held) upstream.pause();
	});
	listener.listen(0, '127.0.0.1');
	await once(listener, 'listening');
	return {
		port: listener.address().port,
		/** Drops existing connections, optionally with a TCP reset, and refuses new ones until restored. */
		interrupt({ reset = false } = {}) {
			available = false;
			for (const client of clients.keys()) {
				if (reset) client.resetAndDestroy();
				else client.destroy();
			}
		},
		/** Lets the application connect to its existing disposable database again. */
		restore() { available = true; },
		/** Holds database replies while observing that the web process has sent a request. */
		holdReplies() {
			assert.equal(held, undefined, 'Only one operation can hold the fixture database replies.');
			const { promise: requested, resolve: observed } = Promise.withResolvers();
			held = { observed };
			for (const upstream of clients.values()) upstream.pause();
			return {
				requested,
				/** Releases the held replies on every owned database connection. */
				release() {
					held = undefined;
					for (const upstream of clients.values()) upstream.resume();
				},
			};
		},
		/** Releases the listener and any connections still owned by the fixture. */
		async close() {
			for (const client of clients.keys()) client.destroy();
			await new Promise((accept, reject) => listener.close(error => error ? reject(error) : accept()));
		},
	};
}

/** Runs an edition's normal build or migration against the test environment. */
export function prepare(label, command, args, cwd, env = process.env) {
	const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', timeout: 180_000 });
	assert.equal(result.status, 0, label + ' failed: ' + (result.error?.message ?? result.signal ?? result.status));
}

/** Starts one owned process and waits for output markers or the caller's observed readiness. */
export async function start(edition, readinessTimeout = 30_000) {
	const { promise: ready, resolve: announce } = Promise.withResolvers();
	const observed = edition.ready instanceof Promise;
	const group = Boolean(edition.processGroup && process.platform !== 'win32');
	const child = spawn(edition.command, edition.args, { cwd: edition.cwd, env: edition.env, detached: group, stdio: ['ignore', 'pipe', 'pipe'] });
	const exit = new Promise((accept, reject) => {
		child.once('error', reject);
		child.once('close', (code, signal) => accept({ code, signal }));
	});
	let output = '';
	let started = false;
	const missing = new Set(observed ? [] : Array.isArray(edition.ready) ? edition.ready : [edition.ready]);
	/** Retains startup evidence and forwards live output to any fixture observer. */
	function capture(chunk) {
		edition.onOutput?.(chunk.toString());
		if (started) return;
		const received = output + chunk;
		output = received.slice(-3_000);
		if (observed) return;
		// A single chunk can contain readiness and enough subsequent logs to fill the diagnostic tail.
		for (const marker of missing) if (received.includes(marker)) missing.delete(marker);
		if (!missing.size) {
			started = true;
			announce();
		}
	}
	child.stdout.on('data', capture);
	child.stderr.on('data', capture);
	/** Signals this launch's own process group when a development script owns subprocesses. */
	function signalOwned(signal) {
		if (!child.pid) return;
		if (group) {
			try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
		} else if (child.exitCode === null && child.signalCode === null) child.kill(signal);
	}
	/** Signals this owned child and waits for its exit, forcing termination if it hangs. */
	async function stop(signal = 'SIGTERM') {
		if (child.exitCode === null && child.signalCode === null) signalOwned(signal);
		try {
			return await bounded(exit, 10_000, edition.name + ' shutdown');
		} catch (error) {
			if (group || child.exitCode === null && child.signalCode === null) {
				signalOwned('SIGKILL');
				await exit;
			}
			throw error;
		}
	}
	try {
		await bounded(Promise.race([
			observed ? edition.ready : ready,
			exit.then(result => { throw new Error(edition.name + ' exited before readiness (' + (result.code ?? result.signal) + ')'); }),
		]), readinessTimeout, edition.name + ' startup');
		return Object.assign(stop, { pid: child.pid });
	} catch (error) {
		await stop().catch(() => {});
		const expected = missing.size ? `\nMissing readiness markers: ${[...missing].join(' | ')}` : '';
		if (output || expected) throw new Error(`${error.message}${expected}\n${output}`, { cause: error });
		throw error;
	}
}

/** Matches the startup message in either a structured TypeScript log or a native console line. */
export function workerStartupMarker(edition, queue, name, interval, maxJobs) {
	const limit = maxJobs === undefined ? '' : `, max ${maxJobs} jobs/tick`;
	const message = `[queue] Worker started for "${queue}" (worker "${name}", interval ${interval}ms${limit}`;
	return edition === 'TypeScript' ? JSON.stringify(message).slice(1, -1) : message;
}

/** Identifies the console receipt for a full one-delivery batch. */
export function oneJobTickMarker(edition) {
	return edition === 'TypeScript' ? 'Processed 1 job this tick' : 'Worker reached the per-tick limit of 1 deliveries';
}

/** Sends one public Notes HTTP request with an explicit origin and test-only cookie. */
export async function request(origin, path, status, { method = 'GET', body, cookie, authorization, idempotencyKey, userAgent, requestOrigin = origin } = {}) {
	const headers = { Origin: requestOrigin };
	if (cookie) headers.Cookie = cookie;
	if (authorization) headers.Authorization = authorization;
	if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey;
	if (userAgent !== undefined) headers['User-Agent'] = userAgent;
	if (body !== undefined) headers['Content-Type'] = 'application/json';
	const reply = await fetch(origin + path, {
		method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(12_000),
	});
	const data = reply.status === 204 ? null : await reply.json();
	assert.equal(reply.status, status, method + ' ' + path + ': ' + (data?.message ?? reply.status));
	return { data, cookie: reply.headers.get('set-cookie')?.split(';')[0], headers: reply.headers };
}

/** Enrolls the real Notes authenticator and returns a synthetic recovery code for the fixture. */
export async function enrollAuthenticator(origin, cookie) {
	const { totpCode, totpStep } = await import('@db3.ai/app/auth');
	const basePath = '/api/account/two-factor';
	const { data: { uri } } = await request(origin, basePath + '/start', 200, { method: 'POST', body: {}, cookie });
	const secret = new URL(uri).searchParams.get('secret');
	const { data: { recoveryCodes } } = await request(origin, basePath + '/confirm', 200, {
		method: 'POST', body: { code: totpCode(secret, totpStep()) }, cookie,
	});
	assert.equal(recoveryCodes.length, 10);
	return recoveryCodes[0];
}
