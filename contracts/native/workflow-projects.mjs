import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { access, copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setPublicationVersion } from '../../scripts/publish-framework.mjs';
import { createNativeProject } from '../../packages/create/src/createNativeProject.mjs';
import { withFreshRustNotesSource } from '../notes-authoring-projects.mjs';
import { goNotesExamples } from './projectFiles.mjs';

const goModule = 'github.com/db3ai/framework-go';
const optionalTypeScriptPackages = ['billing-stripe', 'notifications-intercom'];
const typeScriptPackages = ['pure', 'app', 'create', ...optionalTypeScriptPackages];
export const notesBuildProfiles = {
	database: {},
	'cloud-release': { rustDefaults: true },
	'passkeys-browser': { feature: 'passkeys,vue-ssr' },
	'image-avif': { feature: 'image-avif' },
	'image-processing': { feature: 'image-processing' },
	'redis-queue': { example: 'notes-redis', feature: 'redis-queue' },
	'redis-cache': { example: 'notes-redis', feature: 'redis-cache' },
	'redis-realtime': { example: 'notes-redis', feature: 'redis-cache,redis-queue' },
	s3: { example: 'notes-s3', feature: 's3-storage' },
	's3-image-processing': { example: 'notes-s3', feature: 's3-storage,image-processing' },
	'spreadsheet-xlsx': { feature: 'spreadsheet-xlsx' },
	'stripe-billing': {},
	'vue-ssr': { feature: 'vue-ssr' },
	'web-push-browser': { feature: 'web-push,vue-ssr' },
};

/** Hashes the package files that the next build actually uses. */
async function digest(path) {
	return createHash('sha256').update(await readFile(path)).digest('hex');
}

/** Selects the source roots or generates one set of fresh consumers for all profiles in a mode. */
export async function prepareWorkflowProjects({ roots, scratch, env, run, mode, redis, s3, installedProbes, stripeBilling, intercomNotifications, sharedPackages }) {
	const buildRoot = join(scratch, mode);
	await mkdir(buildRoot);
	if (mode === 'source') return { buildRoot, projects: roots };
	const archives = await prepareWorkflowArchives({ roots, buildRoot, env, run, sharedPackages });
	const creator = await unpackCreator(archives, buildRoot, env, run);
	const candidate = await generateNativeProjects(archives.native, buildRoot, { redis, s3, creator });
	if (!sharedPackages) await rm(archives.native, { recursive: true, force: true });
	candidate.projects.typescript = await creator.createProject(join(buildRoot, 'typescript-notes'));
	const adapters = new Set();
	if (stripeBilling) adapters.add('billing-stripe');
	if (intercomNotifications) adapters.add('notifications-intercom');
	candidate.artifacts.typescript = await unpackTypeScriptArchives(roots.typescript, candidate.projects.typescript, archives, env, run, adapters);
	if (!sharedPackages) await rm(archives.typescript, { recursive: true, force: true });
	if (installedProbes) await copyTypeScriptProbes(roots.typescript, candidate.projects.typescript);
	return candidate;
}

/** Loads the creator and its bundled starter from the exact archive retained for this release. */
async function unpackCreator({ typescript, npm }, buildRoot, env, run) {
	const { filename, sha256 } = npm.create;
	assert.equal(basename(filename), filename);
	const archive = join(typescript, filename);
	assert.equal(await digest(archive), sha256, 'The creator archive changed.');
	const directory = join(buildRoot, 'creator');
	await mkdir(directory);
	await run('tar', ['-xzf', archive, '-C', directory, '--strip-components=1'], buildRoot, env);
	await access(join(directory, 'template/package.json'));
	const web = await import(pathToFileURL(join(directory, 'src/createProject.mjs')));
	const native = await import(pathToFileURL(join(directory, 'src/createNativeProject.mjs')));
	return { createProject: web.createProject, createNativeProject: native.createNativeProject };
}

/** Shares archives within one run after checking the source, toolchain and native manifest identities. */
async function prepareWorkflowArchives({ roots, buildRoot, env, run, sharedPackages }) {
	const root = sharedPackages?.root ?? buildRoot;
	const native = join(root, 'native-release');
	const typescript = join(root, 'typescript-archives');
	const manifestPath = join(native, 'release.json');
	const receiptPath = join(root, 'packages.json');
	const identity = sharedPackages && { sources: sharedPackages.sources, toolchains: sharedPackages.toolchains };
	let receipt;
	if (sharedPackages) {
		try {
			receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
		}
	}
	if (receipt) {
		assert.deepEqual(receipt.identity, identity, 'Shared archives must use this run’s checked-out inputs and toolchains.');
		assert.equal(await digest(manifestPath), receipt.nativeManifestSha256, 'The shared native release manifest changed.');
		console.error('Reusing the compatibility run’s framework archives.');
		return { native, typescript, npm: receipt.npm };
	}
	console.error('Staging framework archives for the compatibility run.');
	await run(process.execPath, ['contracts/stage-native-editions.mjs', roots.go, roots.rust, native], roots.typescript, env);
	await mkdir(typescript);
	const npm = await stageTypeScriptArchives(roots.typescript, buildRoot, typescript, env, run, JSON.parse(await readFile(manifestPath, 'utf8')).version);
	if (sharedPackages) {
		await writeFile(receiptPath, JSON.stringify({ identity, nativeManifestSha256: await digest(manifestPath), npm }),
			{ flag: 'wx', mode: 0o600 });
	}
	return { native, typescript, npm };
}

/** Builds the base Notes app or the edition-specific entry point for an optional provider. */
export async function buildWorkflowBinaries({ buildRoot, projects, artifacts }, env, run, profile = 'database') {
	const { example, feature, rustDefaults } = notesBuildProfiles[profile];
	const go = join(buildRoot, example ?? 'db3-notes');
	if (artifacts) {
		await buildPackagedGo(projects.go, artifacts.native.version, go, env, run, example);
	} else {
		const directory = example ? join(projects.go, 'examples', example) : projects.go;
		await run('go', ['build', '-mod=readonly', '-o', go, example ? '.' : './cmd/db3-notes'], directory, env);
	}
	const rustCommand = ['build', '--locked', '-p', 'db3-demo', '--bin', 'db3-demo'];
	if (!rustDefaults) rustCommand.push('--no-default-features');
	if (feature) rustCommand.push('--features', feature);
	const extension = process.platform === 'win32' ? '.exe' : '';
	const rust = join(buildRoot, `db3-demo-${profile}${extension}`);
	await withFreshRustNotesSource(projects.rust, buildRoot, async project => {
		if (artifacts) {
			const source = await run('cargo', ['pkgid', '-p', 'db3-app'], project, env);
			const crate = join(project, 'framework-preview/crates', `db3-app-${artifacts.native.version}`);
			assert.ok(source.startsWith(`path+${pathToFileURL(crate).href}#`),
				'Rust must build from the extracted framework crate.');
		}
		await run('cargo', rustCommand, project, env);
		// Keep this exact binary if a fixture subsequently builds edited models in the same target.
		await copyFile(join(env.CARGO_TARGET_DIR, 'debug', `db3-demo${extension}`), rust);
	});
	await access(go);
	return { go, rust };
}

/** Builds the preceding release in its own generated projects and keeps its binaries available across profiles. */
export async function buildWorkflowPeer(release, scratch, env, run) {
	const buildRoot = join(scratch, 'peer');
	await mkdir(buildRoot);
	const candidate = await generateNativeProjects(release, buildRoot);
	const binaries = await buildWorkflowBinaries(candidate, env, run);
	return { ...candidate, binaries };
}

/** Builds through the generated module proxy and verifies the first-party modules selected by Go. */
export async function buildPackagedGo(project, version, binary, env, run, example) {
	const goEnv = { ...env, GOFLAGS: [env.GOFLAGS, '-modcacherw'].filter(Boolean).join(' ') };
	const args = example ? ['scripts/go.sh', '-C', `examples/${example}`] : ['scripts/go.sh'];
	const cache = join(project, '.db3/go-modules');
	const entry = example ? '.' : './cmd/db3-notes';
	const adapters = goNotesExamples[example]?.adapters ?? [];
	try {
		await run('sh', [...args, 'build', '-mod=readonly', '-o', binary, entry], project, goEnv);
		const dependencies = new Set((await run('sh', [...args, 'list', '-mod=readonly', '-deps', entry], project, goEnv)).split('\n'));
		for (const adapter of Object.values(goNotesExamples).flatMap(profile => profile.adapters)) {
			assert.equal(dependencies.has(`${goModule}/${adapter}`), adapters.includes(adapter),
				`Unexpected ${adapter} dependency for ${example ?? 'base Notes'}.`);
		}
		const modules = [goModule, ...adapters.map(adapter => `${goModule}/${adapter}`)];
		for (const identity of modules) {
			const selected = JSON.parse(await run('sh', [...args, 'list', '-m', '-json', identity], project, goEnv));
			assert.equal(selected.Version, `v${version}`);
			assert.equal(selected.Replace, undefined);
			assert.ok(selected.Dir.startsWith(cache + sep), 'Go must build from the generated project module cache.');
		}
		if (example) {
			const identity = `db3.local/${basename(project)}`;
			const app = JSON.parse(await run('sh', [...args, 'list', '-m', '-json', identity], project, goEnv));
			assert.equal(await realpath(app.Dir), project, 'Provider profiles must use the editable Notes app.');
		}
	} finally {
		await rm(cache, { recursive: true, force: true });
	}
}

/** Generates native consumers and records the exact manifests and framework artifacts tested. */
async function generateNativeProjects(release, buildRoot, { redis = false, s3 = false, creator } = {}) {
	const manifestPath = join(release, 'release.json');
	const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
	assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
	const packages = { ...manifest.contract, manifestSha256: await digest(manifestPath), version: manifest.version };
	const generate = creator?.createNativeProject ?? createNativeProject;
	const projects = {
		go: await generate(join(buildRoot, 'go-notes'), 'go', release),
		rust: await generate(join(buildRoot, 'rust-notes'), 'rust', release),
	};
	/** Addresses one of the versioned modules copied into the generated Go proxy. */
	const goArchive = identity => `framework-preview/go-proxy/${identity}/@v/v${manifest.version}.zip`;
	const rustArchive = `crates/db3-app-${manifest.version}.crate`;
	const go = await digest(join(projects.go, goArchive(goModule)));
	const rust = await digest(join(release, 'rust', rustArchive));
	assert.equal(go, manifest.editions.go.files[goArchive(goModule)]);
	assert.equal(rust, manifest.editions.rust.artifacts[rustArchive]);
	const artifacts = { native: packages, go, rust };
	for (const [include, field, example] of [[redis, 'goRedis', 'notes-redis'], [s3, 'goS3', 'notes-s3']]) {
		if (!include) continue;
		artifacts[field] = Object.fromEntries(goNotesExamples[example].adapters.map(adapter => {
			const archive = goArchive(`${goModule}/${adapter}`);
			// The generator checks every archived module against the manifest before copying it.
			const sha256 = manifest.editions.go.files[archive];
			assert.match(sha256, /^[0-9a-f]{64}$/);
			return [adapter, sha256];
		}));
	}
	return { buildRoot, projects, artifacts };
}

/** Runs the shared TypeScript probes beside installed dependencies using normal Node resolution. */
async function copyTypeScriptProbes(root, project) {
	const source = join(root, 'contracts');
	await cp(source, join(project, 'contracts'), {
		recursive: true,
		/** Selects regular test code and data without copying local settings or following symlinks. */
		async filter(path) {
			const entry = relative(source, path);
			if (!entry) return true;
			const parts = entry.split(sep);
			if (parts.some(part => !/^[\w-]+(?:\.[\w-]+)*$/.test(part))) return false;
			const info = await lstat(path);
			if (info.isDirectory()) return ['tests', 'fixtures'].includes(parts[0]);
			if (!info.isFile()) return false;
			if (parts.length === 1) return /\.mjs$/.test(entry);
			if (parts[0] === 'fixtures' && /\.xlsx$/.test(entry)) return true;
			return ['tests', 'fixtures'].includes(parts[0]) && /\.(?:ts|mjs|json)$/.test(entry);
		},
	});
}

/** Stages and installs packages for a standalone fixture. */
export async function installTypeScriptPackages(root, project, buildRoot, env, run, adapters = new Set()) {
	const typescript = await mkdtemp(join(buildRoot, 'typescript-archives-'));
	try {
		const npm = await stageTypeScriptArchives(root, buildRoot, typescript, env, run);
		return await unpackTypeScriptArchives(root, project, { typescript, npm }, env, run, adapters);
	} finally {
		await rm(typescript, { recursive: true, force: true });
	}
}

/** Packs the exact TypeScript production archives and records their filenames and digests. */
async function stageTypeScriptArchives(root, working, directory, env, run, releaseVersion) {
	const staged = join(working, 'npm-stage');
	const cache = join(working, 'npm-cache');
	await run(process.execPath, ['scripts/stage-framework-packages.mjs', ...typeScriptPackages.flatMap(name => ['--package', name]), '--output', staged], root, env);
	if (releaseVersion) await setPublicationVersion(staged, releaseVersion);
	const packages = {};
	for (const name of typeScriptPackages) {
		const packed = JSON.parse(await run('npm', ['pack', '--json', '--offline', '--ignore-scripts', '--pack-destination', directory,
			'--cache', cache], join(staged, name), env));
		assert.equal(packed.length, 1);
		const [{ name: identity, filename, version }] = packed;
		assert.equal(identity, `@db3.ai/${name}`);
		assert.equal(basename(filename), filename);
		packages[name] = { filename, version, sha256: await digest(join(directory, filename)) };
	}
	await rm(staged, { recursive: true, force: true });
	await rm(cache, { recursive: true, force: true });
	return packages;
}

/** Verifies the archives and installs a fresh copy with only the selected provider adapters. */
async function unpackTypeScriptArchives(root, project, { typescript, npm }, env, run, adapters) {
	const modules = join(project, 'node_modules');
	await mkdir(join(modules, '@db3.ai'), { recursive: true });
	const result = {};
	for (const name of typeScriptPackages) {
		const { filename, version, sha256 } = npm[name];
		assert.equal(basename(filename), filename);
		const archive = join(typescript, filename);
		assert.equal(await digest(archive), sha256, `The @db3.ai/${name} archive changed.`);
		if (name !== 'create' && (!optionalTypeScriptPackages.includes(name) || adapters.has(name))) {
			const destination = join(modules, '@db3.ai', name);
			await mkdir(destination);
			await run('tar', ['-xzf', archive, '-C', destination, '--strip-components=1'], project, env);
		}
		result[name] = { version, sha256 };
	}
	for (const entry of await readdir(join(root, 'node_modules'))) {
		if (entry.startsWith('.') || entry === '@db3.ai') continue;
		await symlink(join(root, 'node_modules', entry), join(modules, entry));
	}
	await mkdir(join(modules, '.bin'));
	await symlink('../@db3.ai/app/bin/db3.mjs', join(modules, '.bin/db3'));
	for (const tool of ['tsx', 'vite', 'vue-tsc']) {
		await symlink(await readlink(join(root, 'node_modules', '.bin', tool)), join(modules, '.bin', tool));
	}
	const require = createRequire(resolve(project, 'package.json'));
	for (const service of ['auth', 'cache', 'db', 'flows', 'queue', 'scheduler', 'storage']) {
		const entry = await realpath(require.resolve(`@db3.ai/app/${service}`));
		assert.ok(entry.startsWith(join(modules, '@db3.ai/app') + sep), `${service} must resolve to the installed npm archive.`);
	}
	assert.ok((await realpath(require.resolve('@db3.ai/pure'))).startsWith(join(modules, '@db3.ai/pure') + sep));
	for (const name of optionalTypeScriptPackages) {
		const identity = `@db3.ai/${name}`;
		if (adapters.has(name)) {
			const entry = await realpath(require.resolve(identity));
			assert.equal(entry, join(modules, identity, 'dist/index.js'));
		} else {
			assert.throws(() => require.resolve(identity), { code: 'MODULE_NOT_FOUND' });
		}
	}
	return result;
}
