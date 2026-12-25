import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, browserOption, check] = process.argv.slice(2);
assert.ok(go && rust && browserOption === '--browser' && (!check || check === '--run-history'),
	'Pass both native Notes projects and --browser, with optional --run-history.');
const runHistory = check === '--run-history';
const caseID = runHistory ? 'workflows.notes-designer-runs.v1' : 'workflows.notes-designer-authoring.v1';
const collection = '/api/workflow-designer/flows';
const runs = '/api/workflow-designer/runs';
const pagePath = '/notes/workflows';
const password = 'disposable-notes-workflow-designer-password';
const fixture = {
	schemaVersion: 2,
	id: '01JD7V0Q8M4V7K9R2S6T3W5X1Y',
	name: 'designer-notes',
	title: 'Notes source workflow',
	inputs: { body: { type: 'string', required: true } },
	outputs: { saved: { type: 'string', value: '{{record.saved}}' } },
	triggers: { entry: { type: 'trigger.form', config: { title: 'Notes form before edit' } } },
	steps: {
		normalise: { type: 'notes.normalise', config: { body: '{{input.body}}' } },
		record: { type: 'notes.record', config: { label: '{{normalise.body}}' } },
	},
	edges: [['input', 'normalise'], ['normalise', 'record']],
	layout: { normalise: [240, 80], record: [480, 80] },
};
const routes = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Creates an ordinary Notes identity and retains only the disposable session cookie. */
async function register(origin, name) {
	const { cookie } = await request(origin, '/api/register', 201, {
		method: 'POST', body: { name, email: `${name}@example.test`, password },
	});
	assert.ok(cookie);
	return cookie;
}

/** Navigates the owned browser session using the same private session issued by Notes. */
async function openEditor(context, page, origin, cookie) {
	const separator = cookie.indexOf('=');
	await context.clearCookies();
	await context.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: origin,
		httpOnly: true, sameSite: 'Lax' }]);
	const response = await page.goto(origin + pagePath, { waitUntil: 'domcontentloaded' });
	assert.equal(response.status(), 200);
	assert.equal(response.headers()['cache-control'], 'private, no-store', 'The editor page must remain private.');
	await page.getByRole('heading', { level: 1, name: fixture.title, exact: true }).waitFor();
	assert.equal(await page.locator('.fe-lib').getByRole('button', { name: /Normalise note/ }).count(), 1);
	await page.locator('[data-step="input"]').click();
	await page.getByLabel('Title', { exact: true }).waitFor();
}

/** Saves through the existing FlowEditor component and returns its actual server response. */
async function browserSave(page, sourceID, status) {
	const [response] = await Promise.all([
		page.waitForResponse(response => response.url().endsWith(`${collection}/${sourceID}`) && response.request().method() === 'PUT'),
		page.getByRole('button', { name: 'Save', exact: true }).click(),
	]);
	const data = await response.json();
	assert.equal(response.status(), status, JSON.stringify(data));
	return data;
}

/** Starts a run or replay through a named control in the shared designer. */
async function browserAdmission(page, label, path) {
	const [response] = await Promise.all([
		page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === 'POST'),
		page.getByRole('button', { name: label, exact: true }).click(),
	]);
	const data = await response.json();
	assert.equal(response.status(), 202, JSON.stringify(data));
	return data.run;
}

/** Lets separate one-shot workers take the fixture's two deliveries from MariaDB. */
async function completeBrowserRun(edition, env, origin, owner, page, id, body, saved) {
	const prefix = edition.name === 'TypeScript' ? ['--import', 'tsx', 'server/queue.ts'] : edition.prefix;
	const queue = edition.name === 'TypeScript' ? 'flows' : 'notes-workflows';
	for (let step = 0; step < 2; step++) {
		prepare(`${edition.name} work on ${id}`, edition.command, [...prefix, 'queue:work', '--once', `--queue=${queue}`], edition.cwd, env);
	}
	await page.getByRole('button', { name: 'Refresh runs', exact: true }).click();
	await page.getByText(new RegExp(`Run ${id.slice(0, 10)}.*completed`)).waitFor();
	const { data } = await request(origin, `${runs}/${id}`, 200, { cookie: owner });
	assert.equal(data.run.status, 'completed');
	assert.equal(data.run.output.saved, saved);
	assert.ok(Number.isFinite(Date.parse(data.run.startedAt)) && Number.isFinite(Date.parse(data.run.completedAt)));
	assert.deepEqual(data.steps.map(step => [step.blockId, step.sequence, step.attempt, step.status]), [
		['normalise', 0, 1, 'completed'], ['record', 1, 1, 'completed'],
	]);
	assert.equal(data.steps[0].input.body, body);
	assert.equal(data.steps[0].output.body, body.trim());
	assert.ok(data.steps.every(step => step.queueJobId && step.startedAt && step.completedAt));
	assert.deepEqual(data.events.map(event => event.sequence), data.events.map((_, index) => index));
	assert.deepEqual(data.events.map(event => event.type === 'run.replayed' ? null : event.type).filter(Boolean), [
		'run.created', 'step.queued', 'run.started', 'step.started', 'step.completed',
		'step.queued', 'step.started', 'step.completed', 'run.completed',
	]);
	assert.equal(data.events.find(event => event.type === 'step.started').stepRun, data.steps[0].id);
	return data;
}

/** Verifies recorded runs, source changes, both replay modes and authorization over the same real UI. */
async function verifyRunHistory({ edition, env, origin, owner, other, page, accepted, sourcePath }) {
	const flowRuns = `${collection}/${fixture.id}/runs`;
	await request(origin, flowRuns, 401);
	await request(origin, flowRuns, 403, { cookie: other });
	await request(origin, flowRuns, 403, { cookie: owner, method: 'POST', requestOrigin: 'http://127.0.0.1:1', body: { input: { body: 'outside' } } });
	await request(origin, flowRuns, 422, { cookie: owner, method: 'POST', body: { input: {} } });
	const body = '  keep 100%_note  ';
	await page.getByRole('button', { name: 'Test run', exact: true }).click();
	await page.getByLabel(/^body\b/).fill(body);
	const started = await browserAdmission(page, 'Start run', flowRuns);
	assert.equal(started.status, 'queued');
	assert.equal(started.definitionRevision, accepted.revision);
	assert.deepEqual(started.definitionSnapshot, accepted.definition);
	await request(origin, `${runs}/${started.id}`, 403, { cookie: other });
	await request(origin, `${runs}/${started.id}/replay`, 403, {
		cookie: owner, method: 'POST', requestOrigin: 'http://127.0.0.1:1', body: { definition: 'original' },
	});
	const first = await completeBrowserRun(edition, env, origin, owner, page, started.id, body, body.trim());
	await page.getByText('Timeline', { exact: true }).click();
	await page.getByText('Run completed.', { exact: true }).waitFor();
	const literal = new URLSearchParams({ search: '%_', status: 'completed', page: '1', perPage: '1' });
	const pageOfRuns = (await request(origin, `${flowRuns}?${literal}`, 200, { cookie: owner })).data;
	assert.equal(pageOfRuns.total, 1);
	assert.deepEqual(pageOfRuns.runs.map(run => run.id), [started.id]);
	literal.set('page', '2');
	assert.deepEqual((await request(origin, `${flowRuns}?${literal}`, 200, { cookie: owner })).data, { runs: [], total: 1 });
	await request(origin, `${flowRuns}?status=unknown`, 400, { cookie: owner });

	const newer = structuredClone(accepted.definition);
	newer.title = 'Current Notes workflow';
	newer.steps.record.title = 'Latest record label';
	newer.steps.record.config.label = 'Latest {{normalise.body}}';
	const { data: latest } = await request(origin, `${collection}/${fixture.id}`, 200, {
		cookie: owner, method: 'PUT', body: { definition: newer, expectedRevision: accepted.revision },
	});
	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.getByRole('heading', { level: 1, name: newer.title, exact: true }).waitFor();
	await page.getByRole('button', { name: 'Runs', exact: true }).click();
	const originalRow = page.locator('.fe-runs .list button').filter({ hasText: started.id.slice(0, 10) });
	await originalRow.click();
	await page.getByText(new RegExp(`Run ${started.id.slice(0, 10)}.*completed`)).waitFor();
	await page.locator('[data-step="record"]').getByText('Record note result', { exact: true }).waitFor();
	const replayPath = `${runs}/${started.id}/replay`;
	const originalReplay = await browserAdmission(page, 'Replay original', replayPath);
	const original = await completeBrowserRun(edition, env, origin, owner, page, originalReplay.id, body, body.trim());
	assert.equal(original.run.replayOf, started.id);
	assert.equal(original.run.replayDefinition, 'original');
	assert.equal(original.run.definitionRevision, first.run.definitionRevision);
	assert.deepEqual(original.run.definitionSnapshot, first.run.definitionSnapshot);
	assert.equal(original.events[1].type, 'run.replayed');
	assert.deepEqual(original.events[1].data, { replayOfRunId: started.id });
	await originalRow.click();
	await page.getByText(new RegExp(`Run ${started.id.slice(0, 10)}.*completed`)).waitFor();
	const latestReplay = await browserAdmission(page, 'Replay latest', replayPath);
	const replay = await completeBrowserRun(edition, env, origin, owner, page, latestReplay.id, body, 'Latest ' + body.trim());
	assert.equal(replay.run.replayOf, started.id);
	assert.equal(replay.run.replayDefinition, 'latest');
	assert.equal(replay.run.definitionRevision, latest.revision);
	assert.deepEqual(replay.run.definitionSnapshot, latest.definition);
	await page.locator('[data-step="record"]').getByText('Latest record label', { exact: true }).waitFor();

	await rename(sourcePath, sourcePath + '.withdrawn');
	await request(origin, replayPath, 404, { cookie: owner, method: 'POST', body: { definition: 'latest' } });
	const stillArchived = (await request(origin, `${runs}/${started.id}`, 200, { cookie: owner })).data;
	assert.deepEqual(stillArchived, first);
	const fromArchive = (await request(origin, replayPath, 202, { cookie: owner, method: 'POST', body: { definition: 'original' } })).data.run;
	assert.equal(fromArchive.definitionRevision, accepted.revision);
	assert.equal(fromArchive.replayOf, started.id);
}

/** Exercises authorized editing, concurrent revisions and the live Notes catalogue. */
async function verifyEdition(resources, browser, page) {
	const { edition, root, schema, admin } = resources;
	const dir = join(root, schema);
	const directory = join(dir, 'flows');
	const sourcePath = join(directory, 'catalogue-entry.flow.json');
	await mkdir(join(directory, 'nested'), { recursive: true });
	await writeFile(sourcePath, JSON.stringify(fixture));
	await writeFile(join(directory, 'nested/ignored.flow.json'), 'An unrelated nested source.');
	const port = await availablePort();
	const origin = `http://127.0.0.1:${port}`;
	const env = {
		...resources.env, APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port), DB3_DEMO_PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		DB3_DEMO_DATA_ROOT: dir, DB3_NOTES_FILES: join(dir, 'files'),
		DB3_DEMO_AI_MODE: 'simulated', QUEUE_WORKER: 'false', DB3_QUEUES: '',
		DB3_NOTES_FLOW_FILE: directory, DB3_NOTES_WORKFLOW_WEBHOOKS: '1', APPS_MANAGE_ONLINE: '',
		APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '',
	};
	const role = routes[edition.name];
	prepare(edition.name + ' workflow editor migration', edition.command, [...edition.prefix, edition.migrate], edition.cwd, env);
	let stop;
	try {
		stop = await start({ ...edition, ...role, env });
		const owner = await register(origin, 'workflow-administrator');
		const other = await register(origin, 'workflow-member');
		const { data: { user } } = await request(origin, '/api/me', 200, { cookie: owner });
		const disabled = await fetch(origin + collection, { headers: { Cookie: owner }, signal: AbortSignal.timeout(8000) });
		assert.equal(disabled.status, 404, 'The editor requires an explicitly configured administrator.');
		const accounts = edition.name === 'Go' ? 'db3_go_users' : 'users';
		const tokens = edition.name === 'Go' ? 'db3_go_sessions' : 'auth_tokens';
		const issuedAt = edition.name === 'Go' ? 'issued_at' : 'created_at';
		const [verified] = await admin.query('UPDATE ??.?? SET email_verified_at=CURRENT_TIMESTAMP WHERE id=?',
			[schema, accounts, user.id]);
		assert.equal(verified.affectedRows, 1);
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start({ ...edition, ...role, env: { ...env, APP_ADMIN_USER_ID: user.id, APP_ADMIN_EMAIL: user.email } });
		await request(origin, collection, 401);
		await request(origin, collection, 403, { cookie: other });
		await request(origin, pagePath, 403, { cookie: other });
		const before = (await request(origin, `${collection}/${fixture.name}`, 200, { cookie: owner })).data;
		assert.deepEqual(before.definition, fixture);
		assert.equal(before.path, 'catalogue-entry.flow.json');
		const palette = (await request(origin, collection, 200, { cookie: owner })).data;
		assert.deepEqual(palette.flows.map(flow => flow.id), [fixture.id]);
		assert.equal(palette.flows[0].outputs.saved.type, 'string');
		assert.ok(!('value' in palette.flows[0].outputs.saved));
		assert.deepEqual(palette.blocks.find(block => block.type === 'notes.normalise').inputs.body, { type: 'string', required: true });
		await request(origin, `${collection}/${fixture.id}`, 403, {
			method: 'PUT', cookie: owner, requestOrigin: 'http://127.0.0.1:1', body: {
				definition: fixture, expectedRevision: before.revision,
			},
		});
		await openEditor(browser, page, origin, owner);
		const formTitle = 'Notes form after browser save';
		await page.getByLabel('Title', { exact: true }).fill('Saved by the Notes operator');
		await page.getByLabel('entry settings').fill(JSON.stringify({ title: formTitle }));
		const accepted = await browserSave(page, fixture.id, 200);
		assert.equal(accepted.definition.title, 'Saved by the Notes operator');
		assert.notEqual(accepted.revision, before.revision);
		assert.equal(accepted.revision, createHash('sha256').update(await readFile(sourcePath)).digest('hex'));
		const form = await fetch(origin + '/_db3/flows/designer-notes/entry/form', { signal: AbortSignal.timeout(8000) });
		assert.equal(form.status, 200);
		assert.match(await form.text(), /Notes form after browser save/);
		if (runHistory) {
			await verifyRunHistory({ edition, env, origin, owner, other, page, accepted, sourcePath });
			return;
		}

		const current = await request(origin, `${collection}/${fixture.id}`, 200, {
			method: 'PUT', cookie: owner, body: {
				definition: { ...accepted.definition, title: 'Saved by a second tab' }, expectedRevision: accepted.revision,
			},
		});
		await page.getByLabel('Title', { exact: true }).fill('Stale browser draft');
		const refused = await browserSave(page, fixture.id, 409);
		assert.equal(refused.error, 'definition_conflict');
		await page.getByText(/Not saved: Workflow source changed/).waitFor();
		assert.equal(createHash('sha256').update(await readFile(sourcePath)).digest('hex'), current.data.revision);

		const second = { ...fixture, id: '01JD7V0Q8M4V7K9R2S6T3W5X1Z' };
		await request(origin, `${collection}/${second.id}`, 409, { method: 'PUT', cookie: owner, body: {
			definition: second, expectedRevision: null,
		} });
		await request(origin, `${collection}/${second.id}`, 200, { method: 'PUT', cookie: owner, body: {
			definition: { ...second, name: 'new-designer-flow' }, expectedRevision: null,
		} });
		await request(origin, `${collection}/${second.id}`, 409, { method: 'PUT', cookie: owner, body: {
			definition: { ...second, name: 'new-designer-flow' }, expectedRevision: null,
		} });

		const [stale] = await admin.query('UPDATE ??.?? SET ??=CURRENT_TIMESTAMP - INTERVAL 16 MINUTE WHERE user_id=?',
			[schema, tokens, issuedAt, user.id]);
		assert.ok(stale.affectedRows > 0);
		await request(origin, collection, 403, { cookie: owner });
	} finally {
		if (stop) assert.equal((await stop()).code, 0);
	}
}

let browser, context;
try {
	browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true });
	context = await browser.newContext({ viewport: { width: 1250, height: 900 } });
	const page = await context.newPage();
	page.setDefaultTimeout(10_000);
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	await withNotesDatabase(go, rust, resources => verifyCompatibilityCase(caseID,
		resources.edition.name, async () => {
			errors.length = 0;
			try {
				await verifyEdition(resources, context, page);
				assert.deepEqual(errors, [], 'The shared editor reported a browser error.');
			} catch (error) {
				if (errors.length) error.message += '\nBrowser errors: ' + errors.join('\n');
				throw error;
			}
		}), { migrate: false });
} finally {
	try { await context?.close(); } finally { await browser?.close(); }
}
