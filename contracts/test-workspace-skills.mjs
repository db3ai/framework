import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepare, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...extra] = process.argv.slice(2);
assert.ok(go && rust && extra.length === 0, 'Supply the Go and Rust Notes checkouts.');
const contracts = fileURLToPath(new URL('.', import.meta.url));
const packaged = Boolean(process.env.DB3_NOTES_TEST_TYPESCRIPT_APP);
const env = { ...process.env, DB3_CONTRACTS_DIR: contracts };
const id = 'ai.workspace-skills.v1';

await verifyCompatibilityCase(id, 'TypeScript', () => {
	prepare('TypeScript workspace skills', process.execPath, ['--import', 'tsx', '--test',
		join(contracts, 'tests/workspace-skills.test.ts')], resolve(contracts, '..'), env);
});

await verifyCompatibilityCase(id, 'Go', () => {
	const target = packaged ? 'github.com/db3ai/framework-go/ai' : './ai';
	const test = 'TestSharedWorkspaceSkills';
	const args = ['test', '-mod=readonly', '-count=1', '-json', '-run', `^${test}$`, target];
	const result = execFileSync(packaged ? 'sh' : 'go', packaged ? ['scripts/go.sh', ...args] : args,
		{ cwd: resolve(go), env, encoding: 'utf8', timeout: 180_000 });
	const events = result.trim().split('\n').map(line => JSON.parse(line));
	assert.ok(events.some(event => event.Action === 'pass' && event.Test === test), 'Go did not complete the workspace case.');
});

await verifyCompatibilityCase(id, 'Rust', () => {
	const test = 'workspace_skills_contract::shared_workspace_skills_contract';
	const result = execFileSync('cargo', ['test', '--locked', '-p', 'db3-demo', '--no-default-features',
		'--test', 'workspace_skills', test, '--', '--exact', '--ignored'], {
		cwd: resolve(rust), env, encoding: 'utf8', timeout: 180_000,
	});
	assert.ok(result.includes(`test ${test} ... ok`), 'Rust did not complete the workspace case.');
});
