import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConnection } from 'mysql2/promise';
import {
	availablePort, notesFixtureBinaries, notesWebRoles, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase,
} from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...extra] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && (extra.length === 0 || extra.length === 1 && extra[0] === '--browser'),
	'Supply the Go and Rust checkouts.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use disposable MariaDB on loopback.');
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const { cwd: starter } = typescriptNotesProject();
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-computer-'));
const model = 'gpt-5.6-sol';
const prompt = 'Observe the Notes assistant. Draft the message “Summarize this note for visual review” in the Message field. Leave it as a draft.';
const draft = 'Summarize this note for visual review';
const answer = 'The Notes assistant displays the draft message.';
const sessions = new Map();
const servers = [];
let browser;
let sql;

/** Hosts a simulated Responses provider with a dedicated loopback listener. */
async function listen(server) {
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

/** Checks that each native computer result refers to the provider's exact call and viewport. */
function readScreenshot(request, index) {
	const id = 'call_notes_' + (index - 1);
	const previous = request.input.find(item => item.type === 'computer_call' && item.call_id === id);
	assert.ok(previous, 'The active model history must preserve the original native browser call.');
	const result = request.input.find(item => item.type === 'computer_call_output' && item.call_id === id);
	assert.equal(result?.output.type, 'computer_screenshot');
	const encoded = result.output.image_url;
	assert.ok(encoded?.startsWith('data:image/png;base64,'));
	const png = Buffer.from(encoded.slice('data:image/png;base64,'.length), 'base64');
	assert.ok(png.length >= 24 && png.subarray(1, 4).equals(Buffer.from('PNG')));
	assert.equal(png.readUInt32BE(16), 900);
	assert.equal(png.readUInt32BE(20), 640);
	return png;
}

/** Produces the same native tool calls for Node, Go and Rust. */
async function provider(incoming, outgoing) {
	const edition = incoming.url?.split('/')[1];
	const session = sessions.get(edition);
	try {
		assert.ok(session);
		assert.equal(incoming.url, '/' + edition + '/v1/responses');
		assert.equal(incoming.headers.authorization, 'Bearer notes-computer-fixture-only');
		const chunks = [];
		let size = 0;
		for await (const chunk of incoming) {
			size += chunk.length;
			assert.ok(size < 2_000_000);
			chunks.push(chunk);
		}
		const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		assert.equal(request.model, session.model);
		const preview = session.mode === 'preview';
		assert.deepEqual(request.tools, [preview
			? { type: 'computer_use_preview', environment: 'browser', display_width: 900, display_height: 640 }
			: { type: 'computer' }]);
		const index = session.requests++;
		const last = preview ? 3 : 2;
		assert.ok(index < (session.success ? last + 1 : 2));
		const prior = index ? readScreenshot(request, index) : null;
		let output;
		if (index < last) {
			if (index) assert.ok(session.position, 'The first screenshot must come from the real Notes assistant.');
			const actions = index === 0 ? [{ type: 'screenshot' }] : [
				{ type: 'click', button: 'left', ...session.position },
				{ type: 'type', text: draft },
				...(session.mode === 'outside' ? [{ type: 'move', x: 900, y: 12 }] : []),
			];
			const pending = index === 1 && session.mode === 'review'
				? [{ id: 'review_fixture', code: 'sensitive_domain', message: 'The fixture requires explicit review.' }]
				: [];
			if (prior) session.before = prior;
			output = {
				type: 'computer_call', id: 'cu_notes_' + index, call_id: 'call_notes_' + index, status: 'completed',
				...(preview ? { action: index < 2 ? actions[0] : actions[1] } : { actions }),
				...(pending.length ? { pending_safety_checks: pending } : {}),
			};
		} else {
			assert.ok(!prior.equals(session.before), 'The new screenshot must observe the performed action.');
			assert.equal(session.value, draft, 'The real browser must contain the draft before model completion.');
			output = { type: 'message', id: 'msg_notes', role: 'assistant', status: 'completed',
				content: [{ type: 'output_text', text: answer, annotations: [] }] };
		}
		const response = { id: 'resp_notes_' + index, model: session.model, object: 'response', created_at: 1, status: 'completed',
			output: [output], usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 } };
		if (!request.stream) {
			outgoing.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
			return;
		}
		const events = [
			{ type: 'response.created', response: { ...response, output: [], usage: null, status: 'in_progress' } },
			{ type: 'response.output_item.added', output_index: 0, item: output },
			{ type: 'response.output_item.done', output_index: 0, item: output },
			{ type: 'response.completed', response },
		];
		outgoing.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map((event, sequence_number) =>
			`data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''));
	} catch (error) {
		if (session) session.failure = error;
		outgoing.writeHead(422, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Fixture rejected provider input.' } }));
	}
}

/** Builds and checks a fresh Notes web role and its normal framework browser agent. */
async function exercise(edition, endpoint, certificate, runNotesBrowserCheck) {
	const schema = 'notes_computer_' + randomBytes(6).toString('hex');
	const port = String(await availablePort());
	const backendPort = edition.name === 'typescript' ? String(await availablePort()) : port;
	const origin = 'http://127.0.0.1:' + port;
	const target = new URL(database);
	target.pathname = '/' + schema;
	const directory = resolve(root, edition.name);
	await mkdir(directory);
	const providerURL = endpoint + '/' + edition.name + '/v1';
	const env = {
		...process.env, NODE_ENV: 'development', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: backendPort, DB3_DEMO_PORT: port,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_CONNECTION: 'mariadb',
		DATABASE_URL: target.href, DB3_DEMO_DATABASE_URL: target.href,
		DB3_DATABASE_DSN: `${decodeURIComponent(target.username)}:${decodeURIComponent(target.password)}@tcp(127.0.0.1:${target.port || 3306})/${schema}?parseTime=true`,
		DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: resolve(directory, 'files'), DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_DEMO_AI_MODE: 'live', OPENAI_API_KEY: 'notes-computer-fixture-only', OPENAI_BASE_URL: providerURL, OPENAI_MODEL: model,
		DB3_AI_API_KEY: 'notes-computer-fixture-only', DB3_AI_BASE_URL: providerURL, DB3_AI_MODEL: model, DB3_AI_CA_FILE: certificate,
		OPENAI_AGENTS_TRACING_DISABLED: 'true', AI_PROVIDER_CHAIN: '', OPENROUTER_API_KEY: '', GROQ_API_KEY: '', DEEPSEEK_API_KEY: '', XAI_API_KEY: '',
		DB3_NOTES_ASSISTANT_PROVIDERS: '', DB3_NOTES_AI_CREDITS: '', DB3_NOTES_OUTPUT_BUDGET_TOKENS: '', DB3_NOTES_AI_ACCOUNT_ALLOWANCE: '',
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', QUEUE_REDIS_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_URL: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_WORKSPACE_SUMMARY: '',
		DB3_NOTES_MACHINE_GRANT_FILE: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '', GOOGLE_AUTH_CLIENT_ID: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
		STRIPE_SECRET_KEY: '', DB3_NOTES_STRIPE_API_KEY: '', DB3_NOTES_STRIPE_WEBHOOK_SECRET: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	await sql.query('CREATE DATABASE ' + schema);
	let stop;
	let stopVite;
	try {
		prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		stop = await start({ ...edition, env });
		if (edition.name === 'typescript') {
			const require = createRequire(resolve(edition.cwd, 'package.json'));
			const vite = resolve(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
			stopVite = await start({ name: 'Notes Vite', command: process.execPath, cwd: edition.cwd, ready: 'Local:', processGroup: true,
				args: [vite, '--configLoader', 'runner', '--port', port, '--strictPort'],
				env: { ...env, DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: backendPort } });
		}
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
			name: 'Browser operator', email: 'computer-operator@example.test', password: 'local-notes-computer-password',
		} });
		env.DB3_NOTES_BROWSER_OWNER = (await request(origin, '/api/me', 200, { cookie })).data.user.id;
		const title = 'Browser computer contract';
		const { data: { note } } = await request(origin, '/api/notes', 201, {
			method: 'POST', cookie, body: { title, body: 'This private disposable note belongs to the browser operator.' },
		});
		for (const mode of ['success', 'preview', 'review', 'outside']) {
			const selectedModel = mode === 'preview' ? 'computer-use-preview' : model;
			const success = mode === 'success' || mode === 'preview';
			const session = { mode, model: selectedModel, success, requests: 0, inspected: false };
			sessions.set(edition.name, session);
			const outcome = runNotesBrowserCheck({
				target: origin + '/notes/assistant.html?note=' + note.id, prompt, command: edition.agent, browser: browser.browser,
				env: { ...env, OPENAI_MODEL: selectedModel, DB3_AI_MODEL: selectedModel },
				/** Binds the disposable account only to the owned browser context. */
				async prepare(context) {
					const separator = cookie.indexOf('=');
					await context.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: origin,
						httpOnly: true, sameSite: 'Lax' }]);
				},
				/** Grounds the local provider's coordinates in the owned page before each actual screenshot. */
				async observe(page) {
					const input = page.getByLabel('Message', { exact: true });
					await input.waitFor({ timeout: 5_000 });
					await input.scrollIntoViewIfNeeded();
					const box = await input.boundingBox();
					assert.ok(box);
					session.position = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
					session.value = await input.inputValue();
				},
				/** Confirms the visible result independently of the simulated provider's assertion. */
				async inspect(page) {
					assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), success ? draft : '');
					assert.equal(await page.locator('#note-title').textContent(), title);
					assert.equal(new URL(page.url()).origin, origin);
					session.inspected = true;
				},
			});
			if (success) assert.equal(await outcome, answer);
			else await assert.rejects(outcome, /.+/);
			assert.ifError(session.failure);
			assert.equal(session.requests, mode === 'preview' ? 4 : success ? 3 : 2, mode);
			assert.ok(session.inspected, mode);
			const { data } = await request(origin, '/api/notes/' + note.id + '/conversation', 200, { cookie });
			assert.deepEqual(data.conversations, [], 'The model may enter a draft without sending it.');
		}
		if (edition.name === 'typescript') {
			const [rows] = await sql.query(`SELECT content_json AS item FROM ${schema}.ai_messages WHERE tool_name='computer'`);
			assert.ok(rows.length >= 3, 'TypeScript must retain compact browser receipts.');
			const receipts = rows.map(({ item }) => typeof item === 'string' || Buffer.isBuffer(item) ? JSON.parse(item) : item);
			assert.ok(receipts.some(item => item?.result?.screenshot === true), 'The browser outcome must retain a compact screenshot status.');
			const history = JSON.stringify(receipts);
			assert.ok(!history.includes('iVBORw0KGgo') && !history.includes(draft), 'Live browser inputs and rasters must stay out of the transcript.');
		}
		console.log(edition.name + ' Notes verified browser drafts with batched and preview actions and refused review or out-of-viewport input.');
	} finally {
		sessions.delete(edition.name);
		try { await stopVite?.(); }
		finally {
			try { if (stop) assert.equal((await stop()).code, 0); }
			finally { await sql.query('DROP DATABASE ' + schema); }
		}
	}
}

try {
	const key = resolve(root, 'provider.key');
	const certificate = resolve(root, 'provider.pem');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
		'-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', certificate],
	{ stdio: 'ignore', timeout: 15_000 });
	const plain = 'http://127.0.0.1:' + await listen(http(provider));
	const secure = 'https://127.0.0.1:' + await listen(https({ key: await readFile(key), cert: await readFile(certificate) }, provider));
	prepare('TypeScript Notes assistant assets', 'npm', ['run', 'build:notes-assistant'], starter);
	const binaries = notesFixtureBinaries(go, rust, root);
	sql = await createConnection({ host: database.hostname, port: Number(database.port || 3306),
		user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5_000 });
	const { openNotesCheckBrowser, runNotesBrowserCheck } = await import(pathToFileURL(resolve(starter, 'scripts/browser-check.ts')).href);
	browser = await openNotesCheckBrowser();
	for (const web of notesWebRoles(go, rust, binaries)) {
		const name = web.name.toLowerCase();
		const agent = name === 'typescript' ? undefined : [web.command, 'notes:browser-check'];
		await verifyCompatibilityCase('ai.browser-computer.v1', web.name,
			() => exercise({ ...web, name, agent }, name === 'go' ? secure : plain, certificate, runNotesBrowserCheck));
	}
} finally {
	try { await browser?.close(); }
	finally {
		try { await sql?.end(); }
		finally {
			try { await Promise.all(servers.map(server => new Promise(closed => { server.close(closed); server.closeAllConnections(); }))); }
			finally { await rm(root, { recursive: true, force: true }); }
		}
	}
}
