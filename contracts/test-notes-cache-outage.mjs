import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createClient } from '@redis/client';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, consoleValue, databaseLink, request, start, terminal, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust] = process.argv.slice(2);
assert.ok(go && rust);
const endpoint = new URL(process.env.DB3_TEST_REDIS_URL);
const host = endpoint.hostname.replace(/^\[|\]$/g, '');
assert.ok(endpoint.protocol === 'redis:' && ['127.0.0.1', '::1', 'localhost'].includes(host));
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const launch = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Identifies the actual Redis namespace used by the selected Notes cache driver. */
function redisPattern(edition, namespace) {
	return edition === 'Go' ? 'db3:go:cache:v1:' + createHash('sha256').update(namespace).digest('hex') + ':*' : namespace + ':*';
}

/** Finds an authenticated owner's stored projection without reading any other namespaces. */
async function storedCountKey(redis, edition, pattern, owner) {
	const logical = 'notes:v1:' + owner + ':count';
	const suffix = edition.name === 'TypeScript' ? logical : Buffer.from(logical).toString('hex');
	for await (const keys of redis.scanIterator({ MATCH: pattern })) {
		const key = keys.find(candidate => candidate.endsWith(':' + suffix));
		if (key) return key;
	}
	assert.fail(edition.name + ' did not publish the owner count');
}

/** Invalidates a live Notes projection from its normal trusted console. */
async function forgetCount(edition, settings, redis, origin, pattern, cookie, otherCookie) {
	const identity = async session => (await request(origin, '/api/me', 200, { cookie: session })).data.user.id;
	const owner = await identity(cookie);
	const peer = await identity(otherCookie);
	const key = await storedCountKey(redis, edition, pattern, owner);
	const other = await storedCountKey(redis, edition, pattern, peer);
	const logical = 'notes:v1:' + owner + ':count';
	/** Constructs a trusted console expression with the exact key spelling. */
	const command = key => edition.name === 'TypeScript' ? 'app().cache.forget(' + JSON.stringify(key) + ')' :
		'app().call("cache:forget", ' + JSON.stringify(key) + ')';
	await terminal(edition, { ...settings, DB3_NOTES_CACHE_FAILURE: 'bypass' }, async evaluate => {
		assert.equal(await consoleValue(evaluate, command('\u0085' + logical + '\u0085')), true);
		assert.equal(await consoleValue(evaluate, command('\u0085')), true);
		assert.equal(await redis.exists(key), 1);
		assert.equal(await consoleValue(evaluate, command('\ufeff' + logical + '\ufeff')), true);
		assert.equal(await redis.exists(key), 0);
		assert.equal(await consoleValue(evaluate, command(logical)), true);
		assert.equal(await redis.exists(other), 1);
	});
	console.log(edition.name + ' Notes console verified portable count keys and preserved a second owner’s projection.');
}

/** Runs the app's normal register, save and count paths with a severed cache connection. */
async function exercise({ schema, edition, env, root }) {
	const proxy = await databaseLink(host, Number(endpoint.port || 6379));
	const redis = createClient({ url: endpoint.href, socket: { connectTimeout: 2_000, reconnectStrategy: false } });
	const namespace = schema + '_counts';
	const pattern = redisPattern(edition.name, namespace);
	let stop;
	try {
		await redis.connect();
		const port = await availablePort();
		const origin = 'http://127.0.0.1:' + port;
		const cacheURL = new URL(endpoint);
		cacheURL.hostname = '127.0.0.1';
		cacheURL.port = String(proxy.port);
		const settings = { ...env, HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin,
			DB3_DEMO_PORT: String(port), DB3_DEMO_AI_MODE: 'simulated', QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false',
			DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
			DB3_NOTES_FILES: resolve(root, schema), DB3_DEMO_DATA_ROOT: resolve(root, schema),
			DB3_NOTES_CACHE_STORE: 'shared', DB3_NOTES_CACHE_URL: cacheURL.href, DB3_NOTES_CACHE_NAMESPACE: namespace,
		};
		/** Launches the same web role with an explicitly selected failure policy. */
		function startPolicy(policy) {
			return start({ ...edition, ...launch[edition.name], env: { ...settings, DB3_NOTES_CACHE_FAILURE: policy } });
		}
		/** Checks a private count and the HTTP caching boundary on every attempt. */
		async function count(cookie, expected) {
			const result = await request(origin, '/api/notes/stats', 200, { cookie });
			assert.equal(result.data.count, expected);
			assert.match(result.headers.get('cache-control') ?? '', /\bno-store\b/);
		}
		/** Verifies the running app applied its lifetime to the stored count. */
		async function checkLifetime(expectedCount, expectedLifetime) {
			for await (const keys of redis.scanIterator({ MATCH: pattern })) {
				if (keys.length === 0) continue;
				const values = await redis.mGet(keys);
				const index = values.findIndex(value => value?.includes('"count":' + expectedCount + '}'));
				if (index === -1) continue;
				const lifetime = await redis.pTTL(keys[index]);
				assert.ok(lifetime > expectedLifetime - 2_000 && lifetime <= expectedLifetime,
					`${edition.name} count ${expectedCount} has ${lifetime} ms remaining, expected ${expectedLifetime} ms`);
				return;
			}
			assert.fail(edition.name + ' did not populate its Redis namespace for count ' + expectedCount);
		}
		proxy.interrupt();
		stop = await startPolicy('bypass');
		await request(origin, '/api/notes/stats', 401);
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: fixture.owner });
		assert.ok(cookie);
		await count(cookie, 0);
		await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: fixture.note });
		await count(cookie, 1);
		proxy.restore();
		await count(cookie, 1);
		await checkLifetime(1, 30_000);
		proxy.interrupt();
		await count(cookie, 1);
		const other = await request(origin, '/api/register', 201, { method: 'POST', body: fixture.other });
		assert.ok(other.cookie);
		await count(other.cookie, 0);
		await count(cookie, 1);
		proxy.restore();
		await count(other.cookie, 0);
		await checkLifetime(0, 5_000);
		await request(origin, '/api/notes', 201, { method: 'POST', cookie: other.cookie, body: fixture.note });
		await count(other.cookie, 1);
		await count(cookie, 1);
		await forgetCount(edition, settings, redis, origin, pattern, cookie, other.cookie);
		await count(cookie, 1);
		proxy.interrupt();
		assert.equal((await stop()).code, 0);
		stop = await startPolicy('strict');
		const rejected = await fetch(origin + '/api/notes/stats', { headers: { Cookie: cookie, Origin: origin }, signal: AbortSignal.timeout(12_000) });
		assert.ok(rejected.status >= 500 && rejected.status < 600, 'strict mode reports a failed cache write');
		await rejected.arrayBuffer();
		proxy.restore();
		await count(cookie, 1);
		console.log(edition.name + ' Notes used MariaDB during an outage, restored value-derived Redis lifetimes, and reported a strict cache failure.');
	} finally {
		try {
			if (stop) assert.equal((await stop()).code, 0);
		} finally {
			try {
				if (redis.isOpen) {
					for await (const keys of redis.scanIterator({ MATCH: pattern })) {
						if (keys.length > 0) await redis.del(keys);
					}
				}
			} finally {
				try { if (redis.isOpen) await redis.close(); } finally { await proxy.close(); }
			}
		}
	}
}

await withNotesDatabase(go, rust, context =>
	verifyCompatibilityCase('data.redis-outage.v1', context.edition.name, () => exercise(context)), { redisCache: true });
