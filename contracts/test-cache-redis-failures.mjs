import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createClient } from '@redis/client';
import { databaseLink } from './notes-process-fixture.mjs';

const [go, rust, ...options] = process.argv.slice(2);
const packaged = options.length === 1 && options[0] === '--packaged';
assert.ok(go && rust && (!options.length || packaged), 'Pass the source checkouts or --packaged with generated projects.');
const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = resolve(contracts, '..');
const goContracts = packaged ? resolve(go, 'framework-preview/contracts') : contracts;
const rustContracts = packaged ? resolve(rust, 'framework-preview/contracts') : contracts;
if (packaged) {
	const relative = 'fixtures/cache-redis-failures-v1.json';
	const fixture = await readFile(resolve(contracts, relative));
	for (const source of [goContracts, rustContracts]) {
		assert.deepEqual(await readFile(resolve(source, relative)), fixture);
	}
}
const execute = promisify(execFile);
const endpoint = new URL(process.env.DB3_TEST_REDIS_URL);
const host = endpoint.hostname.replace(/^\[|\]$/g, '');
assert.ok(endpoint.protocol === 'redis:' && ['127.0.0.1', '::1', 'localhost'].includes(host),
	'Use a disposable Redis or Valkey listener on loopback.');
const namespace = 'db3_policy_' + randomBytes(8).toString('hex');
const password = randomBytes(24).toString('hex');
const client = createClient({ url: endpoint.href, socket: { connectTimeout: 2000, reconnectStrategy: false } });
const proxy = await databaseLink(host, Number(endpoint.port || 6379));
const restricted = new URL(endpoint);
restricted.username = namespace;
restricted.password = password;

/** Runs a real edition while keeping the refusal proxy's event loop available. */
async function verify(command, args, cwd, env) {
	try {
		const result = await execute(command, args, { cwd, env, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
		process.stdout.write(result.stdout);
		process.stderr.write(result.stderr);
	} catch (error) {
		process.stdout.write(error.stdout ?? '');
		process.stderr.write(error.stderr ?? '');
		throw error;
	}
}

try {
	await client.connect();
	// The throwaway user connects and authenticates but Redis refuses cache data commands.
	const [setClientInfo] = await client.sendCommand(['COMMAND', 'INFO', 'client|setinfo']);
	const handshakeCommands = ['+ping', '+hello', '+select', '+multi', '+exec', '+discard'];
	if (setClientInfo) handshakeCommands.push('+client|setinfo');
	await client.sendCommand(['ACL', 'SETUSER', namespace, 'reset', 'on', '>' + password, '~*',
		...handshakeCommands]);
	const probe = createClient({ url: restricted.href, socket: { connectTimeout: 2000, reconnectStrategy: false } });
	try {
		await probe.connect();
		assert.equal(await probe.ping(), 'PONG');
		await assert.rejects(probe.set(namespace, 'test'), /NOPERM/);
	} finally {
		if (probe.isOpen) await probe.close();
	}
	proxy.interrupt();
	const env = { ...process.env, GOWORK: 'off', DB3_CONTRACTS_DIR: contracts,
		DB3_TEST_CACHE_DISCONNECTED_URL: 'redis://127.0.0.1:' + proxy.port,
		DB3_TEST_CACHE_FORBIDDEN_URL: restricted.href,
	};
	await verify(process.execPath,
		['--import', 'tsx', '--test', 'contracts/tests/cache-redis-failures.test.ts'], typescript, env);
	await verify('go', ['test', '-mod=readonly', '-count=1', '-v', '-run', '^TestSharedRedisFailurePolicy$',
		...(packaged ? ['github.com/db3ai/framework-go/cache/redis'] : [])],
	resolve(go, packaged ? '.' : 'cache/redis'), { ...env, DB3_CONTRACTS_DIR: goContracts });
	await verify('cargo', ['test', '--locked', '-p', packaged ? 'db3-demo' : 'db3-app', '--no-default-features', '--features',
		packaged ? 'redis-cache' : 'redis-integration', '--test', 'cache_redis', 'shared_redis_failure_policy', '--', '--ignored'],
	resolve(rust), { ...env, DB3_CONTRACTS_DIR: rustContracts });
} finally {
	try {
		if (client.isOpen) await client.sendCommand(['ACL', 'DELUSER', namespace]);
	} finally {
		try { if (client.isOpen) await client.close(); } finally { await proxy.close(); }
	}
}
