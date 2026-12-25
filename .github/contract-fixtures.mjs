import { execFileSync } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { readdir } from 'node:fs/promises';
import { withModelFieldDatabase } from '../contracts/model-field-database.mjs';

// These probes require peers or a fault injector. Their owning runners are
// contracts/test-ulid-fields.mjs and contracts/test-cache-redis-failures.mjs.
// Both remain mandatory in framework:compatibility:release.
const coordinated = new Set(['ulid-fields.test.ts', 'cache-redis-failures.test.ts']);
const standalone = [];
const auth = [];
for (const name of (await readdir('contracts/tests')).sort()) {
	if (!name.endsWith('.test.ts')) continue;
	if (coordinated.has(name)) {
		console.log('Cross-edition runner required for', name);
		continue;
	}
	const group = name.startsWith('auth-') ? auth : standalone;
	group.push('contracts/tests/' + name);
}

/** Runs the TypeScript fixtures with a clean test process and its assigned infrastructure. */
function verify(paths, environment) {
	if (!paths.length) throw new Error('Expected at least one contract fixture.');
	execFileSync(process.execPath, ['--import', 'tsx', '--test', ...paths], {
		env: { ...process.env, ...environment }, stdio: 'inherit',
	});
}

/**
 * MariaDB in Actions sees the Docker bridge address on a forwarded loopback
 * connection. Keep each temporary account restricted to that one peer and
 * restore its original host before the fixture helper drops the account.
 */
async function verifyAuth(file, { admin, databaseURL }) {
	const env = { DB_CONNECTION: 'mariadb', DATABASE_URL: databaseURL, DB_POOL_MIN: '0', DB_POOL_MAX: '3' };
	const { hostname, username } = new URL(databaseURL);
	const [[{ peer }]] = await admin.query("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS peer");
	if (peer === hostname || peer === 'localhost') return verify([file], env);
	if (process.env.GITHUB_ACTIONS !== 'true' || !isIPv4(peer) || !/^172\.(1[6-9]|2[0-9]|3[01])\./.test(peer)) {
		throw new Error('Unexpected MariaDB test client address.');
	}
	await admin.query('RENAME USER ?@? TO ?@?', [username, hostname, username, peer]);
	try {
		verify([file], env);
	} finally {
		await admin.query('RENAME USER ?@? TO ?@?', [username, peer, username, hostname]);
	}
}

verify(standalone, {});
for (const file of auth) {
	await withModelFieldDatabase('authrecords', fixture => verifyAuth(file, fixture));
}
