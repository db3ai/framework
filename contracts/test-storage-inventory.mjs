import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { availablePort, consoleValue, reportCompatibilityCase, request, start, terminal } from './notes-process-fixture.mjs';

const [go, rust, ...flags] = process.argv.slice(2);
const modes = new Set(flags);
assert.ok(go && rust && modes.size === flags.length && flags.every(flag => ['--packaged', '--notes'].includes(flag)),
	'Pass both checkouts or generated projects with --packaged. Add --notes for the disposable MariaDB Notes cases.');
const packaged = modes.has('--packaged');
const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = resolve(contracts, '..');
const goContracts = packaged ? resolve(go, 'framework-preview/contracts') : contracts;
const rustContracts = packaged ? resolve(rust, 'framework-preview/contracts') : contracts;
const fixturePath = 'fixtures/storage-inventory-v1.json';
const bytes = await readFile(resolve(contracts, fixturePath));
const fixture = JSON.parse(bytes);
if (packaged) {
	const providerCases = 'fixtures/storage-providers-v1.json';
	const providerBytes = await readFile(resolve(contracts, providerCases));
	for (const directory of [goContracts, rustContracts]) {
		assert.deepEqual(await readFile(resolve(directory, fixturePath)), bytes);
		assert.deepEqual(await readFile(resolve(directory, providerCases)), providerBytes);
	}
}
const execute = promisify(execFile);

/** Runs a framework acceptance case with the corresponding source or packaged fixture. */
async function verify(command, args, cwd, directory) {
	try {
		const result = await execute(command, args, { cwd, timeout: 180_000, maxBuffer: 4 * 1024 * 1024,
			env: { ...process.env, GOWORK: 'off', DB3_CONTRACTS_DIR: directory } });
		process.stdout.write(result.stdout);
		process.stderr.write(result.stderr);
	} catch (error) {
		process.stdout.write(error.stdout ?? '');
		process.stderr.write(error.stderr ?? '');
		throw error;
	}
}

/** Checks unopened declarations in the terminal, then exercises a configured archive through Notes. */
async function verifyNotes({ edition, env, root }) {
	const sandbox = join(root, edition.name);
	const provided = Object.fromEntries(Object.entries(fixture.provided).map(([name, config]) => [
		name, config.root ? { ...config, root: join(sandbox, config.root) } : config,
	]));
	const rootMarker = 'inventory-check.txt';
	const fallback = join(sandbox, 'app-local');
	const archive = provided[fixture.default].root;
	provided[fixture.default] = { driver: 'notes-archive', archiveRoot: archive };
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const settings = { ...env, DB3_NOTES_FILES: fallback, DB3_NOTES_DISK: fixture.default,
		DB3_STORAGE_DISKS: JSON.stringify(provided), DB3_DEMO_DATA_ROOT: sandbox + '-runtime',
		HOST: '127.0.0.1', PORT: String(port), DB3_DEMO_PORT: String(port), APP_ORIGIN: origin,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_AI_MODE: 'simulated', QUEUE_WORKER: 'false',
		DB3_NOTES_ATTACHMENT_MAX_BYTES: '', DB3_NOTES_IMAGE_CACHE_DISK: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
	};
	const expression = edition.name === 'TypeScript'
		? "new ((await import('@db3.ai/app/console')).ConsoleStorage)(app().storage).disks()"
		: "app().call('storage:disks', null)";
	const expected = fixture.expected
		.filter(item => Object.hasOwn(provided, item.name))
		.map(item => ({ ...item, driver: item.name === 'local' ? 'local' : null }));
	await terminal(edition, settings, async evaluate => {
		assert.deepEqual(await consoleValue(evaluate, expression), expected);
		assert.deepEqual(await consoleValue(evaluate, expression), expected);
		await assert.rejects(access(sandbox), { code: 'ENOENT' });
		const local = provided.local.root;
		await mkdir(local, { recursive: true });
		const reads = JSON.parse(await readFile(new URL('fixtures/storage-reads-v1.json', import.meta.url), 'utf8'));
		const sample = reads.files[0];
		const bytes = Buffer.concat(sample.chunks.map(chunk => Buffer.from(chunk)));
		await writeFile(join(local, rootMarker), bytes);
		const key = JSON.stringify(rootMarker);
		const sizeExpression = edition.name === 'TypeScript' ? "app().storage.disk('local').size(" + key + ")" :
			"(await app().call('storage:local', {disk: 'local', operation: 'stat', path: " + key + "})).size";
		assert.equal(await consoleValue(evaluate, sizeExpression), bytes.length);
		/** Reads a configured local file through a bounded framework API in the ordinary console. */
		function readExpression(maxBytes) {
			if (edition.name === 'TypeScript') {
				return "(async () => (await (await import('@db3.ai/app/storage')).readStorageBytes(app().storage.disk('local'), "
					+ key + ', ' + maxBytes + ")).toString('utf8').replace(/^\\uFEFF/, ''))()";
			}
			return "app().call('storage:local', " + JSON.stringify({ disk: 'local', operation: 'read', path: rootMarker, maxBytes }) + ')';
		}
		assert.equal(await consoleValue(evaluate, readExpression(bytes.length)), sample.text);
		assert.equal(await consoleValue(evaluate, readExpression(bytes.length - 1) + '.then(() => false, () => true)'), true);
		await assert.rejects(access(fallback), { code: 'ENOENT' });
	});
	await terminal(edition, { ...settings, DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '' }, async evaluate => {
		assert.deepEqual(await consoleValue(evaluate, expression), [{ name: 'local', default: true, driver: 'local' }]);
	});
	console.log(edition.name + ' Notes console discovered disks without opening them and verified bounded reads through the local binding.');
	const { verifyNotesAttachments, verifyNotesAttachmentsAfterRestart } = await import('./verify-notes-attachments.mjs');
	const accounts = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
	const web = {
		TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
		Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
		Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
	}[edition.name];
	let stop = await start({ ...edition, ...web, env: settings });
	let saved;
	try {
		const owner = (await request(origin, '/api/register', 201, { method: 'POST', body: accounts.owner })).cookie;
		const other = (await request(origin, '/api/register', 201, { method: 'POST', body: accounts.other })).cookie;
		saved = await verifyNotesAttachments(origin, owner, other, request, archive);
		await assert.rejects(access(provided.shared.root), { code: 'ENOENT' });
	} finally {
		assert.equal((await stop()).code, 0);
	}
	stop = await start({ ...edition, ...web, env: { ...settings, DB3_NOTES_DISK: 'local' } });
	try {
		await verifyNotesAttachmentsAfterRestart(origin, saved, request);
	} finally {
		assert.equal((await stop()).code, 0);
	}
	console.log(edition.name + ' Notes adopted files through the custom archive and retained their binding after restart.');
}

const caseId = modes.has('--notes') ? 'data.named-storage.v1' : undefined;
reportCompatibilityCase(caseId, 'TypeScript', 'started');
await verify(process.execPath, ['--import', 'tsx', 'contracts/tests/storage-inventory.ts'], typescript, contracts);
await verify(process.execPath, ['--import', 'tsx', 'contracts/tests/storage-providers.ts'], typescript, contracts);
reportCompatibilityCase(caseId, 'Go', 'started');
await verify(packaged ? 'sh' : 'go', [...(packaged ? ['scripts/go.sh'] : []),
	'test', '-mod=readonly', '-count=1', '-v', '-run', '^TestSharedDisk(Inventory|ProviderConcurrency|Providers)$',
	packaged ? 'github.com/db3ai/framework-go/storage' : './storage'], resolve(go), goContracts);
reportCompatibilityCase(caseId, 'Rust', 'started');
await verify('cargo', ['test', '--locked', '-p', packaged ? 'db3-demo' : 'db3-app', '--no-default-features',
	'--test', 'storage_disks', 'shared_disk_', '--', '--include-ignored'], resolve(rust), rustContracts);
if (modes.has('--notes')) {
	const { withNotesBilling } = await import('./notes-billing-fixture.mjs');
	await withNotesBilling(go, rust, async context => {
		await verifyNotes(context);
		reportCompatibilityCase(caseId, context.edition.name, 'passed');
	});
}
