import { execFileSync } from 'node:child_process';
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

verify(standalone, {});
for (const file of auth) {
	await withModelFieldDatabase('authrecords', async ({ databaseURL }) => {
		verify([file], { DB_CONNECTION: 'mariadb', DATABASE_URL: databaseURL, DB_POOL_MIN: '0', DB_POOL_MAX: '3' });
	});
}
