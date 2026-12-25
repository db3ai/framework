import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { withGoAuthDatabase } from './go-auth-test-database.mjs';
import { withModelFieldDatabase } from './model-field-database.mjs';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';

const checkout = fileURLToPath(new URL('../', import.meta.url));
const contracts = join(checkout, 'contracts');
const [go, rust, ...options] = process.argv.slice(2);
const cases = new Map([
	['--password-hash', {
		caseId: 'auth.password-hash.v1',
		typescriptTest: 'auth-password-hash',
		typescriptName: 'application password verification accepts prior credential formats',
		goTest: 'TestSharedApplicationPasswordHash',
		rustModule: 'password_hash',
		rustTest: 'shared_application_password_hash',
	}],
	['--password-provider', {
		caseId: 'auth.password-provider-driver.v1',
		typescriptTest: 'auth-password-provider',
		typescriptName: 'application-owned password providers reuse the account and session contract',
		goTest: 'TestSharedPasswordProvider',
		rustModule: 'password_provider',
		rustTest: 'shared_password_provider',
	}],
	[undefined, {
		caseId: 'auth.app-owned-tables.v1',
		typescriptTest: 'auth-persistence',
		typescriptName: 'app-owned authentication models preserve scoped state across reopening and recovery',
		goTest: 'TestSharedAuthPersistence',
		rustModule: 'persistence',
		rustTest: 'shared_auth_persistence_uses_app_owned_relations',
	}],
	['--session-model', {
		caseId: 'auth.session-record-model.v1',
		typescriptTest: 'auth-session-model',
		typescriptName: 'session persistence runs the application record model during issuance and use',
		goTest: 'TestSharedAuthSessionModel',
		rustModule: 'session_model',
		rustTest: 'shared_auth_session_model_runs_app_behavior',
	}],
	['--provider-model', {
		caseId: 'auth.provider-record-model.v1',
		typescriptTest: 'auth-provider-model',
		typescriptName: 'provider persistence runs the application model on verified sign-in and credential changes',
		goTest: 'TestSharedAuthProviderModel',
		rustModule: 'provider_model',
		rustTest: 'shared_auth_provider_model_runs_app_behavior',
	}],
	['--recovery-model', {
		caseId: 'auth.recovery-record-model.v1',
		typescriptTest: 'auth-recovery-model',
		typescriptName: 'recovery persistence runs the app model on the proof issuance transaction',
		goTest: 'TestSharedAuthRecoveryModel',
		rustModule: 'recovery_model',
		rustTest: 'shared_auth_recovery_model_runs_issuance_behavior',
	}],
	['--two-factor-model', {
		caseId: 'auth.two-factor-record-model.v1',
		typescriptTest: 'auth-two-factor-model',
		typescriptName: 'two-factor persistence runs the application model across the account lifecycle',
		goTest: 'TestSharedAuthTwoFactorModel',
		rustModule: 'two_factor_model',
		rustTest: 'shared_auth_two_factor_model_runs_account_lifecycle',
	}],
	['--request-scope', {
		caseId: 'auth.request-scope.v1',
		typescriptTest: 'auth-request-scope',
		typescriptName: 'request-scoped bearer checks coalesce, retry and observe committed revocation',
		goTest: 'TestSharedAuthRequestScope',
		rustModule: 'request_scope',
		rustTest: 'shared_auth_request_scope',
	}],
]);
const selection = options.filter(option => option !== '--packaged');
assert.ok(!go && !rust || go && rust
	&& new Set(options).size === options.length && selection.length <= 1 && cases.has(selection[0]),
	'Usage: node contracts/test-auth-persistence.mjs [GO_CHECKOUT RUST_CHECKOUT [--session-model | --provider-model | --recovery-model | --two-factor-model | --request-scope | --password-hash | --password-provider] [--packaged]]');
const packaged = options.includes('--packaged');
const { caseId, typescriptTest, typescriptName, goTest, rustModule, rustTest } = cases.get(selection[0]);
const fixture = `fixtures/${typescriptTest}-v1.json`;
const execute = promisify(execFile);
const env = { ...process.env, OPENAI_API_KEY: '', DB3_AI_API_KEY: '' };

/** Runs one edition's real test command and returns its assertion output. */
async function run(command, parameters, cwd, environment) {
	try {
		return (await execute(command, parameters, { cwd, env: environment, maxBuffer: 4 * 1024 * 1024, timeout: 240_000 })).stdout;
	} catch (error) {
		process.stdout.write(error.stdout ?? '');
		process.stderr.write(error.stderr ?? '');
		throw error;
	}
}

/** Checks the native starter's fixture bytes before testing its installed dependencies. */
async function fixtureRoot(project) {
	if (!packaged) return contracts;
	const directory = resolve(project, 'framework-preview/contracts');
	assert.deepEqual(await readFile(join(directory, fixture)), await readFile(join(contracts, fixture)));
	return directory;
}

/** Exercises Auth persistence through the TypeScript package selected by the project. */
async function verifyTypeScript() {
	if (packaged) {
		const require = createRequire(join(checkout, 'package.json'));
		const framework = await realpath(require.resolve('@db3.ai/app/auth'));
		assert.ok(framework.startsWith(join(await realpath(checkout), 'node_modules/@db3.ai/app') + sep));
	}
	await withModelFieldDatabase('authrecords', async ({ databaseURL }) => {
		const output = await run(process.execPath, [
			'--import', 'tsx', '--test', '--test-reporter=tap', `contracts/tests/${typescriptTest}.test.ts`,
		], checkout, {
			...env, DB_CONNECTION: 'mariadb', DATABASE_URL: databaseURL, DB_POOL_MIN: '0', DB_POOL_MAX: '3',
		});
		assert.ok(output.split('\n').includes(`ok 1 - ${typescriptName}`), output);
	});
}

/** Exercises the Go storage binding with the source or installed Auth package. */
async function verifyGo() {
	await withGoAuthDatabase(process.env.DB3_TEST_DATABASE_URL, async dsn => {
		const output = await run(packaged ? 'sh' : 'go', [
			...(packaged ? ['scripts/go.sh'] : []), 'test', '-mod=readonly', '-count=1', '-json',
			'-run', `^${goTest}$`, packaged ? 'github.com/db3ai/framework-go/auth' : './auth',
		], go, {
			...env, DB3_TEST_DSN: dsn, DB3_CONTRACTS_DIR: await fixtureRoot(go),
		});
		const passed = output.trim().split('\n').map(line => JSON.parse(line))
			.filter(event => event.Action === 'pass' && event.Test).map(event => event.Test);
		assert.deepEqual(passed, [goTest]);
	});
}

/** Runs the Rust relation lifecycle against the library selected by the Native Notes project. */
async function verifyRust() {
	if (packaged) {
		const crates = pathToFileURL(join(await realpath(rust), 'framework-preview/crates')).href;
		const identity = await run('cargo', ['pkgid', '-p', 'db3-app'], rust, env);
		assert.match(identity, /#db3-app@\d+\.\d+\.\d+$/m);
		assert.ok(identity.startsWith('path+' + crates + '/db3-app-'));
	}
	const output = await run('cargo', [
		'test', '--locked', '-p', packaged ? 'db3-demo' : 'db3-app', '--no-default-features',
		'--test', packaged ? 'auth_policy' : 'auth_runtime', rustTest,
		'--', '--ignored', '--test-threads=1',
	], rust, { ...env, DB3_CONTRACTS_DIR: await fixtureRoot(rust) });
	assert.ok(output.split('\n').includes(`test ${packaged ? 'auth_runtime::' : ''}${rustModule}::${rustTest} ... ok`), output);
}

await verifyCompatibilityCase(caseId, 'TypeScript', verifyTypeScript);
if (go && rust) {
	await verifyCompatibilityCase(caseId, 'Go', verifyGo);
	await verifyCompatibilityCase(caseId, 'Rust', verifyRust);
}
