import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createConnection } from 'mysql2/promise';
import { availablePort, bounded, prepare, request, start } from './notes-process-fixture.mjs';
import { createNotesSocket, createNotesViewer, viewUntil } from './notes-conversation-viewer.mjs';
import { verifyPackagedWorkspaceFiles } from './notes-workspace-files.mjs';
import { verifyNotesWebSocketClient } from './verify-notes-websocket-client.mjs';
import { copySources, listArtifacts } from './native/files.mjs';
import { stageNativeEditions } from './stage-native-editions.mjs';

const [goCheckout, rustCheckout] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout, 'Supply the Go and Rust checkouts.');
const typescript = fileURLToPath(new URL('..', import.meta.url));
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use disposable MariaDB on loopback.');
const login = { host: database.hostname, port: Number(database.port || 3306),
	user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5000 };
const root = await realpath(await mkdtemp(join(tmpdir(), 'db3-native-consumers-')));
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const skills = JSON.parse(await readFile(new URL('fixtures/agent-skills-v1.json', import.meta.url), 'utf8')).notes;
const workspaceSkillCommand = await readFile(new URL('../packages/app/src/ai/skills/workspace-skills.sh', import.meta.url));
const nativeSkillContent = await readFile(new URL(`../packages/app/skills/${skills.skill}/${skills.reference}`, import.meta.url), 'utf8');
const guideAssets = JSON.parse(await readFile(new URL('../apps/starter/server/http/notes-guide-assets.json', import.meta.url), 'utf8'));
const queue = JSON.parse(await readFile(new URL('fixtures/queue-replay.json', import.meta.url), 'utf8'));
assert.equal(queue.version, 1);
const release = join(root, 'release');
const token = 'native-preview-provider-fixture';
const question = 'Give a short reply about this note.';
const answer = 'Imported framework packages completed this answer.';
const servers = [];
let admin;

/** Runs a tool with owned inputs and bounded diagnostic output. */
function readCommand(command, args, cwd, env = process.env) {
	return execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 120_000, maxBuffer: 8 << 20 });
}

/** Packs the normal creator and resolves its executable outside the workspace. */
async function packCreator() {
	const staged = join(root, 'npm');
	prepare('Stage the creator', process.execPath, ['scripts/stage-framework-packages.mjs', '--package', 'create', '--output', staged],
		typescript, { ...process.env, TMPDIR: root });
	const packed = JSON.parse(readCommand('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', root], join(staged, 'create')))[0];
	assert.ok(packed.files.some(file => file.path === 'src/createNativeProject.mjs'));
	const installed = join(root, 'creator');
	await mkdir(installed);
	prepare('Unpack the creator', 'tar', ['-xzf', join(root, packed.filename), '-C', installed], root);
	return join(installed, 'package/bin/create.mjs');
}

/** Serves synthetic Chat Completions and Responses replies through the normal provider clients. */
async function respond(request, reply) {
	let payload = '';
	for await (const part of request) payload += part;
	if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${token}` ||
		!['/v1/chat/completions', '/v1/responses'].includes(request.url) ||
		!payload.includes(question)) {
		reply.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":{"message":"Invalid fixture request."}}');
		return;
	}
	const chat = request.url === '/v1/chat/completions';
	const callId = 'call_native_preview_skill';
	let item;
	try {
		const body = JSON.parse(payload);
		assert.ok(body.tools.some(tool => (tool.function ?? tool).name === 'skill_open'));
		assert.ok(payload.includes('# Skills') && payload.includes(skills.skill));
		const result = chat
			? body.messages.find(message => message.role === 'tool' && message.tool_call_id === callId)?.content
			: body.input.find(input => input.type === 'function_call_output' && input.call_id === callId)?.output;
		if (result !== undefined) {
			assert.deepEqual(typeof result === 'string' ? JSON.parse(result) : result, {
				name: skills.skill, file: skills.reference, content: nativeSkillContent,
			});
			item = { type: 'message', id: 'fixture_message', role: 'assistant', status: 'completed',
				content: [{ type: 'output_text', text: answer, annotations: [] }] };
		} else {
			item = { type: 'function_call', id: 'fixture_skill', call_id: callId, status: 'completed',
				name: 'skill_open', arguments: JSON.stringify({ name: skills.skill, file: skills.reference }) };
		}
	} catch {
		reply.writeHead(400, { 'Content-Type': 'application/json' })
			.end('{"error":{"message":"The packaged assistant did not load the selected skill."}}');
		return;
	}
	const requestedSkill = item.type === 'function_call';
	if (chat) {
		const message = requestedSkill
			? { role: 'assistant', content: null, tool_calls: [{
				id: callId, type: 'function', function: { name: item.name, arguments: item.arguments },
			}] }
			: { role: 'assistant', content: answer };
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
			model: 'native-fixture', choices: [{ message, finish_reason: requestedSkill ? 'tool_calls' : 'stop' }],
			usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 },
		}));
		return;
	}
	const response = { id: requestedSkill ? 'fixture_skill_call' : 'fixture_response', object: 'response', created_at: 1, model: 'native-fixture',
		status: 'completed', usage: { input_tokens: 4, output_tokens: 5, total_tokens: 9 }, output: [item] };
	const events = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', usage: null, output: [] } },
		{ type: 'response.output_item.added', output_index: 0, item },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response },
	];
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
	reply.end(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''));
}

/** Owns a provider listener until the tests finish. */
async function listen(server, scheme) {
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return `${scheme}://127.0.0.1:${server.address().port}/v1`;
}

/** Builds a fresh project and verifies which first-party dependency paths the toolchain resolved. */
async function buildProject(edition, app, version, cachedGoModules) {
	const profile = JSON.parse(await readFile(join(app, 'db3.app.json'), 'utf8'));
	const buildEnv = {
		...process.env, CARGO_TARGET_DIR: join(app, 'target'),
		GOMODCACHE: cachedGoModules,
		GOFLAGS: [process.env.GOFLAGS, '-modcacherw'].filter(Boolean).join(' '),
		GOPROXY: pathToFileURL(join(cachedGoModules, 'cache/download')).href,
		GONOPROXY: 'none', GONOSUMDB: 'github.com/db3ai/framework-go', GOTOOLCHAIN: 'local', GOWORK: 'off',
		CARGO_NET_OFFLINE: 'true', CARGO_BUILD_JOBS: '2', CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_TEST_DEBUG: '0',
		CARGO_INCREMENTAL: '0',
	};
	delete buildEnv.DB3_CONTRACTS_DIR;
	const [command, ...args] = profile.local.build;
	prepare(`Build the generated ${edition} starter`, command, args, app, buildEnv);
	if (edition === 'go') {
		const localCache = join(app, '.db3/go-modules');
		const modules = readCommand('sh', ['scripts/go.sh', 'list', '-m', '-json', 'github.com/db3ai/framework-go'], app, buildEnv);
		const parsed = JSON.parse(modules);
		assert.equal(parsed.Version, `v${version}`);
		assert.equal(parsed.Replace, undefined);
		assert.deepEqual(await readFile(join(parsed.Dir, 'ai/workspace-skills.sh')), workspaceSkillCommand);
		assert.ok(parsed.Dir.startsWith(join(localCache, 'github.com/db3ai/framework-go@')));
		for (const adapter of ['cache/redis', 'queue/redis', 'storage/s3']) {
			const dependency = `github.com/db3ai/framework-go/${adapter}`;
			const data = JSON.parse(readCommand('sh', ['scripts/go.sh', 'mod', 'download', '-json', `${dependency}@v${version}`], app, buildEnv));
			assert.equal(data.Version, `v${version}`);
			assert.ok(data.Dir.startsWith(join(localCache, dependency + '@')));
		}
		prepare('Run the generated Go agent fixture', 'sh',
			['scripts/go.sh', 'test', '-v', './apps/notes', '-run', '^TestDefinedAgentFilesContract$'], app, buildEnv);
	} else {
		const tree = readCommand('cargo', ['tree', '--locked', '--offline', '--format', '{p}'], app, buildEnv);
		for (const dependency of ['db3-pure', 'db3-app', 'db3-http-axum', 'db3-ssr-vue']) {
			assert.ok(tree.includes(`${dependency} v${version} (${app}/framework-preview/crates/${dependency}-${version})`), dependency);
		}
		assert.deepEqual(await readFile(join(app, 'framework-preview', 'crates', 'db3-app-' + version, 'src/ai/workspace-skills.sh')), workspaceSkillCommand);
		const [runner, ...testArgs] = profile.local.test;
		prepare('Compile the generated Rust project tests', runner, [...testArgs, '--no-run'], app, buildEnv);
		prepare('Run the generated Rust agent fixture', runner,
			[...testArgs, '--test', 'defined_agents', 'shared_defined_agent_files', '--', '--ignored', '--exact'], app, buildEnv);
	}
	return profile;
}

/** Installs the generated schema and executes a genuine queue turn across web and worker roles. */
async function verifyProject(edition, app, profile, provider, certificate) {
	const schema = 'db3_packaged_notes_' + randomBytes(8).toString('hex');
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const databaseUrl = new URL(database);
	databaseUrl.pathname = '/' + schema;
	const relayToken = randomBytes(32).toString('base64url');
	const env = {
		...process.env, HOST: '127.0.0.1', PORT: port, DB3_DEMO_PORT: port, APP_ORIGIN: origin,
		DATABASE_URL: databaseUrl.toString(), DB3_DEMO_DATABASE_URL: databaseUrl.toString(),
		DB3_DATABASE_DSN: `${login.user}:${login.password}@tcp(127.0.0.1:${login.port})/${schema}?parseTime=true`,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_DATA_ROOT: join(app, 'var'),
		DB3_NOTES_FILES: join(app, 'var/files'), DB3_STORAGE_DISKS: '', DB3_NOTES_DISK: '',
		DB3_DEMO_AI_MODE: 'live', DB3_AI_API_KEY: token, DB3_AI_MODEL: 'native-fixture', DB3_AI_BASE_URL: provider, DB3_AI_CA_FILE: certificate,
		OPENAI_API_KEY: token, OPENAI_MODEL: 'native-fixture',
		DB3_NOTES_ASSISTANT_SKILLS: skills.skill,
		DB3_NOTES_CONTEXT_WINDOW_TOKENS: '', DB3_NOTES_COMPACT_AFTER_TOKENS: '',
		QUEUE_DRIVER: 'database',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_URL: '',
		DB3_NOTES_WORKSPACE_SUMMARY: edition === 'go' ? '' : '1',
		DB3_NOTES_REALTIME_TOKEN: relayToken, DB3_NOTES_REALTIME_URL: '',
		DB3_NOTES_MACHINE_GRANT_FILE: '',
		DB3_NOTES_IMPORT_ORIGIN: '', DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '',
		DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
		GOOGLE_AUTH_CLIENT_ID: '', GOOGLE_AUTH_CLIENT_IDS: '', DB3_NOTES_GOOGLE_JWKS_URL: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	const web = profile.local.processes.web;
	const [binary, ...webArgs] = web;
	let stopWeb;
	let stopWorker;
	let socket;
	let viewer;
	await admin.query('CREATE DATABASE ' + schema);
	try {
		const [migrator, ...migration] = profile.local.migrate;
		prepare(`${edition} packaged migration`, migrator, migration, app, env);
		if (edition === 'go') {
			const available = JSON.parse(readCommand(binary, ['apps:list'], app, env));
			assert.ok(available.some(item => item.id === 'workspace-summary' && item.state === 'available'));
			const enabled = JSON.parse(readCommand(binary, ['apps:install', 'workspace-summary'], app, env));
			assert.ok(enabled.some(item => item.id === 'workspace-summary' && item.state === 'enabled'));
		}
		const [catalog, ...agents] = profile.local.agents.list;
		const metadata = JSON.parse(readCommand(catalog, agents, app, env));
		assert.ok(metadata.agents.some(agent => agent.name === 'note-review' && agent.title === 'Note Review'));
		const host = { name: `generated ${edition} web`, command: binary, cwd: app, env, ready: profile.local.ready,
			args: edition === 'go' ? ['-role=web'] : webArgs };
		stopWeb = await start(host);
		await request(origin, profile.processes.find(process => process.kind === 'web').health, 200);
		const artifact = await fetch(origin + '/notes/assistant.html');
		assert.equal(artifact.status, 200);
		assert.match(await artifact.text(), /Generated native starter fixture/);
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: fixture.owner });
		const { cookie: stranger } = await request(origin, '/api/register', 201, { method: 'POST', body: fixture.other });
		assert.ok(cookie && stranger);
		await verifyPackagedWorkspaceFiles(origin, cookie);
		const { data } = await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: fixture.note });
		const notePath = '/api/notes/' + data.note.id;
		await request(origin, notePath, 404, { cookie: stranger });
		assert.match(readCommand(binary, ['scheduler:list'], app, env), /demo\.workspace-summary\tHourly\tdemo\.refresh-workspace-summary/);
		assert.match(readCommand(binary, ['scheduler:run', 'demo.workspace-summary'], app, env), /Queued demo\.workspace-summary/);
		const summaryWorker = edition === 'go' ? '-workspace-summary-once' : '--workspace-summary-once';
		assert.match(readCommand(binary, [summaryWorker], app, env), /Notes workspace summary: 1 saved notes/);
		assert.match(readCommand(binary, ['scheduler:history', '--status=succeeded'], app, env), /demo\.workspace-summary\tsucceeded\t/);
		assert.match(readCommand(binary, ['queue:dispatch', queue.notes.producerJob, '{}', '--queue', queue.notes.producerQueue], app, env),
			/\[queue\] Dispatched demo\.refresh-workspace-summary as job [A-Z0-9]+\./);
		assert.match(readCommand(binary, [
			'queue:work', `--pool=${queue.notes.summaryPool}`, '--name=packaged-notes-worker', '--interval=86400000', '--once',
		], app, env), /Notes workspace summary: 1 saved notes/);
		const collection = notePath + '/conversation';
		const accepted = (await request(origin, collection + '/queue', 202, {
			method: 'POST', cookie, idempotencyKey: 'native-package-answer', body: { message: question },
		})).data;
		const receipt = `${collection}/${accepted.conversationId}/runs/${accepted.requestId}`;
		assert.equal((await request(origin, receipt, 200, { cookie })).data.status, 'queued');
		socket = createNotesSocket(origin, cookie, accepted.conversationId, 'conversation');
		viewer = createNotesViewer(origin, cookie, collection, socket);
		await viewer.open(accepted.conversationId);
		await bounded(socket.subscribed, 8_000, 'Imported packages attached the Notes viewer');
		const workerEnv = {
			...env, DB3_NOTES_REALTIME_URL: origin + '/_internal/realtime/publish', DB3_NOTES_QUEUE_PUSH_ONLY: '1',
		};
		const runningSummary = Promise.withResolvers();
		stopWorker = await start({
			...host, name: `generated ${edition} worker`,
			env: workerEnv,
			args: edition === 'go' ? ['-role=worker'] : ['--worker'],
			ready: edition === 'go' ? ['db3 Go Notes worker ready', 'Notes workspace summary relay ready.']
				: ['db3 Rust Notes worker ready', 'Notes MariaDB queue relay ready.'],
			/** Receives the saved summary after the existing worker commits its completion. */
			onOutput(output) {
				if (output.includes('Notes workspace summary: 1 saved notes')) runningSummary.resolve();
			},
		});
		try {
			await viewUntil(viewer, state => state.snapshot?.run?.status === 'failed' ||
				(state.snapshot?.run?.status === 'completed' &&
					state.snapshot.timeline.some(item => item.kind === 'message' && item.content === answer)),
			`The packaged ${edition} worker published the conversation result`);
		} catch (error) {
			const { data: { status } } = await request(origin, receipt, 200, { cookie });
			throw new Error(`${error.message}. The stored run is ${status}.`, { cause: error });
		}
		assert.deepEqual((await request(origin, receipt, 200, { cookie })).data, { ...accepted, status: 'completed', text: answer });
		assert.match(readCommand(binary, ['scheduler:run', 'demo.workspace-summary'], app, workerEnv), /Queued demo\.workspace-summary/);
		await bounded(runningSummary.promise, 8_000, `The generated ${edition} worker handled a summary after a committed wakeup`);
		await request(origin, receipt, 404, { cookie: stranger });
		assert.equal((await stopWeb()).code, 0);
		stopWeb = undefined;
		stopWeb = await start(host);
		assert.equal((await request(origin, notePath, 200, { cookie })).data.note.body, fixture.note.body);
		const page = `${origin}/notes/${data.note.id}/view`;
		const rendered = await fetch(page, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(12_000) });
		assert.equal(rendered.status, 200);
		assert.equal(rendered.headers.get('cache-control'), 'private, no-store');
		assert.ok((await rendered.text()).includes(`<p class="note-body">${fixture.note.body}</p>`));
		const denied = await fetch(page, { headers: { Cookie: stranger }, signal: AbortSignal.timeout(12_000) });
		assert.equal(denied.status, 404);
		assert.ok(!(await denied.text()).includes(fixture.note.body));
		const guide = await fetch(origin + '/guide/notes-assistant', { signal: AbortSignal.timeout(12_000) });
		assert.equal(guide.status, 200);
		assert.equal(guide.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=3600');
		const guideHtml = await guide.text();
		assert.ok(guideHtml.includes(`href="${origin}/guide/notes-assistant"`));
		for (const [href, content] of Object.entries(guideAssets.files)) {
			assert.ok(guideHtml.includes(`href="${href}"`));
			const asset = await fetch(origin + href, { signal: AbortSignal.timeout(12_000) });
			assert.equal(asset.status, 200);
			assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
			assert.equal(await asset.text(), content);
		}
		if (edition === 'rust') {
			const workspace = await fetch(origin + '/', { signal: AbortSignal.timeout(12_000) });
			assert.equal(workspace.status, 200);
			const html = await workspace.text();
			assert.match(html, /href="\/assets\/style.css"/);
			assert.match(html, /id="db3-state" type="application\/json"/);
		}
		assert.equal((await request(origin, receipt, 200, { cookie })).data.text, answer);
		await verifyNotesWebSocketClient(edition, origin, fixture.socketPath, cookie, stranger);
		console.log(`Packaged ${edition} starter opened a bundled skill in a durable turn, served the shared browser client and rendered the private note after web replacement.`);
	} finally {
		viewer?.dispose();
		try { await socket?.close(); } finally {
			try { assert.equal((await stopWorker?.())?.code ?? 0, 0); } finally {
				try { assert.equal((await stopWeb?.())?.code ?? 0, 0); } finally { await admin.query('DROP DATABASE ' + schema); }
			}
		}
	}
}

try {
	await stageNativeEditions(goCheckout, rustCheckout, release);
	const manifest = JSON.parse(await readFile(join(release, 'release.json'), 'utf8'));
	const creator = await packCreator();
	const workspace = join(root, 'independent apps');
	await mkdir(workspace);
	const key = join(root, 'provider.key');
	const certificate = join(root, 'provider.pem');
	readCommand('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
		'-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', certificate], root);
	const providers = {
		go: await listen(https({ key: await readFile(key), cert: await readFile(certificate) }, respond), 'https'),
		rust: await listen(http(respond), 'http'),
	};
	const cache = readCommand('go', ['env', 'GOMODCACHE'], workspace).trim();
	admin = await createConnection(login);
	for (const edition of ['go', 'rust']) {
		const name = `packed-${edition}`;
		const app = join(workspace, name);
		const args = [creator, name, '--edition', edition, '--release', release];
		prepare(`Generate the ${edition} starter`, process.execPath, args, workspace);
		const duplicate = spawnSync(process.execPath, args, { cwd: workspace, encoding: 'utf8', timeout: 10_000 });
		assert.equal(duplicate.status, 1);
		assert.match(duplicate.stderr, /EEXIST/);
		const bind = JSON.parse(await readFile(join(app, 'framework-preview/release.json'), 'utf8'));
		assert.deepEqual(bind, { format: 1, edition, version: manifest.version, contract: manifest.contract });
		const editable = edition === 'go' ? 'apps/notes/web/notes/assistant.html' : 'assets/notes/assistant.html';
		await appendFile(join(app, editable), '\n<!-- Generated native starter fixture -->\n');
		const profile = await buildProject(edition, app, manifest.version, cache);
		assert.equal(profile.name, name);
		await verifyProject(edition, app, profile, providers[edition], certificate);
	}
	const destination = process.env.DB3_NATIVE_RELEASE_OUTPUT;
	if (destination) {
		const output = resolve(destination);
		await mkdir(output);
		await copySources(release, output, await listArtifacts(release));
		console.log(`Verified native candidate saved at ${output}.`);
	}
} finally {
	try { await admin?.end(); } finally {
		try { await Promise.all(servers.map(server => new Promise(done => { server.close(done); server.closeAllConnections(); }))); }
		finally { await rm(root, { recursive: true, force: true }); }
	}
}
