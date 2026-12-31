import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createClient } from '@redis/client';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...options] = process.argv.slice(2);
const modes = new Set(options);
assert.ok(go && rust && modes.size === options.length &&
	options.every(option => ['--packaged', '--redis', '--policy'].includes(option)),
'Pass both checkouts or generated projects with --packaged, and --redis for a disposable Redis test.');
const packaged = modes.has('--packaged');
const withRedis = modes.has('--redis');
const withPolicy = modes.has('--policy');
const stagedRedis = packaged && existsSync(resolve(go, 'examples/notes-redis/go.mod'));
const caseId = withPolicy ? (withRedis ? 'data.redis-cache-policy.v1' : 'data.memory-cache-policy.v1') : undefined;
const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = resolve(contracts, '..');
const goContracts = packaged ? resolve(go, 'framework-preview/contracts') : contracts;
const rustContracts = packaged ? resolve(rust, 'framework-preview/contracts') : contracts;
const fixturePath = 'fixtures/cache-keys-v1.json';
const fixture = await readFile(resolve(contracts, fixturePath));
if (packaged) {
	const paths = [fixturePath, ...(withPolicy ? ['fixtures/cache-value-policy-v1.json', 'fixtures/cache-invalidation-v1.json'] : [])];
	for (const source of [goContracts, rustContracts]) {
		for (const path of paths) assert.deepEqual(await readFile(resolve(source, path)), await readFile(resolve(contracts, path)));
	}
}
const { legacy } = JSON.parse(fixture);
const namespace = 'db3_keys_' + randomBytes(12).toString('hex');
const typescriptNamespace = namespace + '_ts';
const goNamespace = namespace + '_go';
const rustNamespace = namespace + '_rust';
const goPrefix = 'db3:go:cache:v1:' + createHash('sha256').update(goNamespace).digest('hex') + ':';
const rustPrefix = rustNamespace + ':';
const execute = promisify(execFile);

/** Runs a real framework or installed package with this suite's fixture and namespace. */
async function verify(command, args, cwd, directory, owner) {
	const env = { ...process.env, GOWORK: 'off', DB3_CONTRACTS_DIR: directory,
		DB3_PORTABLE_CACHE_NAMESPACE: withRedis ? owner : '',
	};
	try {
		const result = await execute(command, args, { cwd, env, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
		process.stdout.write(result.stdout);
		process.stderr.write(result.stderr);
		if (withPolicy && command === 'cargo') assert.match(result.stdout, /^running [1-9][0-9]* tests?$/m);
		if (withPolicy && (command === 'go' || command === 'sh')) assert.match(result.stdout, /^=== RUN\s+Test/m);
	} catch (error) {
		process.stdout.write(error.stdout ?? '');
		process.stderr.write(error.stderr ?? '');
		throw error;
	}
}

/** Reproduces the previously packed native key and value bytes without the candidate stores. */
async function seedEarlierEntries(client) {
	for (const [key, value] of [[legacy.key, legacy.value], [legacy.alias, legacy.aliasValue], [legacy.blank, legacy.blankValue]]) {
		const encoded = Buffer.from(key).toString('hex');
		const payload = JSON.stringify(value);
		await client.set(goPrefix + encoded, '0'.repeat(32) + payload);
		await client.set(rustPrefix + encoded, payload);
	}
}

/** Removes this run's namespaces even if a candidate fails or leaves entries behind. */
async function cleanup(client) {
	if (!client.isOpen) return;
	try {
		for (const prefix of [typescriptNamespace + ':', goPrefix, rustPrefix]) {
			const owned = [];
			for await (const keys of client.scanIterator({ MATCH: prefix + '*' })) owned.push(...keys);
			if (owned.length) await client.unlink(owned);
		}
	} finally {
		await client.close();
	}
}

const endpoint = withRedis ? new URL(process.env.DB3_TEST_REDIS_URL) : undefined;
if (endpoint) {
	assert.ok(endpoint.protocol === 'redis:' && endpoint.hostname === '127.0.0.1',
		'Use a disposable IPv4 loopback Redis or Valkey listener.');
}
const client = endpoint && createClient({
	url: endpoint.href, socket: { connectTimeout: 2000, reconnectStrategy: false },
});
try {
	if (client) {
		await client.connect();
		await seedEarlierEntries(client);
	}
	await verifyCompatibilityCase(caseId, 'TypeScript', async () => {
		await verify(process.execPath, ['--import', 'tsx', 'contracts/tests/cache-portable-keys.ts'],
			typescript, contracts, typescriptNamespace);
		if (withPolicy) {
			const tests = withRedis ? ['cache-redis.test.ts'] : ['cache-memory.test.ts', 'cache-value-ownership.test.ts'];
			await verify(process.execPath, ['--import', 'tsx', '--test', ...tests.map(file => 'contracts/tests/' + file)],
				typescript, contracts, typescriptNamespace);
		}
	});
	await verifyCompatibilityCase(caseId, 'Go', async () => {
		const command = packaged ? 'sh' : 'go';
		const wrapper = packaged ? ['scripts/go.sh'] : [];
		const memoryTests = withPolicy && !withRedis
			? '^Test(SharedMemoryPortableCacheKeys|SharedMemoryValuePolicy|SharedMemoryCacheInvalidation|ConfiguredMemoryValueSizes|SharedMemoryValueOwnership|SharedValueEditFailure)$'
			: '^TestSharedMemoryPortableCacheKeys$';
		await verify(command, [...wrapper, 'test', '-mod=readonly', '-count=1', '-v', '-run', memoryTests,
			packaged ? 'github.com/db3ai/framework-go/cache' : './cache'], resolve(go), goContracts, goNamespace);
		if (withRedis) {
			const redisTests = withPolicy ? '^TestSharedRedis(PortableCacheKeys|ValuePolicy|CacheInvalidation)$' : '^TestSharedRedisPortableCacheKeys$';
			await verify(command, [...wrapper, ...(stagedRedis ? ['-C', 'examples/notes-redis'] : []),
				'test', '-mod=readonly', '-count=1', '-v', '-run', redisTests,
				...(packaged ? ['github.com/db3ai/framework-go/cache/redis'] : [])],
			resolve(go, packaged ? '.' : 'cache/redis'), goContracts, goNamespace);
		}
	});
	await verifyCompatibilityCase(caseId, 'Rust', async () => {
		const args = ['test', '--locked', '-p', packaged ? 'db3-demo' : 'db3-app', '--no-default-features',
			...(withRedis ? ['--features', packaged ? 'redis-cache' : 'redis-integration'] : [])];
		await verify('cargo', [...args, '--test', 'cache_value_policy', 'portable_cache_keys', '--', '--ignored'],
			resolve(rust), rustContracts, rustNamespace);
		if (withPolicy) {
			await verify('cargo', [...args, '--test', 'cache_value_policy', withRedis ? 'shared_redis_' : 'shared_memory_', '--', '--ignored'],
				resolve(rust), rustContracts, rustNamespace);
			const suite = withRedis ? ['cache_redis', 'shared_redis_cache_contract', '--', '--ignored']
				: ['cache_value_ownership', '--', '--include-ignored'];
			await verify('cargo', [...args, '--test', ...suite], resolve(rust), rustContracts, rustNamespace);
		}
	});
} finally {
	if (client) await cleanup(client);
}
