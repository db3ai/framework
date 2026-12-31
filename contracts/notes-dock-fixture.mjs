import assert from 'node:assert/strict';
import { copyFile, cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { Dock } from '../apps/dock/server/Dock.ts';
import { createServer } from '../apps/dock/server/createServer.ts';
import { ProjectStore } from '../apps/dock/server/projects/ProjectStore.ts';
import { availablePort, bounded } from './notes-process-fixture.mjs';
import { stageNotesAuthoringProject } from './notes-authoring-projects.mjs';

/** Opens an owned loopback Dock and starts the real development commands declared by the Notes project. */
export async function openNotesInDock(root, edition, configuration) {
	const typescript = edition.id === 'typescript';
	const folder = resolve(root, edition.id + '-dock');
	const manifest = resolve(folder, 'db3.app.json');
	const port = await availablePort();
	const apiPort = typescript ? await availablePort() : port;
	const origin = `http://127.0.0.1:${port}`;
	const localEnv = { ...configuration, HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin,
		DB3_DEMO_DATABASE_URL: '', PLATFORM_LOG_DEVTOOLS: '0' };
	if (typescript) {
		await stageNotesAuthoringProject({ ...edition, source: edition.cwd,
			packaged: Boolean(process.env.DB3_NOTES_TEST_TYPESCRIPT_APP) }, folder);
	} else {
		await mkdir(folder);
		await Promise.all([
			copyFile(resolve(edition.cwd, 'db3.app.json'), manifest),
			cp(resolve(edition.cwd, 'db3/agents'), resolve(folder, 'db3/agents'), { recursive: true }),
		]);
	}
	await writeFile(resolve(folder, '.env'), Object.entries(localEnv).map(([name, value]) => `${name}=${value}`).join('\n') + '\n', { mode: 0o600 });
	const profile = JSON.parse(await readFile(manifest, 'utf8'));
	if (!typescript) {
		const binary = resolve(folder, profile.local.agents.run[0]);
		await mkdir(dirname(binary), { recursive: true });
		await symlink(edition.command, binary);
	}
	const dock = new Dock(new ProjectStore(resolve(root, edition.id + '-dock-projects.json')), {
		process: typescript ? { env: { ...localEnv, NODE_ENV: 'development', PLATFORM_LOG_FORMAT: 'json',
			DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: String(apiPort) } } : undefined,
		sampleEveryMs: 0,
		discoverEveryMs: 0,
		scan: async () => ({ jobs: [], ports: new Map() }),
		listProxies: async () => [],
	});
	let server;
	/** Reaps both the local console and the native processes started by this Dock. */
	async function close() {
		try { await server?.close(); } finally { await dock.close(); }
	}
	try {
		await dock.open();
		server = await createServer(dock);
		const endpoint = await server.listen({ host: '127.0.0.1', port: 0 });
		const project = await json(endpoint + '/api/projects', { path: folder });
		const projectPath = `${endpoint}/api/projects/${project.id}`;
		const { scripts } = await json(projectPath + '/scripts');
		const roles = typescript ? profile.processes.map(process => [process.name, process.dev ?? process.script])
			: Object.entries(profile.local.processes);
		assert.equal(project.processes.length, roles.length);
		for (const [name, command] of roles) {
			const definition = project.processes.find(process => process.name === name);
			assert.ok(definition, `Dock did not register the ${name} process`);
			if (typescript) {
				assert.equal(definition.script, command);
				assert.ok(scripts.some(script => script.name === command));
			} else {
				assert.deepEqual(scripts, []);
				assert.deepEqual(definition.command, command);
			}
			const route = `${endpoint}/api/processes/${definition.id}`;
			const ready = typescript ? ['DB3 API ready.', 'Local:'] : name === 'worker' ? 'Rust Notes worker ready'
				: edition.id === 'go' ? 'Go Notes ready' : 'Rust demo ready';
			await waitForStart(dock, definition.id, ready, route);
			if (name === 'web') {
				const health = profile.processes.find(process => process.name === name).health;
				const healthUrl = `http://127.0.0.1:${apiPort}` + health;
				const response = await fetch(healthUrl, { signal: AbortSignal.timeout(5000) });
				await response.arrayBuffer();
				assert.equal(response.status, 200);
				if (typescript) {
					const page = await fetch(origin, { signal: AbortSignal.timeout(5000) });
					assert.equal(page.status, 200);
					assert.match(await page.text(), /<html/i);
				}
			}
			await json(route + '/stop', {});
		}
		const consolePath = projectPath + '/console';
		return { get: path => json(consolePath + path), run: (path, body, receive, signal) => stream(consolePath + path + '/runs', body, receive, signal), close };
	} catch (error) {
		await close();
		throw error;
	}
}

/** Waits for the launched executable's actual readiness line without polling. */
async function waitForStart(dock, processId, marker, route) {
	const { promise, resolve: ready } = Promise.withResolvers();
	const markers = new Set(Array.isArray(marker) ? marker : [marker]);
	let output = '';
	const unsubscribe = dock.subscribe(event => {
		if (event.type === 'process' && event.process.id === processId && event.process.status === 'crashed') ready(false);
		if (event.type !== 'output' || event.processId !== processId) return;
		output = (output + event.chunks.map(chunk => chunk.data).join('')).slice(-3000);
		for (const line of markers) if (output.includes(line)) markers.delete(line);
		if (markers.size === 0) ready(true);
	});
	try {
		await json(route + '/start', {});
		assert.ok(await bounded(promise, Array.isArray(marker) ? 45_000 : 15_000, String(marker)), 'the process crashed before readiness');
	} catch (error) {
		throw new Error(`${marker}: ${output || 'no terminal output'}`, { cause: error });
	} finally {
		unsubscribe();
	}
}

/** Requests a Dock route with a bounded lifetime and preserves errors for the fixture log. */
async function request(url, body, signal) {
	const timeout = AbortSignal.timeout(40_000);
	const response = await fetch(url, {
		...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	assert.ok(response.ok, `${url}: ${response.status} ${response.ok ? '' : await response.text()}`);
	return response;
}

/** Reads an ordinary JSON route. */
async function json(url, body) {
	return (await request(url, body)).json();
}

/** Delivers NDJSON as it is received, before the fixture provider releases the remainder. */
async function stream(url, body, receive, signal) {
	const reply = await request(url, body, signal);
	assert.match(reply.headers.get('content-type'), /^application\/x-ndjson/);
	const events = [];
	const input = Readable.fromWeb(reply.body);
	const lines = createInterface({ input, crlfDelay: Infinity });
	try {
		for await (const line of lines) {
			const event = JSON.parse(line);
			events.push(event);
			receive(event);
		}
		assert.equal(events.filter(item => ['run.completed', 'run.error'].includes(item.type)).length, 1);
		assert.equal(events.at(-1)?.type, 'run.completed', JSON.stringify(events.at(-1)));
		return events;
	} finally {
		lines.close();
		input.destroy();
	}
}
