import assert from 'node:assert/strict';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, bounded, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const fixture = JSON.parse(await readFile(new URL('fixtures/notes-logging-v1.json', import.meta.url), 'utf8'));
const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};
const notesTables = { TypeScript: 'notes', Go: 'db3_go_notes', Rust: 'demo_notes' };

/** Collects complete log events and simulates an unavailable intake for one source. */
async function openIntake() {
	const events = [];
	const rejected = Promise.withResolvers();
	const server = createServer(async (request, response) => {
		try {
			assert.equal(request.method, 'POST');
			assert.equal(request.url, '/api/events');
			const pieces = [];
			for await (const part of request) pieces.push(part);
			const payload = JSON.parse(Buffer.concat(pieces));
			assert.ok(Array.isArray(payload.events) && payload.events.length <= 25);
			if (payload.events.some(event => event.source === fixture.unavailableSource)) {
				response.writeHead(503).end();
				rejected.resolve();
				return;
			}
			events.push(...payload.events);
			response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
		} catch {
			response.writeHead(400).end();
		}
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		events,
		rejected: rejected.promise,
		url: 'http://127.0.0.1:' + server.address().port + '/api/events',
		/** Releases only the test's own event listener and connections. */
		close() {
			return new Promise((accept, reject) => {
				server.close(error => error ? reject(error) : accept());
				server.closeAllConnections();
			});
		},
	};
}

/** Selects canonical records from a console stream that can also include startup banners. */
function records(text) {
	return text.split(/\r?\n/).flatMap(line => {
		try {
			const value = JSON.parse(line);
			return value && typeof value === 'object' && typeof value.msg === 'string' ? [value] : [];
		} catch {
			return [];
		}
	});
}

/** Verifies identity, severity, time and request correlation on one destination. */
function assertRecords(logs) {
	const { messages, ordinaryHeader } = fixture;
	const welcome = logs.find(log => log.msg === messages.incoming && log.req?.url === '/api/register');
	assert.ok(welcome?.reqId, 'Request arrival must carry a correlation ID.');
	assert.ok(welcome.pid > 0 && Number.isSafeInteger(welcome.time));
	assert.equal(welcome.level, 30);
	assert.equal(welcome.environment, 'development');
	const exchange = logs.find(log => log.msg === messages.exchange && log.reqId === welcome.reqId);
	assert.equal(exchange?.httpExchange?.request?.body?.kind, 'json');
	assert.equal(exchange.httpExchange.request.body.value.email, fixture.owner.email);
	assert.equal(exchange.httpExchange.response.statusCode, 201);
	assert.ok(logs.some(log => log.msg === messages.completed && log.reqId === welcome.reqId &&
		log.res?.statusCode === 201 && Number.isFinite(log.responseTime)));
	const session = logs.find(log => log.msg === messages.exchange &&
		log.httpExchange?.request?.headers?.['x-fixture-trace'] === ordinaryHeader);
	assert.equal(session?.httpExchange?.request?.method, 'GET');
	assert.equal(session.httpExchange.response.statusCode, 200);
	const excluded = logs.find(log => log.msg === messages.incoming &&
		log.req?.url === '/api/account/two-factor/confirm');
	assert.ok(excluded?.reqId);
	assert.ok(!logs.some(log => log.reqId === excluded.reqId && log.msg === messages.exchange));
	return { registration: welcome.reqId, session: session.reqId };
}

/** Checks the route's whole-body policy at all three configured log destinations. */
async function verifySecretInput({ edition, settings, origin, file, intake, launch }) {
	prepare(edition.name + ' Notes workspace feature', edition.command,
		[...edition.prefix, 'apps:install', 'workspace_notes'], edition.cwd,
		{ ...settings, PLATFORM_LOG_LEVEL: 'silent', PLATFORM_LOG_DEVTOOLS: '0' });
	const privateOrigin = `http://web.db3-01m9zhszvkr25sy2q6bxx99me5.svc.cluster.local:${new URL(origin).port}`;
	const modes = [
		{ environment: 'production', appOrigin: privateOrigin, secret: 'fixture retained project plan draft' },
		{ environment: 'development', appOrigin: origin, secret: 'fixture private report text' },
	];
	const ordinary = 'fixture visible note text';
	let cookie;
	let memo;
	for (const { environment, appOrigin, secret } of modes) {
		const source = fixture.recordSource + '-secret-' + environment;
		const stdout = await launch({
			NODE_ENV: environment, APP_ORIGIN: appOrigin, PLATFORM_LOG_LEVEL: 'info', PLATFORM_LOG_FORMAT: 'json',
			PLATFORM_LOG_SOURCE: source, PLATFORM_LOG_DEVTOOLS: '1',
		}, async () => {
			if (!cookie) {
				({ cookie } = await request(origin, '/api/register', 201, {
					method: 'POST', body: fixture.owner, requestOrigin: appOrigin,
				}));
				const { data } = await request(origin, '/api/note-workspaces', 201, {
					method: 'POST', cookie, requestOrigin: appOrigin, body: { name: 'Private log fixture' },
				});
				const id = data.workspace.id;
				await request(origin, `/api/note-workspaces/${id}/plugin`, 200, {
					method: 'PUT', cookie, requestOrigin: appOrigin, body: { active: true },
				});
				memo = `/api/apps/workspace_notes/workspaces/${id}/memo`;
			}
			const saved = await request(origin, memo, 200, {
				method: 'PUT', cookie, requestOrigin: appOrigin, body: { text: secret },
			});
			assert.deepEqual(saved.data, { text: secret });
			await request(origin, '/api/notes', 201, {
				method: 'POST', cookie, requestOrigin: appOrigin, body: { title: 'Logging control', body: ordinary },
			});
		});
		const destinationRecords = [
			records(await readFile(file, 'utf8')), records(stdout),
			intake.events.filter(event => event.type === 'log'),
		];
		for (const [index, entries] of destinationRecords.entries()) {
			const logs = entries.filter(log => log.source === source);
			const arrival = logs.find(log => log.req?.url === memo && log.req?.method === 'PUT');
			assert.ok(arrival?.reqId, edition.name + ' missing private request correlation at destination ' + index);
			const completion = logs.find(log => log.reqId === arrival.reqId && log.res?.statusCode === 200);
			assert.ok(completion, edition.name + ' missing private request status at destination ' + index);
			const preview = logs.find(log => log.reqId === arrival.reqId && (log.httpExchange || log.requestBody));
			if (environment === 'production') {
				assert.deepEqual(preview?.requestBody, { kind: 'hidden', note: 'This route marks its input secret.' },
					edition.name + ' missing hidden input marker at destination ' + index);
				assert.equal(preview.httpExchange, undefined);
			} else {
				assert.equal(preview, undefined, 'The memo response echoes the private value in development.');
			}
			assert.ok(!JSON.stringify(logs).includes(secret), edition.name + ' exposed the private memo at destination ' + index);
			assert.ok(logs.some(log =>
				(log.httpExchange?.request?.body ?? log.requestBody)?.value?.body === ordinary),
			edition.name + ' ordinary body capture changed at destination ' + index);
		}
	}
	console.log(edition.name + ' Notes hid whole private request bodies in console, file and Devtools logs.');
}

/** Starts a disposable edition with the same file, console and Devtools settings. */
export async function verifyNotesLogging({ admin, schema, edition, env, root }, { secretInput = false, destinations = false } = {}) {
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const folder = resolve(root, schema);
	const file = resolve(folder, 'operator', 'requests.jsonl');
	const intake = await openIntake();
	const settings = {
		...env, HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin, DB3_DEMO_PORT: String(port),
		DB3_DEMO_DATA_ROOT: folder, DB3_NOTES_FILES: resolve(folder, 'files'), DB3_DEMO_AI_MODE: 'simulated',
		DB3_NOTES_HTTP_ERROR_BOUNDARY: '1', DB3_STORAGE_DISKS: '', DB3_NOTES_DISK: '',
		QUEUE_WORKER: 'false', PLATFORM_QUERY_MONITOR: 'off', PLATFORM_LOG_FILE: file,
		PLATFORM_DEVTOOLS_EVENTS_URL: intake.url,
	};
	/** Runs a normal Notes web role until its ordered logger shutdown completes. */
	async function launch(overrides, run) {
		let console = '';
		const stop = await start({ ...edition, ...roles[edition.name], env: { ...settings, ...overrides },
			onOutput(chunk) { console = (console + chunk).slice(-220_000); },
		});
		try {
			await run();
		} finally {
			assert.equal((await stop()).code, 0, console.slice(-3000));
		}
		return console;
	}
	try {
		if (secretInput) {
			return await verifySecretInput({ edition, settings, origin, file, intake, launch });
		}
		if (destinations) {
			return await verifySelectedDestinations({ admin, schema, edition, origin, folder, file, intake, launch, settings });
		}
		let cookie;
		let noteId;
		const stdout = await launch({
			NODE_ENV: 'development', PLATFORM_LOG_LEVEL: 'info', PLATFORM_LOG_FORMAT: 'json',
			PLATFORM_LOG_SOURCE: fixture.recordSource, PLATFORM_LOG_DEVTOOLS: '1',
		}, async () => {
			({ cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: fixture.owner }));
			const session = await fetch(origin + '/api/me', {
				headers: { cookie, 'x-fixture-trace': fixture.ordinaryHeader },
				signal: AbortSignal.timeout(12_000),
			});
			assert.equal(session.status, 200);
			await session.json();
			const excluded = await fetch(origin + '/api/account/two-factor/confirm', {
				method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
				body: JSON.stringify({ code: fixture.privateCode }), signal: AbortSignal.timeout(12_000),
			});
			assert.ok(excluded.status >= 400 && excluded.status < 500);
			await excluded.arrayBuffer();
			const { data } = await request(origin, '/api/notes', 201, { method: 'POST', cookie,
				body: { title: 'Operational logging fixture', body: 'One saved note.' },
			});
			noteId = data.note.id;
		});
		const initial = await readFile(file, 'utf8');
		const selected = text => records(text).filter(log => log.source === fixture.recordSource);
		const fromFile = assertRecords(selected(initial));
		assert.deepEqual(assertRecords(selected(stdout)), fromFile);
		const events = intake.events.filter(event => event.type === 'log' && event.source === fixture.recordSource);
		const registration = events.find(event => event.reqId === fromFile.registration && event.message === fixture.messages.exchange);
		assert.ok(registration?.id && Number.isFinite(Date.parse(registration.timestamp)));
		assert.equal(registration.numericLevel, 30);
		assert.equal(registration.level, 'info');
		assert.ok(events.some(event => event.reqId === fromFile.session && event.message === fixture.messages.completed));
		for (const output of [initial, stdout, JSON.stringify(events)]) {
			for (const secret of [fixture.owner.password, fixture.privateCode, cookie.split('=')[1]]) {
				assert.ok(!output.includes(secret), edition.name + ' retained a secret in logs.');
			}
		}

		let reference;
		const pretty = await launch({
			NODE_ENV: 'development', PLATFORM_LOG_LEVEL: 'error', PLATFORM_LOG_FORMAT: 'pretty',
			PLATFORM_LOG_SOURCE: fixture.errorSource, PLATFORM_LOG_DEVTOOLS: '0',
		}, async () => {
			await request(origin, '/health', 200);
			const table = notesTables[edition.name];
			await admin.query('ALTER TABLE ??.?? RENAME COLUMN body TO fixture_body', [schema, table]);
			try {
				const { data } = await request(origin, '/api/notes/' + noteId, 500, { cookie });
				reference = data.reference;
				assert.ok(reference);
			} finally {
				await admin.query('ALTER TABLE ??.?? RENAME COLUMN fixture_body TO body', [schema, table]);
			}
		});
		const appended = await readFile(file, 'utf8');
		assert.ok(appended.startsWith(initial), 'Restart must append instead of truncating logs.');
		const error = records(appended).filter(log => log.source === fixture.errorSource);
		assert.equal(error.length, 1);
		assert.equal(error[0].level, 50);
		assert.equal(error[0].msg, fixture.messages.error);
		assert.equal(error[0].reference, reference);
		assert.ok(error[0].reqId);
		assert.ok(pretty.includes(fixture.messages.error));
		assert.ok(!records(pretty).some(log => log.source === fixture.errorSource));
		assert.ok(!intake.events.some(event => event.source === fixture.errorSource));

		const silentFile = resolve(folder, 'silent.jsonl');
		const quiet = await launch({
			NODE_ENV: 'test', PLATFORM_LOG_LEVEL: 'silent', PLATFORM_LOG_FORMAT: 'json',
			PLATFORM_LOG_SOURCE: fixture.silentSource, PLATFORM_LOG_FILE: silentFile, PLATFORM_LOG_DEVTOOLS: '1',
		}, () => request(origin, '/health', 200));
		assert.ok(!records(quiet).some(log => log.source === fixture.silentSource));
		await assert.rejects(readFile(silentFile), { code: 'ENOENT' });
		assert.ok(!intake.events.some(event => event.source === fixture.silentSource));

		const unavailable = await launch({
			NODE_ENV: 'development', PLATFORM_LOG_LEVEL: 'info', PLATFORM_LOG_FORMAT: 'json',
			PLATFORM_LOG_SOURCE: fixture.unavailableSource, PLATFORM_LOG_DEVTOOLS: '1',
		}, async () => {
			await request(origin, '/api/me', 200, { cookie });
			await bounded(intake.rejected, 4000, 'Devtools unavailable response');
			await request(origin, '/api/me', 200, { cookie });
		});
		/** Selects completed request IDs for the unavailable intake run. */
		const completed = output => records(output)
			.filter(log => log.source === fixture.unavailableSource && log.msg === fixture.messages.completed)
			.map(log => log.reqId);
		const localRequests = completed(unavailable);
		assert.equal(localRequests.length, 2);
		assert.equal(new Set(localRequests).size, 2);
		assert.deepEqual(completed(await readFile(file, 'utf8')), localRequests);
		console.log(edition.name + ' Notes used correlated, redacted logs and kept local delivery available during a Devtools outage.');
	} finally {
		await intake.close();
	}
}

/** Verifies destination replacement, independent severity, redaction and operator mail after shutdown. */
async function verifySelectedDestinations({ admin, schema, edition, origin, folder, file, intake, launch, settings }) {
	const directory = resolve(folder, 'selected');
	const outbox = resolve(folder, 'operator-mail');
	await mkdir(outbox, { recursive: true, mode: 0o700 });
	// Mail delivery installs its own migrations when the local outbox is enabled.
	prepare(edition.name + ' notification migration', edition.command, [...edition.prefix, edition.migrate],
		edition.cwd, { ...settings, NODE_ENV: 'development', DB3_NOTES_NOTIFICATION_OUTBOX: outbox,
			PLATFORM_LOG_LEVEL: 'silent', PLATFORM_LOG_DEVTOOLS: '0' });
	const source = 'notes-configured-log-fixture';
	let cookie;
	let reference;
	const stdout = await launch({
		NODE_ENV: 'development', PLATFORM_LOG_SOURCE: source, PLATFORM_LOG_LEVEL: 'info',
		PLATFORM_LOG_FORMAT: 'json', PLATFORM_LOG_DEVTOOLS: '1',
		DB3_NOTES_LOG_DIRECTORY: directory, DB3_NOTES_NOTIFICATION_OUTBOX: outbox,
	}, async () => {
		({ cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: fixture.owner }));
		const { data } = await request(origin, '/api/notes', 201, {
			method: 'POST', cookie, body: { title: 'Logging destination fixture', body: 'Saved note.' },
		});
		const table = notesTables[edition.name];
		await admin.query('ALTER TABLE ??.?? RENAME COLUMN body TO fixture_body', [schema, table]);
		try {
			const result = await request(origin, '/api/notes/' + data.note.id, 500, { cookie });
			reference = result.data.reference;
			assert.ok(reference);
		} finally {
			await admin.query('ALTER TABLE ??.?? RENAME COLUMN fixture_body TO body', [schema, table]);
		}
	});
	const application = await readFile(resolve(directory, 'application.jsonl'), 'utf8');
	const journal = await readFile(resolve(directory, 'incidents.jsonl'), 'utf8');
	const selected = output => records(output).filter(record => record.source === source);
	const saved = selected(application);
	const consoleRecords = selected(stdout);
	assert.ok(saved.some(record => record.level === 30 && record.req?.url === '/api/register'));
	assert.deepEqual(selected(journal), saved, 'The custom journal missed sanitized records.');
	assert.deepEqual(consoleRecords, saved.filter(record => record.level >= 40));
	assert.ok(consoleRecords.some(record => record.msg === fixture.messages.error && record.reference === reference && record.reqId));
	await assert.rejects(readFile(file), { code: 'ENOENT' });
	assert.ok(!intake.events.some(event => event.source === source), 'The explicit list must replace environment destinations.');
	const deliveries = (await readdir(outbox)).filter(name => name.endsWith('.json'));
	assert.equal(deliveries.length, 1, 'Expected one operator email for the failure. Error records: ' +
		JSON.stringify(consoleRecords.filter(record => record.level >= 50).map(record => record.msg)));
	const email = JSON.parse(await readFile(resolve(outbox, deliveries[0]), 'utf8'));
	assert.deepEqual(email.to, ['operator@example.test']);
	assert.match(email.subject, /^Notes incident: /);
	assert.ok(email.text.includes(reference));
	assert.match(email.html, /^<pre /);
	for (const output of [stdout, application, journal, JSON.stringify(email)]) {
		assert.ok(!output.includes(fixture.owner.password));
		assert.ok(!output.includes(cookie.split('=')[1]));
	}
	console.log(edition.name + ' Notes applied explicit logging destinations and delivered one redacted operator email.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const roots = process.argv.slice(2);
	const secretInput = roots.at(-1) === '--secret-input';
	const destinations = roots.at(-1) === '--destinations';
	if (secretInput || destinations) roots.pop();
	assert.ok(roots.length === 2 || roots.length === 3, 'Use test-notes-logging.mjs [CLOUD_CHECKOUT] GO_CHECKOUT RUST_CHECKOUT [--secret-input|--destinations]');
	const [go, rust] = roots.slice(-2);
	const id = secretInput ? 'cloud.secret-request-logging.v1'
		: destinations ? 'cloud.log-destinations.v1' : 'cloud.application-logging.v1';
	await withNotesDatabase(go, rust, context =>
		verifyCompatibilityCase(id, context.edition.name, () => verifyNotesLogging(context, { secretInput, destinations })));
}
