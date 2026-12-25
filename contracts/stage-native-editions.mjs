import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { copySources, fileDigests, listArtifacts, sourceFiles } from './native/files.mjs';
import { goNotesExamples, notesGoModule, writeAgentGuidance, writeGoProjectFiles, writeRustProjectFiles } from './native/projectFiles.mjs';

const module = 'github.com/db3ai/framework-go';
const moduleRoots = ['', 'cache/redis', 'queue/redis', 'storage/s3'];
const crateNames = { pure: 'db3-pure', app: 'db3-app', 'http-axum': 'db3-http-axum', 'ssr-vue': 'db3-ssr-vue' };
const contracts = fileURLToPath(new URL('.', import.meta.url));
export const goFrameworkEntries = [
	'go.mod', 'go.sum', 'LICENSE', 'README.md', 'agentguide', 'ai', 'apps', 'auth', 'billing', 'cache', 'cmd', 'config', 'db', 'db3', 'events', 'flows',
	'health', 'inapp', 'intercom', 'internal', 'logging', 'mail', 'media', 'network', 'notifications', 'push', 'queue', 'repl', 'requestcontext', 'scheduler', 'security', 'serialization', 'server', 'storage', 'url', 'validation', 'views', 'websocket',
];

/** Builds a local candidate bundle from reviewed Go and Rust sources. */
export async function stageNativeEditions(goCheckout, rustCheckout, destination) {
	const go = resolve(goCheckout);
	const rust = resolve(rustCheckout);
	const output = resolve(destination);
	const cargo = await readFile(join(rust, 'Cargo.toml'), 'utf8');
	const version = cargo.match(/^version\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"$/m)?.[1];
	if (!version) throw new Error('The Rust workspace must declare a release version.');
	const working = await mkdtemp(join(tmpdir(), 'db3-native-pack-'));
	let ownsOutput = false;
	try {
		await mkdir(output);
		ownsOutput = true;
		const goRoot = join(output, 'go');
		const rustRoot = join(output, 'rust');
		await stageGo(go, goRoot, working, version);
		await stageRust(rust, rustRoot, working, cargo, version);
		const fixturePaths = await listArtifacts(join(contracts, 'fixtures'));
		const inputs = ['sections.json', 'public-exports.json', ...fixturePaths.map(path => `fixtures/${path}`)];
		for (const root of [goRoot, rustRoot]) await copySources(contracts, join(root, 'template/framework-preview/contracts'), inputs);
		const digest = await fileDigests(contracts, inputs);
		const contractSha256 = createHash('sha256').update(JSON.stringify(digest)).digest('hex');
		const manifest = {
			format: 1, version, contract: { format: 1, sha256: contractSha256 },
			editions: {
				go: await describe(goRoot),
				rust: await describe(rustRoot),
			},
		};
		await writeJSON(join(output, 'release.json'), manifest);
		return output;
	} catch (error) {
		if (ownsOutput) await rm(output, { recursive: true, force: true });
		throw error;
	} finally {
		await rm(working, { recursive: true, force: true });
	}
}

/** Captures checksums for the editable starter and any separately distributable artifacts. */
async function describe(root) {
	const template = join(root, 'template');
	const files = await listArtifacts(root);
	return {
		files: await fileDigests(template, await listArtifacts(template)),
		artifacts: await fileDigests(root, files.filter(path => !path.startsWith('template/'))),
	};
}

/** Stages Go's versioned file proxy, then resolves the editable starter against it. */
async function stageGo(go, root, working, version) {
	const template = join(root, 'template');
	const proxy = join(template, 'framework-preview/go-proxy');
	const sourceRoot = join(working, 'modules');
	await mkdir(sourceRoot);
	await mkdir(template, { recursive: true });
	const zip = join(working, 'module-zip');
	const goEnvironment = { ...process.env, GOTOOLCHAIN: 'local', GOWORK: 'off' };
	run('go', ['build', '-o', zip, join(contracts, 'native/moduleZip.go')], go, goEnvironment);
	const omitted = new Set(moduleRoots.filter(Boolean));
	for (const [index, relative] of moduleRoots.entries()) {
		const source = join(go, relative);
		const staged = join(sourceRoot, String(index));
		const identity = relative ? `${module}/${relative}` : module;
		const roots = relative ? await moduleSourceRoots(source) : goFrameworkEntries;
		await copySources(source, staged, await sourceFiles(source, roots, omitted));
		if (relative) await copyFile(join(go, 'LICENSE'), join(staged, 'LICENSE'));
		else await writeAgentGuidance(join(staged, 'agentguide'), template);
		if (relative === 'cache/redis' || relative === 'queue/redis' || relative === 'storage/s3') {
			run('go', ['mod', 'edit', `-dropreplace=${module}`, `-require=${module}@v${version}`], staged, goEnvironment);
		}
		const base = join(proxy, identity, '@v');
		await mkdir(base, { recursive: true });
		await copyFile(join(staged, 'go.mod'), join(base, `v${version}.mod`));
		await writeJSON(join(base, `v${version}.info`), { Version: `v${version}`, Time: '2000-01-01T00:00:00Z' });
		await writeFile(join(base, 'list'), `v${version}\n`);
		run(zip, [staged, join(base, `v${version}.zip`), `${identity}@v${version}`], working);
	}
	const examples = Object.keys(goNotesExamples).map(name => `examples/${name}`);
	const files = await sourceFiles(go, ['LICENSE', 'apps/notes', 'cmd/db3-notes', 'db3', 'db3.app.json', ...examples, 'go.sum', 'package.json', 'package-lock.json']);
	await copySources(go, template, files);
	await writeGoProjectFiles(go, template, files, module, version);
	for (const [name, profile] of Object.entries(goNotesExamples)) {
		const identities = [module, ...profile.adapters.map(adapter => `${module}/${adapter}`)];
		// Each opt-in entry point reuses the editable app and resolves its adapters from the preview proxy.
		run('go', ['mod', 'edit', `-module=${notesGoModule}/${profile.module}`, `-require=${notesGoModule}@v0.0.0`, `-replace=${notesGoModule}=../..`,
			...identities.flatMap(identity => [`-dropreplace=${identity}`, `-require=${identity}@v${version}`]),
		], join(template, 'examples', name), goEnvironment);
	}
	const dependencyCache = execFileSync('go', ['env', 'GOMODCACHE'], { cwd: go, env: goEnvironment, encoding: 'utf8' }).trim();
	const projectEnvironment = {
		...goEnvironment,
		GOMODCACHE: join(working, 'go-module-cache'),
		GOFLAGS: [process.env.GOFLAGS, '-modcacherw'].filter(Boolean).join(' '),
		GOPROXY: [pathToFileURL(proxy).href, pathToFileURL(join(dependencyCache, 'cache/download')).href,
			process.env.GOPROXY || 'https://proxy.golang.org,direct'].join(','),
		GONOPROXY: 'none', GONOSUMDB: module,
	};
	for (const project of [template, ...examples.map(path => join(template, path))]) {
		// The file proxy packages a reviewed subset of the repository. Its archive
		// hashes differ from Git's. Refresh only these local archive sums in the
		// generated project, preserving public go.mod and third-party checksums.
		const sumPath = join(project, 'go.sum');
		const sums = await readFile(sumPath, 'utf8');
		const localArchives = new Set(moduleRoots.map(relative =>
			(relative ? module + '/' + relative : module) + ' v' + version));
		const retained = [];
		for (const line of sums.split('\n')) {
			if (!localArchives.has(line.split(' h1:')[0])) retained.push(line);
		}
		await writeFile(sumPath, retained.join('\n'));
		run('go', ['mod', 'tidy'], project, projectEnvironment);
	}
}

/** Selects the current optional module files without packaging editor settings or caches. */
async function moduleSourceRoots(source) {
	return (await listArtifacts(source)).filter(path => !path.includes('/') && /^(?:go\.(?:mod|sum)|[A-Za-z0-9_-]+\.(?:go|md))$/.test(path));
}

/** Packages Rust's versioned crates and resolves the starter from their extracted archives. */
async function stageRust(rust, root, working, cargo, version) {
	const workspace = join(working, 'rust-source');
	const template = join(root, 'template');
	const crates = join(root, 'crates');
	const extracted = join(template, 'framework-preview/crates');
	await mkdir(crates, { recursive: true });
	await mkdir(extracted, { recursive: true });
	await copySources(rust, workspace, await sourceFiles(rust, ['Cargo.lock', 'LICENSE']));
	const members = Object.keys(crateNames).map(name => `packages/${name}`);
	assertCargoWorkspace(cargo);
	await writeFile(join(workspace, 'Cargo.toml'), cargo.replace(/^members = \[[^\n]*\]$/m, `members = ${JSON.stringify(members)}`));
	for (const member of members) {
		const packageRoot = join(rust, member);
		const staged = join(workspace, member);
		await copySources(packageRoot, staged, await sourceFiles(packageRoot, ['Cargo.toml', 'src']));
		await copyFile(join(workspace, 'LICENSE'), join(staged, 'LICENSE'));
	}
	const cargoArgs = ['package', '--no-verify', '--allow-dirty', ...Object.values(crateNames).flatMap(name => ['-p', name])];
	run('cargo', [...cargoArgs, '--target-dir', join(workspace, 'artifacts')], workspace);
	for (const name of Object.values(crateNames)) {
		const archive = `${name}-${version}.crate`;
		const staged = join(crates, archive);
		await copyFile(join(workspace, 'artifacts/package', archive), staged);
		// Cargo archives normalize file times. Keep extraction times so a shared target recompiles this candidate.
		run('tar', ['-mxzf', staged, '-C', extracted], workspace);
	}
	await writeAgentGuidance(join(extracted, `db3-app-${version}`, 'src/cli/agent_guide'), template);
	const files = await sourceFiles(join(rust, 'apps/demo'), ['src', 'client', 'assets', 'tests']);
	await copySources(join(rust, 'apps/demo'), template, files);
	await copySources(rust, template, await sourceFiles(rust, ['Cargo.lock', 'db3', 'db3.app.json', 'LICENSE', 'package.json', 'package-lock.json']));
	await writeRustProjectFiles(rust, template, files, crateNames, version, cargo);
	run('cargo', ['update', '--workspace'], template);
}

/** Guards workspace normalization so an unfamiliar source layout fails during staging. */
function assertCargoWorkspace(text) {
	if (!/^members = \[[^\n]*\]$/m.test(text)) throw new Error('Review the Rust workspace membership before packaging.');
}

/** Runs a native tool with its stage-specific arguments and configuration. */
function run(command, args, cwd, env = process.env) {
	const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', timeout: 120_000 });
	if (result.error || result.status !== 0) throw new Error(`${command} failed: ${result.error?.message ?? result.signal ?? result.status}`);
}

/** Writes stable metadata for a module proxy or a checked candidate. */
function writeJSON(path, value) {
	return writeFile(path, `${JSON.stringify(value, null, '\t')}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [go, rust, destination, ...rest] = process.argv.slice(2);
	if (!go || !rust || !destination || rest.length) {
		throw new Error('Usage: node contracts/stage-native-editions.mjs GO_CHECKOUT RUST_CHECKOUT NEW_RELEASE_DIRECTORY');
	}
	console.log(`Staged native editions at ${await stageNativeEditions(go, rust, destination)}.`);
}
