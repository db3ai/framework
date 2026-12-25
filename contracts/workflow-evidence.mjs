import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { listStarterFiles } from '../packages/create/src/starterFiles.mjs';
import { fileDigests } from './native/files.mjs';
import { goFrameworkEntries } from './stage-native-editions.mjs';
import { goNotesExamples } from './native/projectFiles.mjs';

const guidePaths = { typescript: 'apps/starter/README.md', go: 'README.md', rust: 'docs/EDITION.md' };
const generated = new Set(['.git', '.db3', '.DS_Store', '.cache', 'node_modules', 'target', 'dist', 'dist-server', 'coverage']);

/** Identifies suites and selected cases that execute code from the local Cloud checkout. */
export function requiresCloudCheckout(section, cases) {
	return section === 'cloud' || cases.some(item => item.requires === 'cloud-checkout');
}

/** Hashes the exact checked-out inputs, including local edits on top of a Git revision. */
export async function workflowSourceEvidence(roots) {
	const starter = await listStarterFiles(join(roots.typescript, 'apps/starter'));
	const inputs = {
		typescript: ['package.json', 'package-lock.json', 'tsconfig.base.json', 'contracts', 'apps/dock/server', 'apps/dock/shared', 'packages/app', 'packages/pure',
			'packages/billing-stripe', 'packages/notifications-intercom', 'packages/create', 'packages/flow-designer', 'scripts/stage-framework-packages.mjs', ...starter.map(path => 'apps/starter/' + path)],
		go: [...goFrameworkEntries, 'Dockerfile', 'db3.app.json', ...Object.keys(goNotesExamples).map(name => `examples/${name}`),
			'package.json', 'package-lock.json'],
		rust: ['Cargo.toml', 'Cargo.lock', 'Dockerfile', 'LICENSE', 'packages', 'apps/demo', 'db3', 'db3.app.json', guidePaths.rust, 'package.json', 'package-lock.json'],
	};
	if (roots.cloud) inputs.cloud = ['apps/deployments/agent', 'apps/deployments/protocol', 'apps/deployments/server/database.mjs',
		'apps/deployments/server/failedJobs.ts', 'apps/deployments/shared/proxyRoutes.ts', 'workspaces/studio/sandbox', 'package-lock.json'];
	const evidence = {};
	for (const [edition, entries] of Object.entries(inputs)) {
		if (!Object.hasOwn(roots, edition)) continue;
		const root = roots[edition];
		const files = (await sourceFiles(root, entries)).sort();
		const hashes = await fileDigests(root, files);
		const workspace = git(root, '--show-toplevel');
		const revision = workspace && await realpath(workspace) === root ? git(root, 'HEAD') : null;
		evidence[edition] = { revision, sha256: sha256(JSON.stringify(hashes)), files: files.length };
	}
	return evidence;
}

/** Collects source files while excluding build products and local credential paths. */
async function sourceFiles(root, entries) {
	const files = new Set();
	for (const path of entries) await visit(path);
	return [...files];

	/** Reads only ordinary files beneath the configured source roots. */
	async function visit(path) {
		const name = path.split('/').at(-1);
		if (generated.has(name) || name.startsWith('.env') && !/\.example$/.test(name) || /\.(?:log|key|p12|pem)$/.test(name)) return;
		const info = await lstat(join(root, path));
		if (info.isDirectory()) {
			for (const entry of await readdir(join(root, path))) await visit(`${path}/${entry}`);
		} else if (info.isFile()) files.add(path);
		else throw new Error(`A workflow source input is not a regular file: ${path}`);
	}
}

/** Reads Git metadata without mistaking a native export for its enclosing repository. */
function git(cwd, revision) {
	const result = spawnSync('git', ['rev-parse', revision], { cwd, encoding: 'utf8', timeout: 5_000 });
	return result.status === 0 ? result.stdout.trim() : null;
}

/** Produces a portable identity for source and contract content. */
export function sha256(content) {
	return createHash('sha256').update(content).digest('hex');
}

/** Verifies that each registered topic has a heading and an exact shared-contract link in every edition. */
export async function workflowGuideEvidence(roots, registry, cases, contractHeadings = {}) {
	const require = createRequire(join(roots.typescript, 'apps/framework/package.json'));
	const { marked } = await import(pathToFileURL(require.resolve('marked')));
	const sharedPath = 'contracts/README.md';
	const shared = marked.lexer(await readFile(join(roots.typescript, sharedPath), 'utf8'));
	const topics = new Set(cases.flatMap(item => item.topics));
	const guideOrder = registry.guideHeadings.flatMap(title => [
		{ title, depth: 3, parent: null },
		...(registry.guideSubheadings?.[title] ?? []).map(child => ({ title: child, depth: 4, parent: title })),
	]);
	const expected = guideOrder.filter(heading => topics.has(heading.title));
	assert.equal(expected.length, topics.size, `Register the ${registry.label} topics in the shared guide order.`);
	const evidence = {};
	for (const topic of topics) {
		const heading = contractHeadings[topic] ?? topic;
		assert.equal(shared.filter(token => token.type === 'heading' && token.text === heading).length, 1, `Expected one shared contract heading for ${heading}.`);
		const anchor = headingAnchor(heading);
		evidence[topic] = { contract: `${sharedPath}#${anchor}`, guides: {} };
	}
	for (const [edition, path] of Object.entries(guidePaths)) {
		const guide = join(roots[edition], path);
		const localContract = join(roots[edition], sharedPath);
		const local = edition === 'typescript' ? shared : marked.lexer(await readFile(localContract, 'utf8'));
		const tokens = marked.lexer(await readFile(guide, 'utf8'));
		const section = tokens.findIndex(token => token.type === 'heading' && token.depth === 2 && token.text === registry.label);
		assert.ok(section >= 0, `${edition} guide needs the ${registry.label} section.`);
		const end = tokens.findIndex((token, index) => index > section && token.type === 'heading' && token.depth <= 2);
		const area = tokens.slice(section + 1, end >= 0 ? end : tokens.length);
		let parent = null;
		const headings = [];
		for (const token of area) {
			if (token.type !== 'heading') continue;
			if (token.depth === 3) parent = token.text;
			if (token.depth === 3 || token.depth === 4) headings.push({ title: token.text, depth: token.depth, parent: token.depth === 3 ? null : parent });
		}
		assert.deepEqual(headings.filter(heading => topics.has(heading.title)), expected, `${edition} guide topics must follow the shared order and nesting.`);
		for (const { title: topic, depth } of expected) {
			const index = area.findIndex(token => token.type === 'heading' && token.depth === depth && token.text === topic);
			const next = area.findIndex((token, offset) => offset > index && token.type === 'heading' && token.depth <= depth);
			const anchor = evidence[topic].contract.split('#')[1];
			const title = contractHeadings[topic] ?? topic;
			assert.equal(local.filter(token => token.type === 'heading' && token.text === title).length, 1,
				`${edition} needs a unique local contract heading for ${title}.`);
			let linked = false;
			marked.walkTokens(area.slice(index + 1, next >= 0 ? next : area.length), token => {
				if (token.type !== 'link') return;
				const link = /^([^#]+)#([a-z0-9-]+)$/.exec(token.href);
				linked ||= link?.[2] === anchor && resolve(dirname(guide), link[1]) === localContract;
			});
			assert.ok(linked, `${edition} ${topic} must link to the shared contract.`);
			evidence[topic].guides[edition] = `${path}#${headingAnchor(topic)}`;
		}
	}
	return evidence;
}

/** Computes the Markdown fragment for an edition or contract heading. */
function headingAnchor(heading) {
	return heading.toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
