import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { availablePort, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...flags] = process.argv.slice(2);
assert.ok(go && rust && flags.every(flag => ['--packaged', '--notes', '--application-links'].includes(flag)),
	'Usage: node contracts/test-request-context.mjs GO RUST [--packaged] [--notes | --application-links]');
const packaged = flags.includes('--packaged');
const links = flags.includes('--application-links');
const notes = flags.includes('--notes');
assert.ok(!links || !notes, 'Choose either the application links or the Notes request scope.');
const id = links ? 'requests.application-links.v1' : 'requests.request-scope.v1';
const framework = fileURLToPath(new URL('..', import.meta.url));
const contracts = join(framework, 'contracts');
const verification = promisify(execFile);

/** Runs the public API test and confirms that the runner executed at least one case. */
async function verify(command, args, cwd, contractDirectory, resultPattern) {
	try {
		const result = await verification(command, args, {
			cwd, timeout: 240_000, maxBuffer: 4 * 1024 * 1024,
			env: { ...process.env, GOWORK: 'off', DB3_CONTRACTS_DIR: contractDirectory },
		});
		process.stdout.write(result.stdout);
		process.stderr.write(result.stderr);
		assert.match(result.stdout, resultPattern, 'The selected library tests did not run.');
	} catch (error) {
		process.stdout.write(error.stdout ?? '');
		process.stderr.write(error.stderr ?? '');
		throw error;
	}
}

/** Checks ordinary Notes requests with two unrelated accounts and one revoked device. */
async function verifyNotes({ edition, env, root }) {
	const accounts = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const web = {
		TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
		Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
		Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
	}[edition.name];
	const stop = await start({ ...edition, ...web, env: {
		...env, HOST: '127.0.0.1', PORT: port, DB3_DEMO_PORT: port, APP_ORIGIN: origin,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_AI_MODE: 'simulated', QUEUE_WORKER: 'false',
		DB3_NOTES_FILES: join(root, edition.name, 'files'), DB3_DEMO_DATA_ROOT: join(root, edition.name),
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '',
	} });
	try {
		const [owner, peer] = await Promise.all([accounts.owner, accounts.other].map(async body =>
			(await request(origin, '/api/register', 201, { method: 'POST', body })).cookie));
		assert.ok(owner && peer);
		const { cookie: device } = await request(origin, '/api/login', 200, {
			method: 'POST', body: { email: accounts.owner.email, password: accounts.owner.password },
		});
		assert.ok(device && device !== owner);
		const path = '/api/account/sessions';
		const [mine, theirs, otherDevice] = await Promise.all([owner, peer, device].map(cookie =>
			request(origin, path, 200, { cookie })));
		assert.equal(mine.data.sessions.length, 2);
		assert.equal(theirs.data.sessions.length, 1);
		const deviceID = otherDevice.data.sessions.find(session => session.current)?.id;
		assert.ok(deviceID);
		assert.ok(mine.data.sessions.some(session => session.id === deviceID && !session.current));
		assert.ok(theirs.data.sessions.every(session => session.id !== deviceID));
		await request(origin, path + '/' + deviceID + '/revoke', 404, { method: 'POST', cookie: peer });
		await request(origin, path + '/' + deviceID + '/revoke', 200, { method: 'POST', cookie: owner });
		await Promise.all([
			request(origin, path, 200, { cookie: owner }),
			request(origin, path, 200, { cookie: peer }),
			request(origin, path, 401, { cookie: device }),
		]);
	} finally {
		assert.equal((await stop()).code, 0);
	}
	console.log(edition.name + ' Notes request scope retained account boundaries and observed the committed revocation.');
}

const goArgs = ['test', '-mod=readonly', '-count=1', '-v', '-run', links ? '^TestSharedApplicationURL$' : '^TestSharedRequest',
	(packaged ? 'github.com/db3ai/framework-go/' : './') + (links ? 'url' : 'requestcontext')];
const library = {
	TypeScript: [process.execPath, ['--import', 'tsx', ...(links ? ['--test', '--test-reporter=tap', 'contracts/tests/application-url.test.ts']
		: ['contracts/tests/request-context.ts'])], framework, contracts,
		links ? /^# pass [1-9]\d*$/m : /^TypeScript request values, coalescing, retry and replacement passed\.$/m],
	Go: [packaged ? 'sh' : 'go', packaged ? ['scripts/go.sh', ...goArgs] : goArgs, resolve(go),
		packaged ? resolve(go, 'framework-preview/contracts') : contracts,
		links ? /^--- PASS: TestSharedApplicationURL\b/m : /^--- PASS: TestSharedRequest/m],
	Rust: ['cargo', ['test', '--locked', '-p', packaged ? 'db3-demo' : 'db3-app', '--no-default-features',
		'--test', links ? 'application_url' : 'request_values', links ? 'shared_application_url' : 'shared_request_',
		'--', '--include-ignored'], resolve(rust), packaged ? resolve(rust, 'framework-preview/contracts') : contracts,
		/^test result: ok\. [1-9]\d* passed;/m],
};
if (notes) {
	const { withNotesBilling } = await import('./notes-billing-fixture.mjs');
	await withNotesBilling(go, rust, context => verifyCompatibilityCase(id, context.edition.name, async () => {
		await verify(...library[context.edition.name]);
		await verifyNotes(context);
	}));
} else {
	for (const [edition, command] of Object.entries(library)) {
		await verifyCompatibilityCase(id, edition, () => verify(...command));
	}
}
