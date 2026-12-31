import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { prepare } from './notes-process-fixture.mjs';

const [cloudCheckout, goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(cloudCheckout && goCheckout && rustCheckout && !options.length,
	'Usage: node contracts/test-cloud-native-table-design.mjs CLOUD_CHECKOUT GO_CHECKOUT RUST_CHECKOUT');
const login = new URL(process.env.DB3_TEST_DATABASE_URL ?? 'invalid:');
assert.ok(['mysql:', 'mariadb:'].includes(login.protocol) && ['127.0.0.1', 'localhost'].includes(login.hostname),
	'Provide a disposable loopback MariaDB login in DB3_TEST_DATABASE_URL.');
const root = await mkdtemp(resolve(tmpdir(), 'db3-cloud-design-contract-'));
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const goPlanner = resolve(root, 'go-table-plan');
const goNotes = resolve(root, 'go-notes');
try {
	prepare('Go table planner build', 'go', ['build', '-o', goPlanner, './cmd/db3-table-plan'], go);
	prepare('Go Notes build', 'go', ['build', '-o', goNotes, './cmd/db3-notes'], go);
	prepare('Rust table planner build', 'cargo', ['build', '--locked', '-p', 'db3-app', '--no-default-features', '--bin', 'db3-table-plan'], rust);
	prepare('Rust Notes build', 'cargo', ['build', '--locked', '-p', 'db3-demo'], rust);
	const rustTarget = resolve(rust, 'target/debug');
	const env = {
		PATH: process.env.PATH, NODE_ENV: 'test', OPENAI_AGENTS_TRACING_DISABLED: 'true',
		DB3_TEST_DATABASE_URL: login.toString(),
		DB3_TEST_GO_TABLE_PLANNER: goPlanner, DB3_TEST_GO_NOTES: goNotes, DB3_TEST_GO_PROJECT: go,
		DB3_TEST_RUST_TABLE_PLANNER: resolve(rustTarget, 'db3-table-plan'),
		DB3_TEST_RUST_NOTES: resolve(rustTarget, 'db3-demo'), DB3_TEST_RUST_PROJECT: rust,
	};
	prepare('Cloud native table design contract', process.execPath, [
		'--preserve-symlinks', '--import', 'tsx', '--test', 'apps/deployments/tests/NativeTableDesigns.test.mjs',
	], resolve(cloudCheckout), env);
} finally {
	await rm(root, { recursive: true, force: true });
}
