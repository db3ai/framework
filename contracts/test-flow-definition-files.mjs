import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { reportCompatibilityCase } from './notes-process-fixture.mjs';

const id = 'workflows.flow-definition-files.v1';
const [goPath, rustPath, ...options] = process.argv.slice(2);
assert.ok(goPath && rustPath && options.length <= 1 && options.every(option => option === '--packaged'),
	'Usage: node contracts/test-flow-definition-files.mjs GO_CHECKOUT RUST_CHECKOUT [--packaged]');
const packed = options.includes('--packaged');
const installed = process.env.DB3_NOTES_TEST_TYPESCRIPT_APP;
assert.equal(Boolean(installed), packed, 'Use all three installed editions together.');
const [go, rust] = await Promise.all([goPath, rustPath].map(path => realpath(path)));
const contracts = fileURLToPath(new URL('./', import.meta.url));
const execute = promisify(execFile);
const editions = ['TypeScript', 'Go', 'Rust'];
const marker = 'DB3_FLOW_FILE ';

/** Runs a bounded build, metadata query or store operation and preserves tool diagnostics. */
async function tool(command, args, cwd, { env = process.env, timeout = 240_000 } = {}) {
	try {
		return (await execute(command, args, { cwd, env, timeout, maxBuffer: 8 * 1024 * 1024 })).stdout;
	} catch (error) {
		throw new Error([error.message, error.stderr, error.stdout].filter(Boolean).join('\n'), { cause: error });
	}
}

/** Selects the Go package and builds a single probe for all the file operations. */
async function buildGo(scratch) {
	const module = 'github.com/db3ai/framework-go/flows';
	const command = packed ? 'sh' : 'go';
	const prefix = packed ? ['scripts/go.sh'] : [];
	if (packed) {
		const selected = JSON.parse(await tool(command, [...prefix, 'list', '-mod=readonly', '-json', module], go));
		assert.equal(selected.ImportPath, module);
		assert.equal(selected.Module.Replace, undefined);
		assert.ok(selected.Dir.startsWith(join(go, '.db3/go-modules') + sep), 'Use the installed Go module.');
	}
	const binary = join(scratch, process.platform === 'win32' ? 'go-flow-file.exe' : 'go-flow-file');
	await tool(command, [...prefix, 'test', '-mod=readonly', '-c', '-o', binary, packed ? module : './flows'], go);
	return [binary, ['-test.run=^TestWorkflowFileProbe$', '-test.v'], go];
}

/** Builds the Rust test against the exact crate selected by the source or generated project. */
async function buildRust() {
	const testName = packed ? 'db3_graph_file_contract' : 'graph_file_store';
	const manifest = join(rust, 'Cargo.toml');
	let wrapper;
	let originalManifest;
	try {
		if (packed) {
			const identity = (await tool('cargo', ['pkgid', '-p', 'db3-app'], rust)).trim();
			assert.match(identity, /^path\+file:.*#/);
			const crate = fileURLToPath(identity.slice('path+'.length, identity.lastIndexOf('#')));
			assert.equal(dirname(crate), join(rust, 'framework-preview/crates'), 'Use the extracted Rust crate.');
			const tests = join(rust, 'tests');
			const source = relative(tests, join(crate, 'src/flows/tests/graph_file_store.rs')).split(sep).join('/');
			const path = join(tests, `${testName}.rs`);
			await writeFile(path, `#[path = ${JSON.stringify(source)}]\nmod graph_file_store;\n`, { flag: 'wx' });
			wrapper = path;
			originalManifest = await readFile(manifest, 'utf8');
			await writeFile(manifest, originalManifest + `\n[[test]]\nname = "${testName}"\npath = "tests/${testName}.rs"\n`);
		}
		const output = await tool('cargo', ['test', '--locked', '-p', packed ? 'db3-demo' : 'db3-app',
			'--no-default-features', '--test', testName, '--no-run', '--message-format=json'], rust);
		const artifact = output.trim().split('\n').map(line => JSON.parse(line))
			.find(message => message.reason === 'compiler-artifact' && message.target.name === testName && message.executable);
		assert.ok(artifact, 'Cargo did not report the workflow file test executable.');
		return [artifact.executable, ['shared_flow_file_probe', '--ignored', '--nocapture'], rust];
	} finally {
		try {
			if (originalManifest !== undefined) await writeFile(manifest, originalManifest);
		} finally {
			if (wrapper) await rm(wrapper);
		}
	}
}

/** Sends one portable operation to a public module and reads its single result. */
async function call([command, args, cwd], directory, request) {
	const output = await tool(command, args, cwd, {
		env: { ...process.env, DB3_FLOW_FILE_PROBE: JSON.stringify({ ...request, directory }) },
		timeout: 15_000,
	});
	const results = output.split('\n').filter(line => line.startsWith(marker));
	assert.equal(results.length, 1, output);
	return JSON.parse(results[0].slice(marker.length));
}

/** Checks that the file bytes and revision are shared by every reader. */
async function verifyReaders(probes, directory, graph, path, revision) {
	const contents = await readFile(join(directory, path));
	assert.equal(createHash('sha256').update(contents).digest('hex'), revision);
	assert.match(contents.toString(), /^\{\n\t"schemaVersion": 2,/);
	assert.equal(contents.at(-1), 10);
	const expected = { ...graph, layout: { normalise: [5, -3], route: [0, 0] } };
	assert.deepEqual(JSON.parse(contents), expected);
	for (const probe of probes) {
		const result = await call(probe, directory, { operation: 'read', id: graph.id });
		assert.deepEqual(result, { value: { definition: expected, path, revision } });
		assert.deepEqual(Object.keys(result.value.definition.steps), Object.keys(graph.steps), 'Retain named step order.');
		assert.equal(Object.hasOwn(result.value.definition.inputs.body, 'default'), false);
		assert.equal(result.value.definition.outputs.review.value, null);
	}
}

/** Rotates editors across the same directory and verifies failed saves preserve the winning bytes. */
async function verifySharedDirectory(probes, directory) {
	const graph = JSON.parse(await readFile(join(contracts, 'fixtures/note-intake.flow.json'), 'utf8'));
	graph.layout = { normalise: [4.5, -3.5], route: [0, -0.5] };
	graph.steps.normalise.attach = { review: null, text: '<content>' };
	graph.inputs.visibility.editor = { example: null };
	graph.outputs.review.value = null;
	const path = 'reviews/drafts/notes.flow.json';
	for (const probe of probes) {
		assert.deepEqual(await call(probe, directory, { operation: 'list' }), { value: [] });
		assert.deepEqual(await call(probe, directory, { operation: 'read', id: graph.id }), { value: null });
	}
	let revision;
	for (const [index, probe] of probes.entries()) {
		graph.title = `Review from ${editions[index]}`;
		graph.name = `note-review-${index}`;
		const saved = await call(probe, directory, {
			operation: 'write', definition: graph,
			path: index ? 'ignored-after-rename.flow.json' : 'reviews\\.\\drafts//notes.flow.json',
			createOnly: index === 0, revision,
		});
		assert.ok(saved.value, JSON.stringify(saved));
		assert.equal(saved.value.path, path);
		revision = saved.value.revision;
		await verifyReaders(probes, directory, graph, path, revision);
	}
	await writeFile(join(directory, 'non-flow.json'), 'ignore me');
	const second = { ...graph, id: '01JD7V0Q8M4V7K9R2S6T3W5X1Z', name: 'first-review' };
	const secondPath = 'first-review.flow.json';
	for (const probe of probes) {
		assert.deepEqual(await call(probe, directory, { operation: 'write', definition: graph, createOnly: true }), { error: 'conflict' });
		assert.deepEqual(await call(probe, directory, { operation: 'write', definition: second, path }), { error: 'conflict' });
		assert.deepEqual(await call(probe, directory, {
			operation: 'write', definition: second, path: '../outside.flow.json',
		}), { error: 'invalid' });
	}
	const created = await call(probes[1], directory, { operation: 'write', definition: second, createOnly: true });
	assert.equal(created.value.path, secondPath);
	for (const probe of probes) {
		assert.deepEqual(await call(probe, directory, { operation: 'list' }), { value: [
			{ id: second.id, name: second.name, path: secondPath, revision: created.value.revision },
			{ id: graph.id, name: graph.name, path, revision },
		] });
	}
	const lock = join(directory, '.db3-flow-write.lock');
	await mkdir(lock);
	try {
		for (const probe of probes) {
			assert.deepEqual(await call(probe, directory, { operation: 'write', definition: graph, revision }), { error: 'conflict' });
		}
		await verifyReaders(probes, directory, graph, path, revision);
	} finally {
		await rm(lock, { recursive: true });
	}

	const writes = probes.map((probe, index) => call(probe, directory, {
		operation: 'write', definition: { ...graph, title: `Concurrent ${editions[index]}` }, revision,
	}));
	const results = await Promise.allSettled(writes);
	const outcomes = results.map(result => {
		if (result.status === 'rejected') throw result.reason;
		return result.value;
	});
	assert.equal(outcomes.filter(result => result.error === 'conflict').length, 2);
	const [winner] = outcomes.filter(result => result.value);
	assert.ok(winner, JSON.stringify(outcomes));
	graph.title = winner.value.definition.title;
	await verifyReaders(probes, directory, graph, path, winner.value.revision);

	const humanEdit = Buffer.concat([await readFile(join(directory, path)), Buffer.from('\n')]);
	await writeFile(join(directory, path), humanEdit);
	const humanRevision = createHash('sha256').update(humanEdit).digest('hex');
	assert.notEqual(humanRevision, winner.value.revision);
	for (const probe of probes) {
		assert.deepEqual(await call(probe, directory, {
			operation: 'write', definition: graph, revision: winner.value.revision,
		}), { error: 'conflict' });
	}
	await verifyReaders(probes, directory, graph, path, humanRevision);
	assert.deepEqual(await readFile(join(directory, path)), humanEdit);
}

const scratch = await mkdtemp(join(tmpdir(), 'db3-flow-file-'));
let installedProbe;
try {
	for (const edition of editions) reportCompatibilityCase(id, edition, 'started');
	const root = installed ?? resolve(contracts, '..');
	let probe = join(contracts, 'tests/flow-file-probe.ts');
	if (installed) {
		const dependency = createRequire(join(installed, 'package.json'));
		const entry = await realpath(dependency.resolve('@db3.ai/app/flows'));
		assert.ok(entry.startsWith(join(installed, 'node_modules/@db3.ai/app') + sep), 'Use the installed TypeScript package.');
		installedProbe = await mkdtemp(join(installed, 'flow-file-probe-'));
		await copyFile(probe, join(installedProbe, 'probe.ts'));
		probe = join(installedProbe, 'probe.ts');
	}
	const probes = [
		[process.execPath, ['--import', 'tsx', probe], root],
		await buildGo(scratch),
		await buildRust(),
	];
	await verifySharedDirectory(probes, join(scratch, 'sources'));
	for (const edition of editions) reportCompatibilityCase(id, edition, 'passed');
} finally {
	try {
		if (installedProbe) await rm(installedProbe, { recursive: true, force: true });
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
