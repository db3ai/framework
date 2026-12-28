import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { casesForChanges, describeChanges } from './compatibility-changes.mjs';
import { requiresCloudCheckout, workflowSourceEvidence } from './workflow-evidence.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const suites = {
	requests: 'requests',
	data: 'data',
	realtime: 'realtime',
	workflows: 'workflow',
	cloud: 'cloud',
	ai: 'ai',
	auth: 'auth',
};
const editions = { typescript: 'TypeScript', go: 'Go', rust: 'Rust' };

/** Loads case IDs and the digest of each suite's authoritative contract catalogue. */
async function readSuites(typescript) {
	const known = new Set();
	const sections = [];
	for (const [name, catalogue] of Object.entries(suites)) {
		const path = `contracts/fixtures/${catalogue}-cases-v1.json`;
		const text = await readFile(join(typescript, path), 'utf8');
		const { format, cases } = JSON.parse(text);
		assert.equal(format, 1, `Unsupported catalogue format for ${name}.`);
		assert.ok(Array.isArray(cases) && cases.length, `No compatibility cases for ${name}.`);
		for (const { id } of cases) {
			assert.match(id, new RegExp(`^${name}\\.[a-z][a-z\\d-]*\\.v\\d+$`));
			assert.ok(!known.has(id), `Duplicate compatibility case ${id}.`);
			known.add(id);
		}
		sections.push({ name, cases, catalogue: { path, sha256: createHash('sha256').update(text).digest('hex') } });
	}
	return { sections, known };
}

/** Limits a change check to the requested contracts while keeping the release check exhaustive. */
function selectSuites({ sections, known }, options) {
	const { all, section = [], case: cases = [] } = options;
	assert.equal([all, section.length, cases.length].filter(Boolean).length, 1,
		'Choose --all, --section NAME or --case CASE_ID.');
	assert.equal(new Set(section).size, section.length, 'Select each section once.');
	assert.equal(new Set(cases).size, cases.length, 'Select each case once.');
	for (const name of section) assert.ok(Object.hasOwn(suites, name), `Unknown section ${name}. Use --list.`);
	for (const id of cases) assert.ok(known.has(id), `Unknown case ${id}. Use --list.`);
	return sections.map(suite => all || section.includes(suite.name) ? suite : {
		...suite, cases: suite.cases.filter(({ id }) => cases.includes(id)),
	}).filter(suite => suite.cases.length);
}

/** Requires one completed result for every selected edition in both build modes. */
function checkProof(proof, suite) {
	assert.equal(proof.format, 1, `Unsupported evidence format for ${suite.name}.`);
	assert.equal(proof.status, 'passed', `${suite.name} did not finish successfully.`);
	assert.deepEqual(proof.catalog, suite.catalogue, `${suite.name} used a different catalogue.`);
	assert.deepEqual(proof.cases.map(({ id }) => id), suite.cases.map(({ id }) => id));
	for (const [index, { source, packaged }] of proof.cases.entries()) {
		const required = suite.cases[index].editions ?? Object.values(editions);
		const passed = Object.fromEntries(required.map(edition => [edition, 'passed']));
		assert.deepEqual(source, passed, `Missing source proof for ${suite.cases[index].id}.`);
		assert.deepEqual(packaged, passed, `Missing package proof for ${suite.cases[index].id}.`);
	}
}

/** Returns the source and base-package identity that must agree across every selected suite. */
function candidateIdentity(proof) {
	const sources = Object.fromEntries(Object.keys(editions).map(name => [name, proof.sources[name]]));
	const { native, typescript, go, rust } = proof.artifacts;
	for (const digest of [native.manifestSha256, native.sha256, typescript.pure.sha256, typescript.app.sha256,
		typescript.create.sha256, typescript['billing-stripe'].sha256, typescript['notifications-intercom'].sha256, go, rust,
		...Object.values(sources).map(source => source.sha256)]) assert.match(digest, /^[a-f\d]{64}$/);
	return { sources, artifacts: { native, typescript, go, rust }, toolchains: proof.toolchains };
}

/** Runs one section against disposable services and reads its immutable evidence file. */
async function runSuite(suite, { typescript, go, rust, peer, report, env }) {
	const file = `${suite.name}.json`;
	const path = join(report, file);
	const args = [`contracts/check-${suite.name}.mjs`, go, rust, '--report', path];
	for (const { id } of suite.cases) args.push('--case', id);
	if (suite.cases.some(item => item.requires === 'native-peer')) args.push('--peer-release', peer);
	const child = spawnSync(process.execPath, args, { cwd: typescript, env, stdio: 'inherit' });
	if (child.error) throw child.error;
	assert.equal(child.status, 0, `${suite.name} stopped before all cases passed. See ${path}.`);
	const bytes = await readFile(path);
	const proof = JSON.parse(bytes);
	checkProof(proof, suite);
	return { proof, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** Plans or runs the shared gates with optional paths supplied by the local parity workspace. */
export async function runCompatibility(args = process.argv.slice(2), defaults = {}) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			all: { type: 'boolean' }, section: { type: 'string', multiple: true }, case: { type: 'string', multiple: true },
			change: { type: 'string', multiple: true }, base: { type: 'string', multiple: true }, plan: { type: 'boolean' },
			list: { type: 'boolean' }, help: { type: 'boolean' }, report: { type: 'string' }, 'peer-release': { type: 'string' },
			'keep-packages': { type: 'boolean' },
		},
	});
	if (values.help) {
		console.log('node contracts/check-compatibility.mjs [TYPESCRIPT GO RUST] --list\n'
			+ 'node contracts/check-compatibility.mjs [TYPESCRIPT GO RUST] <selection> [--plan | --report NEW_DIRECTORY]\n'
			+ 'Select using --all, --section NAME, --case ID, --change EDITION:PATH or --base EDITION:REF.\n'
			+ 'Use --keep-packages to retain the tested archives in NEW_DIRECTORY/packages.\n'
			+ 'Use --peer-release DIRECTORY when executing the native rolling-upgrade case.\n'
			+ 'If checkout paths are omitted, use DB3_GO_CHECKOUT, DB3_RUST_CHECKOUT and DB3_CLOUD_CHECKOUT.');
		return;
	}
	assert.ok(positionals.length === 0 || positionals.length === 3, 'Supply TypeScript, Go and Rust checkout paths together.');
	const env = { ...process.env };
	delete env.DB3_COMPATIBILITY_PACKAGE_ROOT;
	const [typescriptPath, goPath, rustPath] = positionals.length ? positionals
		: [defaults.typescript ?? source, env.DB3_GO_CHECKOUT ?? defaults.go, env.DB3_RUST_CHECKOUT ?? defaults.rust];
	const typescript = await realpath(typescriptPath);
	const catalogue = await readSuites(typescript);
	if (values.list) {
		for (const { name, cases } of catalogue.sections) {
			for (const { id, requires } of cases) console.log([name, id, requires].filter(Boolean).join('\t'));
		}
		return;
	}
	const cloudPath = env.DB3_CLOUD_CHECKOUT ?? defaults.cloud;
	const { selected, evidence } = await planSelection(catalogue, values, { typescript, go: goPath, rust: rustPath, cloud: cloudPath });
	evidence.sources = await workflowSourceEvidence({ typescript });
	if (values.plan) {
		assert.ok(!values.report, 'Use --report when executing a check.');
		console.log(JSON.stringify(evidence, null, '\t'));
		return;
	}
	assert.ok(values.report, 'Supply --report NEW_DIRECTORY.');
	const report = resolve(values.report);
	if (!selected.length) {
		await mkdir(report, { mode: 0o700 });
		await writeFile(join(report, 'compatibility.json'),
			JSON.stringify({ format: 1, status: 'no-changes', selection: evidence, sections: [] }, null, '\t') + '\n',
			{ flag: 'wx', mode: 0o600 });
		return;
	}
	assert.ok(goPath && rustPath, 'Supply the Go and Rust checkout paths.');
	const [go, rust] = await Promise.all([goPath, rustPath].map(path => realpath(path)));
	const cases = selected.flatMap(section => section.cases);
	assert.ok(env.DB3_TEST_DATABASE_URL, 'Set DB3_TEST_DATABASE_URL to disposable loopback MariaDB.');
	if (cases.some(item => item.requires === 'redis')) assert.ok(env.DB3_TEST_REDIS_URL, 'Set DB3_TEST_REDIS_URL for the selected Redis cases.');
	const needsPeer = cases.some(item => item.requires === 'native-peer');
	assert.equal(Boolean(values['peer-release']), needsPeer, 'Supply --peer-release DIRECTORY when selecting native rolling upgrades.');
	const peer = needsPeer ? await realpath(resolve(values['peer-release'])) : undefined;
	const needsCloud = evidence.requirements.includes('cloud-checkout');
	if (needsCloud) {
		assert.ok(cloudPath, 'Set DB3_CLOUD_CHECKOUT for the selected Cloud-dependent cases.');
		env.DB3_CLOUD_CHECKOUT = await realpath(cloudPath);
	}
	const needsBrowser = selected.some(suite => suite.name === 'requests'
		|| suite.cases.some(item => item.args.includes('--browser')));
	if (needsBrowser && !env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
		const require = createRequire(join(typescript, 'package.json'));
		env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = require('playwright').chromium.executablePath();
	}
	const pinned = await workflowSourceEvidence({ typescript, go, rust,
		...(needsCloud ? { cloud: env.DB3_CLOUD_CHECKOUT } : {}),
	});
	assert.deepEqual(pinned.typescript, evidence.sources.typescript, 'The TypeScript inputs changed after planning the checks.');
	evidence.sources = pinned;
	await mkdir(report, { mode: 0o700 });
	const summary = { format: 1, status: 'failed', startedAt: new Date().toISOString(), selection: evidence,
		sections: selected.map(({ name, cases }) => ({ name, cases: cases.map(({ id }) => id), status: 'not-run' })) };
	let packageRoot;
	try {
		if (values['keep-packages']) {
			packageRoot = join(report, 'packages');
			await mkdir(packageRoot, { mode: 0o700 });
			env.DB3_COMPATIBILITY_PACKAGE_ROOT = packageRoot;
		} else if (selected.length > 1) {
			packageRoot = await realpath(await mkdtemp(join(tmpdir(), 'db3-compatibility-packages-')));
			env.DB3_COMPATIBILITY_PACKAGE_ROOT = packageRoot;
		}
		// Exercise access control, cross-release workers and Studio builds early. Keep the
		// public catalogue and report in documentation order.
		const execution = [...selected.entries()];
		if (values.all) {
			const priority = ['auth', 'workflows', 'cloud', 'ai', 'requests', 'data', 'realtime'];
			execution.sort(([, a], [, b]) => priority.indexOf(a.name) - priority.indexOf(b.name));
		}
		for (const [index, suite] of execution) {
			const entry = summary.sections[index];
			entry.status = 'failed';
			entry.report = `${suite.name}.json`;
			const { proof, sha256 } = await runSuite(suite, { typescript, go, rust, peer, report, env });
			entry.sha256 = sha256;
			const { cloud, ...base } = pinned;
			assert.deepEqual(proof.sources, requiresCloudCheckout(suite.name, suite.cases) ? { ...base, cloud } : base,
				`${suite.name} used different checked-out inputs from the plan.`);
			const candidate = candidateIdentity(proof);
			summary.candidate ??= candidate;
			assert.deepEqual(candidate, summary.candidate, `${suite.name} ran against a different candidate.`);
			entry.status = 'passed';
		}
		summary.status = 'passed';
	} finally {
		try {
			if (packageRoot && !values['keep-packages']) await rm(packageRoot, { recursive: true, force: true });
		} finally {
			summary.finishedAt = new Date().toISOString();
			await writeFile(join(report, 'compatibility.json'), JSON.stringify(summary, null, '\t') + '\n', { flag: 'wx', mode: 0o600 });
			console.error(`Compatibility summary saved to ${join(report, 'compatibility.json')}.`);
		}
	}
}

/** Resolves each selection against the current registry and records any Git comparison used. */
async function planSelection(catalogue, values, roots) {
	const byChange = Boolean(values.base?.length || values.change?.length);
	assert.ok(!byChange || !values.all && !values.section && !values.case, 'Select by change or by explicit case, section or full release.');
	const changes = byChange ? await describeChanges(values, roots) : undefined;
	const ids = changes ? casesForChanges(catalogue.sections, changes.files) : undefined;
	const selected = ids ? (ids.length ? selectSuites(catalogue, { case: ids }) : []) : selectSuites(catalogue, values);
	const requirements = new Set(selected.flatMap(suite => suite.cases.map(item => item.requires).filter(Boolean)));
	if (selected.some(({ name, cases }) => requiresCloudCheckout(name, cases))) requirements.add('cloud-checkout');
	return { selected, evidence: { format: 1, mode: byChange ? 'change' : values.all ? 'release' : 'explicit',
		...(changes ? { changes } : {}), requirements: [...requirements].sort(),
		sections: selected.map(({ name, catalogue, cases }) => ({ name, catalogue, cases: cases.map(({ id }) => id) })),
	} };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	await runCompatibility().catch(error => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
