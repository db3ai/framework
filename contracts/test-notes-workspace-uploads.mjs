import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOCUMENT_UPLOAD_TYPES, IMAGE_UPLOAD_TYPES, mediaUploadAccept } from '@db3.ai/app/media/upload-types';
import { chromium } from 'playwright';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...options] = process.argv.slice(2);
const packaged = options[0] === '--packaged';
assert.ok(go && rust && (!options.length || options.length === 1 && packaged),
	'Pass the Go and Rust candidate paths and optionally --packaged.');

const directory = '/api/note-workspaces';
const uploadRoute = '/api/apps/workspace_notes/workspaces/{organization}/files';
const cataloguePath = 'fixtures/media-upload-types-v1.json';
const catalogueBytes = await readFile(new URL(cataloguePath, import.meta.url));
const catalogue = JSON.parse(catalogueBytes);
const upload = JSON.parse(await readFile(new URL('fixtures/notes-route-upload-v1.json', import.meta.url), 'utf8'));
const { owner } = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const { png } = JSON.parse(await readFile(new URL('fixtures/notes-generation-v1.json', import.meta.url), 'utf8'));
assert.equal(catalogue.version, 1);
assert.equal(upload.version, 1);

const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Verifies the public image and document presets from the selected source or framework archives. */
async function verifyCatalogue(edition) {
	if (edition.name === 'TypeScript') {
		assert.equal(mediaUploadAccept(IMAGE_UPLOAD_TYPES), catalogue.images);
		assert.equal(mediaUploadAccept(DOCUMENT_UPLOAD_TYPES), catalogue.documents);
		return;
	}
	const root = packaged ? resolve(edition.cwd, 'framework-preview/contracts') : fileURLToPath(new URL('.', import.meta.url));
	assert.deepEqual(await readFile(resolve(root, cataloguePath)), catalogueBytes);
	const env = { ...process.env, GOWORK: 'off', DB3_CONTRACTS_DIR: root };
	if (edition.name === 'Go') {
		prepare('Go managed upload catalogue', packaged ? 'sh' : 'go', [...(packaged ? ['scripts/go.sh'] : []),
			'test', '-mod=readonly', '-count=1', '-run', '^TestSharedUploadCatalogue$',
			packaged ? 'github.com/db3ai/framework-go/media' : './media'], edition.cwd, env);
		return;
	}
	prepare('Rust managed upload catalogue', 'cargo', ['test', '--locked', '-p', 'db3-demo', '--no-default-features',
		'--features', 'image-processing', '--test', 'upload_catalogue', 'shared_upload_catalogue'], edition.cwd, env);
}

/** Creates an owned workspace and activates the installed Notes feature in that scope. */
async function createWorkspace(origin, cookie, name) {
	const { data: { workspace } } = await request(origin, directory, 201, { method: 'POST', cookie, body: { name } });
	await request(origin, `${directory}/${workspace.id}/plugin`, 200, { cookie, method: 'PUT', body: { active: true } });
	return workspace.id;
}

/** Runs the normal Vite origin against the isolated Notes API while the browser opens the starter. */
async function startTypeScriptAssets(edition, env, apiPort, publicPort) {
	const require = createRequire(resolve(edition.cwd, 'package.json'));
	const vite = resolve(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
	return start({ name: 'TypeScript Notes Vite', command: process.execPath, cwd: edition.cwd,
		args: [vite, '--configLoader', 'runner', '--port', String(publicPort), '--strictPort'],
		ready: 'Local:', env: { ...env, DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: String(apiPort) } });
}

/** Opens one admitted workspace using the edition's normal scoped browser surface. */
async function selectWorkspace(page, workspace, typescript) {
	await page.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption(workspace);
	if (!typescript) await page.getByRole('link', { name: 'Memo', exact: true }).click();
	await page.getByLabel('Workspace file', { exact: true }).waitFor();
}

/** Exercises the advertised policy, managed file receipts and scope changes in the real chooser. */
async function verifyBrowser({ page, browser, origin, typescript }) {
	const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: owner });
	const workspace = await createWorkspace(origin, cookie, 'Project files');
	const sibling = await createWorkspace(origin, cookie, 'Other project');
	const target = uploadRoute.replace('{organization}', workspace);
	const { data: spec } = await request(origin, directory + '/openapi.json', 200);
	const policy = spec.paths[uploadRoute].post['x-db3-upload'];
	assert.deepEqual(policy, { accept: upload.accept, maxBytes: upload.maxBytes });
	const separator = cookie.indexOf('=');
	await browser.clearCookies();
	await browser.addCookies([{ url: origin, name: cookie.slice(0, separator), value: cookie.slice(separator + 1), httpOnly: true }]);
	if (typescript) {
		assert.equal((await page.goto(origin + '/#notes')).status(), 200);
		await page.getByRole('link', { name: 'Workspaces', exact: true }).click();
	} else {
		assert.equal((await page.goto(origin + '/notes/features.html')).status(), 200);
	}
	await selectWorkspace(page, workspace, typescript);
	const chooser = page.getByLabel('Workspace file', { exact: true });
	const send = page.getByRole('button', { name: 'Upload file', exact: true });
	assert.equal(await chooser.getAttribute('accept'), policy.accept);
	let posts = 0;
	/** Counts just the browser's uploads to this workspace while exercising client and server refusals. */
	function trackUpload(event) {
		if (event.method() === 'POST' && new URL(event.url()).pathname === target) posts++;
	}
	page.on('request', trackUpload);
	try {
		await chooser.setInputFiles({ name: 'oversized.txt', mimeType: 'text/plain', buffer: Buffer.alloc(policy.maxBytes + 1, 'x') });
		await send.click();
		await page.getByText('Choose a file within the upload size limit.', { exact: true }).waitFor();
		assert.equal(posts, 0);

		await chooser.setInputFiles({ name: 'review.pdf', mimeType: 'text/plain', buffer: Buffer.from('A plain text review.') });
		await send.click();
		await page.getByText('review.pdf is not a PDF file.', { exact: true }).waitFor();
		assert.equal(posts, 1);

		const name = 'Résumé + workspace.markdown';
		const content = Buffer.from(upload.first);
		await chooser.setInputFiles({ name, mimeType: 'text/plain', buffer: content });
		await send.click();
		await page.getByText('File uploaded.', { exact: true }).waitFor();
		const link = page.getByRole('link', { name, exact: true });
		const href = await link.getAttribute('href');
		assert.ok(href.startsWith(target + '/'));
		const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
		assert.equal(download.suggestedFilename(), name);
		assert.deepEqual(await readFile(await download.path()), content);
		await download.delete();
		const wrongScope = href.replace(workspace, sibling);
		assert.equal((await page.request.get(origin + wrongScope)).status(), 404);

		const raster = Buffer.from(png, 'base64');
		await chooser.setInputFiles({ name: 'review.png', mimeType: 'image/png', buffer: raster });
		await send.click();
		const image = page.getByRole('link', { name: 'review.png', exact: true });
		const saved = await page.request.get(origin + await image.getAttribute('href'));
		assert.equal(saved.status(), 200);
		assert.equal(saved.headers()['content-type'], 'image/png');
		assert.deepEqual((await saved.body()).subarray(0, 8), raster.subarray(0, 8));
		assert.equal(posts, 3);

		await selectWorkspace(page, sibling, typescript);
		assert.equal(await chooser.getAttribute('accept'), policy.accept);
		assert.equal(await page.getByRole('link', { name: 'review.png', exact: true }).count(), 0);
	} finally {
		page.off('request', trackUpload);
	}
}

/** Installs the scope-aware feature and exercises its browser through the usual Notes routes. */
async function exercise({ edition, env, root }, browser, page) {
	await verifyCatalogue(edition);
	const typescript = edition.name === 'TypeScript';
	const port = await availablePort();
	const publicPort = typescript ? await availablePort() : port;
	const origin = 'http://127.0.0.1:' + publicPort;
	const settings = {
		...env, HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin, DB3_DEMO_PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_AI_MODE: 'simulated',
		DB3_DEMO_DATA_ROOT: resolve(root, edition.name), DB3_NOTES_FILES: resolve(root, edition.name, 'files'),
		DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_MCP_WORKSPACE: '', QUEUE_WORKER: 'false',
	};
	prepare(edition.name + ' Workspace Notes installation', edition.command,
		[...edition.prefix, 'apps:install', 'workspace_notes'], edition.cwd, settings);
	const stop = await start({ ...edition, ...roles[edition.name], env: settings });
	let stopAssets;
	try {
		if (typescript) stopAssets = await startTypeScriptAssets(edition, settings, port, publicPort);
		await verifyBrowser({ page, browser, origin, typescript });
	} catch (error) {
		const showing = await page.locator('main').innerText({ timeout: 2_000 }).catch(() => 'No Notes page content.');
		throw new Error(`${edition.name} upload browser failed on ${new URL(page.url()).pathname}\n${showing.slice(0, 1200)}`, { cause: error });
	} finally {
		try { await stopAssets?.(); } finally { assert.equal((await stop()).code, 0); }
	}
}

const scratch = await mkdtemp(resolve(tmpdir(), 'db3-notes-upload-browser-'));
let browser;
try {
	browser = await chromium.launchPersistentContext(resolve(scratch, 'codex-notes-upload-browser'), {
		executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true, viewport: { width: 420, height: 840 },
	});
	const page = browser.pages()[0] ?? await browser.newPage();
	page.setDefaultTimeout(15_000);
	await withNotesDatabase(go, rust, context => verifyCompatibilityCase('data.notes-upload-chooser.v1', context.edition.name,
		() => exercise(context, browser, page)), { rustFeatures: ['image-processing'] });
} finally {
	try { await browser?.close(); } finally { await rm(scratch, { recursive: true, force: true }); }
}
