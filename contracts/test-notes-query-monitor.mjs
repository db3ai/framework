import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, bounded, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && !rest.length, 'Use test-notes-query-monitor.mjs GO_CHECKOUT RUST_CHECKOUT');

const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', table: 'notes' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at', table: 'db3_go_notes' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at', table: 'demo_notes' },
};
const fastTitle = 'Query monitor explicit binding';
const slowTitle = 'Query monitor hidden binding';
const refusedTitle = 'Query monitor hidden failure';
const slowMS = 150;

/** Receives ordered POST batches on loopback instead of a live Devtools service. */
async function serveQueryEvents() {
	const events = [];
	const received = new EventEmitter();
	let failure;
	const server = createServer(async (incoming, reply) => {
		try {
			assert.equal(incoming.method, 'POST');
			assert.equal(incoming.url, '/api/events');
			assert.match(incoming.headers['content-type'], /^application\/json\b/);
			const chunks = [];
			for await (const chunk of incoming) chunks.push(chunk);
			const batch = JSON.parse(Buffer.concat(chunks).toString());
			assert.ok(Array.isArray(batch.events) && batch.events.length > 0 && batch.events.length <= 25);
			for (const event of batch.events) {
				if (event.type === 'db.query') events.push(event);
			}
			reply.writeHead(204).end();
			received.emit('batch');
		} catch (error) {
			failure ??= error;
			reply.writeHead(400).end();
			received.emit('batch');
		}
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		events, url: 'http://127.0.0.1:' + server.address().port + '/api/events',
		/** Resolves from an accepted batch, including any event delivered before the waiter started. */
		async wait(predicate) {
			const abort = new AbortController();
			const result = (async () => {
				for (;;) {
					if (failure) throw failure;
					const event = events.find(predicate);
					if (event) return event;
					await once(received, 'batch', { signal: abort.signal });
				}
			})();
			try { return await bounded(result, 10_000, 'Notes query event delivery'); } finally { abort.abort(); }
		},
		/** Closes only the fixture's listener and checks its transport assertions. */
		async stop() {
			const closed = new Promise((accept, reject) => server.close(error => error ? reject(error) : accept()));
			server.closeAllConnections();
			await closed;
			if (failure) throw failure;
		},
	};
}

/** Checks the event shared by prepared Notes updates and the original SQL monitors. */
function checkQuery(event, source, table, status) {
	assert.equal(event.type, 'db.query');
	assert.equal(event.status, status);
	assert.equal(event.source, source);
	assert.equal(event.category, 'notes');
	assert.equal(typeof event.id, 'string');
	assert.ok(event.id.length > 0);
	assert.ok(Number.isFinite(Date.parse(event.timestamp)));
	assert.ok(Number.isFinite(event.durationMs) && event.durationMs >= 0);
	assert.ok(event.sql.includes(table) && event.sql.includes('?'));
}

/** Verifies query monitoring through the normal authenticated Notes API in one edition. */
async function exercise({ admin, schema, edition, env }) {
	const role = roles[edition.name];
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const sink = await serveQueryEvents();
	const source = 'notes-monitor-' + edition.name;
	/** Launches the real Notes web role with one isolated event source. */
	function launch(mode) {
		return start({ ...edition, ...role, env: { ...env, APP_ORIGIN: origin, PORT: String(port), HOST: '127.0.0.1',
			DB3_DEMO_PORT: String(port), PLATFORM_QUERY_MONITOR: mode, PLATFORM_QUERY_MONITOR_SOURCE: source + '-' + mode,
			PLATFORM_QUERY_MONITOR_SLOW_MS: mode === 'slow' ? String(slowMS) : '0',
			PLATFORM_QUERY_MONITOR_BINDINGS: mode === 'full' ? 'true' : 'false',
			PLATFORM_DEVTOOLS_EVENTS_URL: sink.url, PLATFORM_LOG_DEVTOOLS: 'off' } });
	}
	/** Selects the modeled Notes UPDATE rather than session or framework bookkeeping SQL. */
	const update = mode => event => event.source === source + '-' + mode &&
		event.category === 'notes' && /^update\s/i.test(event.sql) && event.sql.includes(role.table);
	let stop;
	try {
		stop = await launch('slow');
		const { cookie } = await request(origin, '/api/register', 201, {
			method: 'POST', body: { name: 'Query monitor fixture', email: 'query-monitor@example.test', password: 'Monitor fixture password 1!' },
		});
		const { data: { note } } = await request(origin, '/api/notes', 201, {
			method: 'POST', cookie, body: { title: 'Query monitor test note', body: 'A saved note for the database query.' },
		});
		const path = '/api/notes/' + note.id;
		await admin.query(
			"CREATE TRIGGER ??.delay_notes_update BEFORE UPDATE ON ??.?? FOR EACH ROW BEGIN "
			+ "DO SLEEP(0.22); IF NEW.title=? THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT=?; END IF; END",
			[schema, schema, role.table, refusedTitle, refusedTitle],
		);
		try {
			await request(origin, path, 200, { method: 'PATCH', cookie, body: { title: slowTitle } });
			const completed = await sink.wait(event => update('slow')(event) && event.status === 'ok');
			checkQuery(completed, source + '-slow', role.table, 'ok');
			assert.ok(completed.durationMs >= slowMS);
			assert.equal(completed.bindings, undefined);
			assert.ok(!JSON.stringify(completed).includes(slowTitle));

			await request(origin, path, 500, { method: 'PATCH', cookie, body: { title: refusedTitle } });
			const failed = await sink.wait(event => update('slow')(event) && event.status === 'error');
			checkQuery(failed, source + '-slow', role.table, 'error');
			assert.ok(failed.durationMs >= slowMS && failed.errorMessage);
			assert.notEqual(failed.id, completed.id);
			assert.equal(failed.bindings, undefined);
			assert.ok(!JSON.stringify(failed).includes(refusedTitle));
			for (const event of sink.events.filter(event => event.source === source + '-slow')) {
				assert.ok(event.durationMs >= slowMS, edition.name + ' forwarded a query below the threshold');
			}
		} finally {
			await admin.query('DROP TRIGGER ??.delay_notes_update', [schema]);
		}
		assert.equal((await stop()).code, 0);
		stop = await launch('full');
		await request(origin, path, 200, { method: 'PATCH', cookie, body: { title: fastTitle } });
		const diagnostic = await sink.wait(event => update('full')(event) && event.status === 'ok');
		checkQuery(diagnostic, source + '-full', role.table, 'ok');
		assert.ok(Array.isArray(diagnostic.bindings) && diagnostic.bindings.includes(fastTitle));
		console.log(edition.name + ' Notes verified scoped slow and failed queries, hidden bindings and opt-in tracing.');
	} finally {
		try { if (stop) assert.equal((await stop()).code, 0); } finally { await sink.stop(); }
	}
}

await withNotesDatabase(go, rust, context => verifyCompatibilityCase('data.notes-query-monitor.v1',
	context.edition.name, () => exercise(context)));
