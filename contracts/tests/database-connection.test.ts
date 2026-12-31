import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { databaseDialectForConnection } from '@db3.ai/app/db/dialects';
import { db, destroyDatabase } from '@db3.ai/app/db/connection';

const names = [
	'DB_CONNECTION', 'DATABASE_URL', 'DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD',
	'DB_DATABASE', 'DB_POOL_MIN', 'DB_POOL_MAX',
] as const;
type Environment = Partial<Record<(typeof names)[number], string>>;

const fixture = JSON.parse(readFileSync(new URL('../fixtures/database-connection-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	cases: Array<{ name: string; environment: Environment; expected?: unknown; error?: string }>;
};

/** Opens the public database service with one owned set of settings and restores the previous environment. */
async function withDatabaseEnvironment(environment: Environment, action: () => Promise<void> | void): Promise<void> {
	const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
	try {
		for (const name of names) {
			const value = environment[name];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		await action();
	} finally {
		try {
			await destroyDatabase();
		} finally {
			for (const name of names) {
				const value = previous[name];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	}
}

test('database configuration resolves the shared endpoints and pool limits', async () => {
	assert.equal(fixture.version, 1);
	for (const entry of fixture.cases) {
		await withDatabaseEnvironment(entry.environment, () => {
			if (entry.error) {
				assert.throws(db, new RegExp(entry.error, 'i'), entry.name);
				return;
			}
			const connection = db();
			const client = connection.client as typeof connection.client & {
				connectionSettings: { host: string; port: number | string; user: string; password: string; database: string; timezone: string };
				pool: { min: number; max: number };
			};
			const options = client.connectionSettings;
			assert.equal(options.timezone, 'Z', entry.name);
			assert.deepEqual({
				dialect: databaseDialectForConnection(connection).name,
				host: options.host, port: Number(options.port), user: options.user,
				password: options.password, database: options.database,
				minimum: client.pool.min, maximum: client.pool.max,
			}, entry.expected, entry.name);
		});
	}
});

const liveURL = process.env.DB3_TEST_CONNECTION_URL;

test('every checked-out database session reads time in UTC', { skip: !liveURL }, async () => {
	const endpoint = new URL(liveURL!);
	assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname));
	const database = decodeURIComponent(endpoint.pathname.slice(1));
	assert.match(database, /^db3_connection_[0-9a-f]+$/);
	const serverZone = process.env.DB3_TEST_CONNECTION_SERVER_ZONE;
	const forms: Environment[] = [
		{ DATABASE_URL: liveURL },
		{
			DB_HOST: endpoint.hostname, DB_PORT: endpoint.port, DB_DATABASE: database,
			DB_USER: decodeURIComponent(endpoint.username), DB_PASSWORD: decodeURIComponent(endpoint.password),
		},
	];
	for (const form of forms) {
		await withDatabaseEnvironment({ ...form, DB_CONNECTION: 'mariadb', DB_POOL_MIN: '2', DB_POOL_MAX: '3' }, async () => {
			const connection = db();
			const held = [];
			try {
				for (let index = 0; index < 3; index++) held.push(await connection.client.acquireConnection());
				const results = await Promise.all(held.map(handle => connection.raw(
					"SELECT CONNECTION_ID() AS id, DATABASE() AS schema_name, @@session.time_zone AS session_zone, @@global.time_zone AS server_zone, CAST('2040-06-12 09:14:21.125' AS DATETIME(3)) AS value",
				).connection(handle))) as Array<[{ id: number; schema_name: string; session_zone: string; server_zone: string; value: Date }[]]>;
				assert.equal(new Set(results.map(([[row]]) => row.id)).size, 3);
				for (const [[row]] of results) {
					assert.equal(row.schema_name, database);
					assert.equal(row.session_zone, '+00:00');
					if (serverZone) assert.equal(row.server_zone, serverZone);
					assert.equal(row.value.toISOString(), '2040-06-12T09:14:21.125Z');
				}
				const waiting = connection.client.acquireConnection();
				try {
					assert.equal(connection.client.pool.numUsed(), 3);
					assert.equal(connection.client.pool.numPendingAcquires(), 1, 'A fourth checkout must wait for a free slot.');
				} finally {
					await connection.client.releaseConnection(held.pop());
					held.push(await waiting);
				}
			} finally {
				for (const handle of held) await connection.client.releaseConnection(handle);
			}
		});
	}
});
