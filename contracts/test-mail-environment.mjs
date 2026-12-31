import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goPath, rustPath, ...options] = process.argv.slice(2);
assert.ok(goPath && rustPath && options.length <= 1 && options.every(option => option === '--packaged'),
	'Usage: node contracts/test-mail-environment.mjs GO_CHECKOUT RUST_CHECKOUT [--packaged]');
const packed = options.includes('--packaged');
const installed = process.env.DB3_NOTES_TEST_TYPESCRIPT_APP;
assert.equal(Boolean(installed), packed, 'Use the three generated projects together.');
const [go, rust] = await Promise.all([goPath, rustPath].map(path => realpath(path)));
const contracts = fileURLToPath(new URL('./', import.meta.url));
const fixturePath = 'fixtures/mail-environment-v1.json';
const probePath = 'tests/mail-environment.test.ts';
const fixture = JSON.parse(await readFile(join(contracts, fixturePath), 'utf8'));
const env = { ...process.env, DB3_CONTRACTS_DIR: contracts };

/** Runs one test or dependency query and includes its diagnostic on failure. */
function tool(command, args, cwd) {
	const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 240_000, maxBuffer: 2 * 1024 * 1024 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, [result.stdout, result.stderr].join('\n'));
	return result.stdout;
}

/** Runs the regular TypeScript probe beside the source modules or the installed npm archive. */
async function verifyTypeScript() {
	const project = installed ?? resolve(contracts, '..');
	const scratch = installed ? await mkdtemp(join(project, 'mail-environment-')) : undefined;
	try {
		if (scratch) {
			const app = createRequire(join(project, 'package.json'));
			const entry = await realpath(app.resolve('@db3.ai/app/mail'));
			assert.ok(entry.startsWith(join(project, 'node_modules/@db3.ai/app') + sep), 'Use the installed mail package.');
			for (const file of [probePath, fixturePath]) {
				await mkdir(dirname(join(scratch, file)), { recursive: true });
				await copyFile(join(contracts, file), join(scratch, file));
			}
		}
		const output = tool(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', join(scratch ?? contracts, probePath)], project);
		assert.match(output, new RegExp(`^# pass ${fixture.cases.length}$`, 'm'));
	} finally {
		if (scratch) await rm(scratch, { recursive: true, force: true });
	}
}

/** Verifies Go's public dependency and runs the existing mail tests from that module. */
function verifyGo() {
	const module = 'github.com/db3ai/framework-go/mail';
	const command = packed ? 'sh' : 'go';
	const prefix = packed ? ['scripts/go.sh'] : [];
	if (packed) {
		const selected = JSON.parse(tool(command, [...prefix, 'list', '-mod=readonly', '-json', module], go));
		assert.equal(selected.ImportPath, module);
		assert.equal(selected.Module.Replace, undefined);
		assert.ok(selected.Dir.startsWith(join(go, '.db3/go-modules') + sep), 'Use the mail copy from the generated module proxy.');
	}
	const output = tool(command, [...prefix, 'test', '-mod=readonly', '-count=1', '-v', '-run', '^TestMailEnvironmentContract$', packed ? module : './mail'], go);
	assert.equal([...output.matchAll(/^=== RUN\s+TestMailEnvironmentContract\//gm)].length, fixture.cases.length);
}

/** Compiles the crate's external mail test against the same dependency used by the generated app. */
async function verifyRust() {
	const testName = packed ? 'db3_mail_environment_contract' : 'mail_environment';
	const testArguments = ['test', '--locked', '-p', packed ? 'db3-demo' : 'db3-app', '--no-default-features',
		'--test', testName, 'shared_mail_environment_contract', '--', '--ignored'];
	const manifest = join(rust, 'Cargo.toml');
	let wrapper;
	let originalManifest;
	try {
		if (packed) {
			const identity = tool('cargo', ['pkgid', '-p', 'db3-app'], rust).trim();
			assert.match(identity, /^path\+file:.*#/);
			const crate = fileURLToPath(identity.slice('path+'.length, identity.lastIndexOf('#')));
			assert.equal(dirname(crate), join(rust, 'framework-preview/crates'), 'Use the extracted framework crate.');
			const tests = join(rust, 'tests');
			const source = relative(tests, join(crate, 'src/mail/tests/environment.rs')).split(sep).join('/');
			const path = join(tests, `${testName}.rs`);
			await writeFile(path, `#[path = ${JSON.stringify(source)}]\nmod mail_environment;\n`, { flag: 'wx' });
			wrapper = path;
			originalManifest = await readFile(manifest, 'utf8');
			await writeFile(manifest, originalManifest + `\n[[test]]\nname = "${testName}"\npath = "tests/${testName}.rs"\n`);
		}
		const output = tool('cargo', testArguments, rust);
		assert.match(output, /1 passed; 0 failed; 0 ignored/);
	} finally {
		try {
			if (originalManifest !== undefined) await writeFile(manifest, originalManifest);
		} finally {
			if (wrapper) await rm(wrapper);
		}
	}
}

const id = 'workflows.mail-environment.v1';
await verifyCompatibilityCase(id, 'TypeScript', verifyTypeScript);
await verifyCompatibilityCase(id, 'Go', verifyGo);
await verifyCompatibilityCase(id, 'Rust', verifyRust);
