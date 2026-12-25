import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && (options.length === 0 || options.length === 1 && options[0] === '--packaged'),
	'Usage: node contracts/test-serialization-wire.mjs GO_CHECKOUT RUST_CHECKOUT [--packaged]');
const packaged = options.includes('--packaged');
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = resolve(contracts, '..');
const caseId = 'data.serializer-wire.v1';
const fixtures = ['serialization-v1', 'serialization-diagnostics-v1', 'serialization-numbers-v1',
	'serialization-overflow-v1', 'serialization-depth-v1'];

/** Locates the contract inputs and checks that an installed edition carries the same fixture bytes. */
async function contractDirectory(checkout) {
	if (!packaged) return contracts;
	const installed = resolve(checkout, 'framework-preview/contracts');
	for (const fixture of fixtures) {
		const path = 'fixtures/' + fixture + '.json';
		assert.deepEqual(await readFile(resolve(installed, path)), await readFile(resolve(contracts, path)), fixture);
	}
	return installed;
}

/** Executes one normal test entry point with the edition's selected fixture directory. */
function run(command, args, cwd, directory) {
	const env = { ...process.env, GOWORK: 'off', DB3_CONTRACTS_DIR: directory };
	return execFileSync(command, args, { cwd, env, encoding: 'utf8', timeout: 180_000 });
}

const [goContracts, rustContracts] = await Promise.all([contractDirectory(go), contractDirectory(rust)]);

await verifyCompatibilityCase(caseId, 'TypeScript', () => {
	const output = run(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', 'contracts/tests/serialization.test.ts'],
		typescript, contracts);
	assert.match(output, /^# pass [1-9]\d*$/m);
	assert.match(output, /^# skipped 0$/m);
});

await verifyCompatibilityCase(caseId, 'Go', () => {
	const test = 'TestSharedSerializationContract';
	const args = ['test', '-mod=readonly', '-json', '-count=1', '-run', '^' + test + '$',
		packaged ? 'github.com/db3ai/framework-go/serialization' : './serialization'];
	const output = run(packaged ? 'sh' : 'go', packaged ? ['scripts/go.sh', ...args] : args, go, goContracts);
	const events = output.trim().split('\n').map(line => JSON.parse(line));
	assert.ok(events.some(event => event.Action === 'pass' && event.Test === test), 'Go must execute the named wire contract test.');
});

await verifyCompatibilityCase(caseId, 'Rust', () => {
	const test = packaged ? 'shared::shared_serialization' : 'shared_serialization';
	const output = run('cargo', ['test', '--locked', '--no-default-features', '-p', packaged ? 'db3-demo' : 'db3-app',
		'--test', 'serializer_wire', test, '--', '--exact', '--ignored'], rust, rustContracts);
	assert.ok(output.includes(`test ${test} ... ok`), 'Rust must execute the named wire contract test.');
});
