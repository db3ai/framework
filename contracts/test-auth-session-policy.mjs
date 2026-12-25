import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { withGoAuthDatabase } from './go-auth-test-database.mjs';
import { typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goProject, rustProject, flag, ...extra] = process.argv.slice(2);
assert.ok(goProject && rustProject && !extra.length && (!flag || flag === '--packaged'),
	'Usage: node contracts/test-auth-session-policy.mjs GO_CHECKOUT RUST_CHECKOUT [--packaged]');
const packaged = flag === '--packaged';
const contracts = fileURLToPath(new URL('.', import.meta.url));
const framework = resolve(contracts, '..');
const sourceTest = 'packages/app/src/auth/tests/sessionRevocation.test.ts';
const caseId = 'auth.session-and-recovery-deadlines.v1';
const titles = [
	'persists the shared absolute, relative and absent session deadlines',
	'honors the shared recovery proof deadlines in standalone and transactional issuance',
];
const goTests = ['TestSharedPasswordResetDeadlines', 'TestSharedSessionDeadlines', 'TestTrustedSessionIssuance'];
const deadlineFixtures = ['session-expiry-v1.json', 'password-reset-expiry-v1.json'];
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname),
	'Use a disposable MariaDB server on loopback.');
database.protocol = 'mysql:';
const environment = {
	...process.env, DB3_TEST_DATABASE_URL: database.href, DATABASE_URL: database.href, DB_CONNECTION: 'mariadb',
	GOWORK: 'off', GOFLAGS: [process.env.GOFLAGS, '-modcacherw'].filter(Boolean).join(' '),
};
const command = promisify(execFile);

/** Runs a focused integration command and forwards its diagnostics if it fails. */
async function run(commandName, args, cwd, env = environment) {
	try {
		const result = await command(commandName, args, { cwd, env, maxBuffer: 4 * 1024 * 1024, timeout: 240_000 });
		return result.stdout;
	} catch (error) {
		process.stdout.write(error.stdout ?? '');
		process.stderr.write(error.stderr ?? '');
		throw error;
	}
}

/** Uses the identical fixture bytes shipped with each generated project. */
async function verifyFixtures(directory) {
	for (const fixture of deadlineFixtures) {
		const path = join('fixtures', fixture);
		assert.deepEqual(await readFile(join(directory, path)), await readFile(join(contracts, path)), fixture);
	}
}

/** Runs the existing TypeScript deadline assertions using source or extracted npm package exports. */
async function verifyTypeScript() {
	const harness = await mkdtemp(join(tmpdir(), 'db3-auth-policy-'));
	try {
		let project = join(framework, 'packages/app');
		let test = 'src/auth/tests/sessionRevocation.test.ts';
		let config = 'vitest.config.ts';
		const npmProject = packaged ? typescriptNotesProject().cwd : framework;
		const require = createRequire(join(npmProject, 'package.json'));
		if (packaged) {
			assert.ok(process.env.DB3_NOTES_TEST_TYPESCRIPT_APP, 'Supply an installed TypeScript Notes project.');
			const modules = join(npmProject, 'node_modules');
			const auth = await realpath(require.resolve('@db3.ai/app/auth'));
			assert.ok(auth.startsWith(join(modules, '@db3.ai/app') + sep), 'Resolve Auth from the installed framework.');
			await verifyFixtures(join(npmProject, 'contracts'));
			project = harness;
			test = sourceTest;
			config = 'vitest.config.mjs';
			await mkdir(dirname(join(project, test)), { recursive: true });
			await copyFile(join(framework, sourceTest), join(project, test));
			await symlink(modules, join(project, 'node_modules'), 'junction');
			await symlink(join(npmProject, 'contracts'), join(project, 'contracts'), 'junction');
			await writeFile(join(project, config), 'export default { test: { include: [' + JSON.stringify(test) + '] } };\n');
		}
		const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
		const report = join(harness, 'results.json');
		await run(process.execPath, [vitest, 'run', '--config', config, '--configLoader', 'runner', '--maxWorkers=1',
			'--reporter=json', '--outputFile', report, '--testNamePattern', titles.join('|'), test], project);
		const results = JSON.parse(await readFile(report, 'utf8')).testResults.flatMap(suite => suite.assertionResults);
		assert.deepEqual(results.filter(item => item.status === 'passed').map(item => item.title).sort(), [...titles].sort());
	} finally {
		await rm(harness, { recursive: true, force: true });
	}
}

/** Creates the Go test driver's disposable anchor and checks all direct issuer and deadline cases. */
async function verifyGo() {
	return withGoAuthDatabase(database, async dsn => {
		const fixtures = packaged ? resolve(goProject, 'framework-preview/contracts') : contracts;
		if (packaged) await verifyFixtures(fixtures);
		const events = await run(packaged ? 'sh' : 'go', [
			...(packaged ? ['scripts/go.sh'] : []), 'test', '-mod=readonly', '-count=1', '-json',
			'-run', '^(' + goTests.join('|') + ')$', packaged ? 'github.com/db3ai/framework-go/auth' : './auth',
		], goProject, {
			...environment, DB3_CONTRACTS_DIR: fixtures,
			DB3_TEST_DSN: dsn,
		});
		const passed = events.trim().split('\n').map(line => JSON.parse(line))
			.filter(event => event.Action === 'pass' && event.Test).map(event => event.Test).sort();
		assert.deepEqual(passed, goTests);
	});
}

/** Runs the same Rust integration module against the source library and the crate selected by Notes. */
async function verifyRust() {
	const fixtures = packaged ? resolve(rustProject, 'framework-preview/contracts') : contracts;
	if (packaged) await verifyFixtures(fixtures);
	const output = await run('cargo', ['test', '--locked', '-p', packaged ? 'db3-demo' : 'db3-app',
		'--no-default-features', '--test', packaged ? 'auth_policy' : 'auth_runtime', 'deadlines', '--', '--include-ignored',
		'--test-threads=1'], rustProject, { ...environment, DB3_CONTRACTS_DIR: fixtures });
	for (const name of ['shared_password_reset_deadlines', 'shared_session_deadlines']) {
		assert.match(output, new RegExp('^test (?:auth_runtime::)?\\w+::' + name + ' \\.\\.\\. ok$', 'm'));
	}
}

await verifyCompatibilityCase(caseId, 'TypeScript', verifyTypeScript);
await verifyCompatibilityCase(caseId, 'Go', verifyGo);
await verifyCompatibilityCase(caseId, 'Rust', verifyRust);
