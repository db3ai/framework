import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fixture, verifyPushDelivery } from './web-push-fixture.mjs';
import { startLoopbackPush } from './loopback-web-push.mjs';

const [go, rust] = process.argv.slice(2);
assert.ok(go && rust, 'Supply the Go and Rust checkouts.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1',
	'Use disposable MariaDB on loopback.');
assert.ok(process.env.DB3_TEST_DSN, 'Configure the disposable Go MariaDB target.');
const contracts = fileURLToPath(new URL('.', import.meta.url));
const execute = promisify(execFile);
const observed = [];

/** Simulates provider acceptance, device expiry and a redirect without leaving loopback. */
function receive(path, headers, body) {
	assert.match(path ?? '', /^\/(go|rust)\/(accepted|gone|redirect)$/);
	verifyPushDelivery(headers, body);
	observed.push(path);
	if (path.endsWith('/redirect')) {
		return { status: 307, headers: { Location: `https://${fixture.providerHost}/unexpected` } };
	}
	return { status: path.endsWith('/gone') ? 410 : 201 };
}

/** Runs the edition's own integration test while the loopback provider keeps serving. */
async function run(command, args, cwd, env) {
	try {
		const result = await execute(command, args, { cwd, env, timeout: 360_000, maxBuffer: 4 << 20 });
		process.stdout.write(result.stdout);
	} catch (error) {
		if (error.stdout) process.stderr.write(error.stdout);
		if (error.stderr) process.stderr.write(error.stderr);
		throw new Error(`${command} failed the Web Push integration case (${error.code ?? error.signal ?? error.message})`);
	}
}

const provider = await startLoopbackPush(receive);
try {
	const env = { ...process.env, DB3_CONTRACTS_DIR: contracts, DB3_PUSH_TEST_CA_FILE: provider.ca,
		DB3_PUSH_TEST_ADDRESS: provider.address };
	await run('go', ['test', '-count=1', '-v', './push', '-run', '^TestWebPushDevices$'], resolve(go), env);
	await run('cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--features', 'web-push',
		'--test', 'web_push_runtime', '--', '--ignored'], resolve(rust), env);
	assert.deepEqual(observed.sort(), ['go', 'rust'].flatMap(edition =>
		['accepted', 'gone', 'redirect'].map(result => `/${edition}/${result}`)));
	console.log('Go and Rust delivered browser-decryptable Web Push requests and kept their owner-scoped subscription state.');
} finally {
	await provider.close();
	if (provider.failures.length) throw new AggregateError(provider.failures, 'Synthetic provider rejected a Web Push request');
}
