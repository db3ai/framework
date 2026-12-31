import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createConnection } from 'mysql2/promise';
import { availablePort, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [cloud, go, rust, ...extra] = process.argv.slice(2);
assert.ok(cloud && go && rust && extra.length === 0, 'Usage: node contracts/test-notes-studio.mjs CLOUD_CHECKOUT GO_CHECKOUT RUST_CHECKOUT');
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Set DB3_TEST_DATABASE_URL for a disposable MariaDB server.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use disposable MariaDB on loopback.');
const sandbox = resolve(cloud, 'workspaces/studio/sandbox');
const { workspaceToolchain, generatedBuildDirectory } = await import(pathToFileURL(resolve(sandbox, 'development.mjs')));
const { NativeDevelopment, serveNativeChecks, checkNativePreview } = await import(pathToFileURL(resolve(sandbox, 'native.mjs')));
const { validateSource } = await import(pathToFileURL(resolve(sandbox, 'source.mjs')));
const fixtures = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const goCache = JSON.parse(execFileSync('go', ['env', '-json', 'GOCACHE', 'GOMODCACHE'], { cwd: resolve(go), encoding: 'utf8', timeout: 10_000 }));
const root = await mkdtemp(resolve(await realpath(tmpdir()), 's-'));
const administrator = await createConnection({ host: database.hostname, port: Number(database.port || 3306), user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5000 }).catch(async error => {
	await rm(root, { force: true, recursive: true });
	throw error;
});

/** Copies the checked-in app as an editable development checkout, excluding host caches and secrets. */
async function stage(source, checkout, runtime) {
	await cp(source, checkout, { recursive: true, preserveTimestamps: true, filter: path => {
		const name = basename(path);
		if (path === source) return true;
		if (name.startsWith('.env') || ['.git', '.db3', 'node_modules'].includes(name)) return false;
		const topLevel = !relative(source, path).includes('/');
		const generated = runtime === 'node' ? ['dist', 'dist-server', 'storage'] : ['target', 'bin'];
		return !topLevel || !generated.includes(name);
	} });
	execFileSync('git', ['init', '--quiet', checkout], { timeout: 5000 });
}

/** Hashes the exact exportable source through the sandbox's own source command. */
function sourceExport(checkout) {
	const result = execFileSync(process.execPath, [resolve(sandbox, 'export.mjs')], {
		env: { PATH: process.env.PATH, STUDIO_APP_DIRECTORY: checkout }, maxBuffer: 30_000_000, timeout: 30_000,
	});
	const files = JSON.parse(result);
	return { digest: createHash('sha256').update(result).digest('hex'), files, paths: new Set(files.map(file => file.path)) };
}

/** Recreates the disposable checkout from exactly the files Studio exports and accepts. */
async function restoreCheckout(checkout, snapshot) {
	const { files } = validateSource({ revision: null, files: snapshot.files });
	await rm(checkout, { recursive: true, force: true });
	for (const file of files) {
		const path = resolve(checkout, file.path);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, Buffer.from(file.data, 'base64'), { flag: 'wx', mode: file.executable ? 0o755 : 0o644 });
	}
	execFileSync('git', ['init', '--quiet', checkout], { timeout: 5000 });
	assert.equal(sourceExport(checkout).digest, snapshot.digest);
}

/** Sets the same fixed development ports and private credentials using the fixture's isolated database. */
function developmentEnvironment(checkout, schema, port) {
	return {
		PATH: process.env.PATH, HOME: resolve(checkout, '../home'), TMPDIR: tmpdir(),
		GOTOOLCHAIN: 'local', GOFLAGS: '-mod=readonly -modcacherw', GOWORK: 'off', GOPROXY: process.env.GOPROXY || 'off', GOSUMDB: 'off',
		GOCACHE: goCache.GOCACHE, GOMODCACHE: goCache.GOMODCACHE,
		CARGO_HOME: process.env.CARGO_HOME || resolve(homedir(), '.cargo'), RUSTUP_HOME: process.env.RUSTUP_HOME, CARGO_NET_OFFLINE: 'true',
		CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_TEST_DEBUG: '0', CARGO_INCREMENTAL: '0',
		HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: `http://127.0.0.1:${port}`,
		APP_KEY: 'base64:' + Buffer.alloc(32, 3).toString('base64'), DB_HOST: database.hostname, DB_PORT: database.port,
		DB_USER: decodeURIComponent(database.username), DB_PASSWORD: decodeURIComponent(database.password), DB_DATABASE: schema,
		DB3_TEST_DATABASE_URL: database.toString(), DB3_DEMO_AI_MODE: 'simulated', DB3_DEMO_DATA_ROOT: resolve(checkout, '../data'),
		DB3_NOTES_FILES: resolve(checkout, '../files'),
	};
}

/** Changes a public preview value so only a rebuild can satisfy the next request. */
async function editPreview(path, runtime) {
	const original = await readFile(path, 'utf8');
	const before = runtime === 'go' ? '"name": "db3 Notes", "aiEnabled"' : 'title: "db3 Rust workspace".into()';
	const after = runtime === 'go' ? '"name": "Studio compiled Go Notes", "aiEnabled"' : 'title: "Studio compiled Rust Notes".into()';
	assert.ok(original.includes(before));
	await writeFile(path, original.replace(before, after));
}

/** Runs the TypeScript starter's actual Vite and API processes through Studio's assigned preview port. */
async function verifyTypeScript() {
	const { cwd: starter, prefix } = typescriptNotesProject();
	const command = resolve(starter, prefix[0]);
	const schema = `db3_studio_notes_${randomBytes(6).toString('hex')}`;
	const checkout = await mkdtemp(resolve(dirname(starter), '.db3-studio-notes-'));
	let stop;
	try {
		await administrator.query('CREATE DATABASE ' + schema);
		await stage(starter, checkout, 'node');
		const before = sourceExport(checkout);
		assert.ok(before.paths.has('index.html'));
		if (process.env.DB3_NOTES_TEST_TYPESCRIPT_APP) await restoreCheckout(checkout, before);
		await symlink(resolve(starter, 'node_modules'), resolve(checkout, 'node_modules'));
		const port = await availablePort();
		const apiPort = await availablePort();
		assert.notEqual(port, apiPort);
		const env = { ...developmentEnvironment(checkout, schema, port), HOME: root,
			NODE_ENV: 'development', DB_CONNECTION: 'mariadb', DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: String(apiPort), npm_config_offline: 'true',
		};
		prepare('TypeScript Notes migration', process.execPath, [command, 'db:migrate'], checkout, env);
		stop = await start({ name: 'TypeScript Notes Studio', command: process.execPath, args: ['--import', 'tsx', 'scripts/dev.mjs'], cwd: checkout, env,
			ready: ['Local:', 'DB3 API ready.'], processGroup: true });
		const origin = env.APP_ORIGIN;
		const home = await fetch(origin, { signal: AbortSignal.timeout(5000) });
		assert.equal(home.status, 200);
		assert.match(await home.text(), /<title>My DB3 app<\/title>/);
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: fixtures.owner });
		assert.ok(cookie);
		const { data } = await request(origin, '/api/notes', 201, { method: 'POST', body: fixtures.note, cookie });
		const path = resolve(checkout, 'index.html');
		const html = await readFile(path, 'utf8');
		assert.equal(sourceExport(checkout).digest, before.digest);
		await writeFile(path, html.replace('My DB3 app', 'Studio edited TypeScript Notes'));
		const edited = sourceExport(checkout).digest;
		assert.notEqual(edited, before.digest);
		const preview = await fetch(origin, { signal: AbortSignal.timeout(5000) });
		assert.equal(preview.status, 200);
		assert.match(await preview.text(), /<title>Studio edited TypeScript Notes<\/title>/);
		assert.equal((await request(origin, `/api/notes/${data.note.id}`, 200, { cookie })).data.note.body, fixtures.note.body);
		assert.equal(sourceExport(checkout).digest, edited);
		console.log('typescript Notes passed Studio preview routing, source edits, export and retained development data');
	} finally {
		try { await stop?.(); }
		finally {
			await rm(checkout, { force: true, recursive: true });
			await administrator.query('DROP DATABASE IF EXISTS ' + schema);
		}
	}
}

/** Builds and verifies the real Notes app through the Studio lifecycle, including fresh code and retained data. */
async function verify(runtime, source) {
	const folder = resolve(root, runtime);
	const checkout = resolve(folder, 'app');
	const socket = resolve(root, runtime[0] + '.sock');
	const schema = `db3_studio_notes_${randomBytes(6).toString('hex')}`;
	await administrator.query('CREATE DATABASE ' + schema);
	let supervisor, checks;
	try {
		await mkdir(folder);
		await mkdir(resolve(folder, 'home'));
		await stage(resolve(source), checkout, runtime);
		assert.equal(await workspaceToolchain(checkout), runtime);
		const before = sourceExport(checkout);
		const packaged = before.paths.has('framework-preview/contracts/sections.json');
		if (packaged) {
			const framework = runtime === 'go' ? /^framework-preview\/go-proxy\/github\.com\/db3ai\/framework-go\/@v\/v[\d.]+\.zip$/
				: /^framework-preview\/crates\/db3-app-[\d.]+\/src\/storage\/local\.rs$/;
			assert.ok([...before.paths].some(path => framework.test(path)));
			await restoreCheckout(checkout, before);
		} else assert.ok(before.paths.has(runtime === 'go' ? 'storage/local.go' : 'packages/app/src/storage/local.rs'));
		const appSource = runtime === 'go' ? 'apps/notes/http.go' : packaged ? 'src/routes.rs' : 'apps/demo/src/routes.rs';
		assert.ok(before.paths.has(appSource));
		const configuration = developmentEnvironment(checkout, schema, await availablePort());
		if (!packaged) configuration.DB3_CONTRACTS_DIR = fileURLToPath(new URL('.', import.meta.url));
		// Keep the package download caches. Cargo's compiled workspace stays under this checkout.
		for (const key of Object.keys(configuration)) if (configuration[key] === undefined) delete configuration[key];
		supervisor = new NativeDevelopment(runtime, configuration, checkout);
		checks = await serveNativeChecks(supervisor, socket);
		const { health } = await supervisor.refresh();
		const built = sourceExport(checkout);
		const generated = [...built.paths].filter(path => !before.paths.has(path));
		assert.equal(built.digest, before.digest, `generated files must stay out of the source snapshot (${generated.slice(0, 12).join(', ')})`);
		assert.equal(await generatedBuildDirectory(checkout), runtime === 'go' ? 'bin' : 'target');
		if (runtime === 'rust') {
			const target = resolve(checkout, 'target/debug');
			assert.equal(await realpath(target), target, 'Rust preview must own its compiled application and test outputs.');
		}
		const origin = configuration.APP_ORIGIN;
		await request(origin, health, 200);
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: fixtures.owner });
		assert.ok(cookie);
		const { data } = await request(origin, '/api/notes', 201, { method: 'POST', body: fixtures.note, cookie });
		const editedFile = resolve(checkout, appSource);
		await editPreview(editedFile, runtime);
		const edited = sourceExport(checkout).digest;
		assert.notEqual(edited, before.digest);
		assert.equal(await checkNativePreview(socket), health);
		assert.equal(sourceExport(checkout).digest, edited);
		if (runtime === 'go') assert.equal((await request(origin, '/api/config', 200)).data.name, 'Studio compiled Go Notes');
		else {
			const home = await fetch(origin, { signal: AbortSignal.timeout(5000) });
			assert.equal(home.status, 200);
			assert.match(await home.text(), /<title>Studio compiled Rust Notes<\/title>/);
		}
		const retained = await request(origin, `/api/notes/${data.note.id}`, 200, { cookie });
		assert.equal(retained.data.note.body, fixtures.note.body);
		const working = await readFile(editedFile, 'utf8');
		try {
			await writeFile(editedFile, 'Studio fixture with deliberately invalid source\n');
			await assert.rejects(checkNativePreview(socket), error => /Native build exited/.test(error.message) && error.message.includes(basename(editedFile)));
			assert.equal((await request(origin, `/api/notes/${data.note.id}`, 200, { cookie })).data.note.body, fixtures.note.body);
		} finally { await writeFile(editedFile, working); }
		console.log(`${runtime} Notes passed Studio build, test, migration, fresh preview, failed build recovery and retained development data`);
	} finally {
		try {
			await supervisor?.close();
			if (checks) { const closed = once(checks, 'close'); checks.close(); await closed; }
		} finally { await administrator.query('DROP DATABASE ' + schema); }
	}
}

try {
	await verifyCompatibilityCase('cloud.studio-development.v1', 'TypeScript', verifyTypeScript);
	await verifyCompatibilityCase('cloud.studio-development.v1', 'Go', () => verify('go', go));
	await verifyCompatibilityCase('cloud.studio-development.v1', 'Rust', () => verify('rust', rust));
} finally {
	try { await administrator.end(); }
	finally { await rm(root, { force: true, recursive: true }); }
}
