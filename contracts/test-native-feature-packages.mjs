import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConnection } from 'mysql2/promise';
import { copySources, sourceFiles } from './native/files.mjs';
import { installedClient, retiredEntry, unavailableClient } from './native/featureBrowser.mjs';
import { registerNavigationViewers, seedNavigation, verifyNavigation, verifyWorkspaceFeature } from './native/workspaceFeature.mjs';
import { writeGoProjectFiles, writeRustProjectFiles } from './native/projectFiles.mjs';
import {
	featureTable, fixtureCargoHome, goFeatureModule, goFrameworkModule, rustFeatureAlias, rustFeatureCrate,
	rustFeatureRegistry, writeGoFeatureProxy, writeRustFeatureRegistry,
} from './native/featurePackages.mjs';
import { availablePort, bounded, prepare, request, start } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && (!options.length || options.join() === '--browser'),
	'Usage: node contracts/test-native-feature-packages.mjs GO_CHECKOUT RUST_CHECKOUT [--browser]');
const database = new URL(process.env.DB3_TEST_DATABASE_URL ?? 'file:///');
assert.ok(['mariadb:', 'mysql:'].includes(database.protocol) && database.hostname === '127.0.0.1',
	'Set DB3_TEST_DATABASE_URL to a disposable loopback MariaDB login.');
const login = {
	host: database.hostname, port: Number(database.port || 3306), user: decodeURIComponent(database.username),
	password: decodeURIComponent(database.password), connectTimeout: 5000,
};
const fixture = JSON.parse(await readFile(new URL('fixtures/feature-package-v1.json', import.meta.url), 'utf8'));
const navigation = JSON.parse(await readFile(new URL('fixtures/app-navigation-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.format, 1);
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const workspace = await readFile(join(rust, 'Cargo.toml'), 'utf8');
const frameworkVersion = workspace.match(/^version\s*=\s*"([0-9.]+)"$/m)?.[1];
assert.ok(frameworkVersion, 'Review the framework candidate version.');
const root = await realpath(await mkdtemp(join(tmpdir(), 'db3-native-feature-packages-')));

/** Captures an owned command's result, including expected negative outcomes. */
function result(command, args, cwd, env) {
	const attempt = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 8 << 20 });
	assert.ifError(attempt.error);
	return attempt;
}

/** Preserves diagnostics from a command that must exit with success. */
function output(command, args, cwd, env) {
	const attempt = result(command, args, cwd, env);
	assert.equal(attempt.status, 0, attempt.stderr || attempt.stdout);
	return attempt.stdout;
}

/** Creates a standalone Go Notes source tree with isolated package-manager state. */
async function goConsumer() {
	const cwd = join(root, 'go-notes');
	const generated = 'apps/notes/packaged_apps.go';
	const files = await sourceFiles(go, ['apps/notes', 'cmd/db3-notes', 'db3', 'db3.app.json', 'go.sum']);
	await copySources(go, cwd, files);
	await writeGoProjectFiles(go, cwd, files, goFrameworkModule, frameworkVersion);
	const goVersion = (await readFile(join(cwd, 'go.mod'), 'utf8')).match(/^go ([0-9.]+)$/m)?.[1];
	assert.ok(goVersion, 'Resolve the Go Notes language version.');
	const proxy = await writeGoFeatureProxy(root, fixture, frameworkVersion, goVersion, process.env);
	const cached = output('go', ['env', 'GOMODCACHE'], go, process.env).trim();
	const env = {
		...process.env, GOMODCACHE: join(root, 'go-module-cache'),
		GOFLAGS: [process.env.GOFLAGS, '-modcacherw'].filter(Boolean).join(' '),
		GOPROXY: [proxy, pathToFileURL(join(cached, 'cache/download')).href].join(','),
		GONOPROXY: 'none', GONOSUMDB: 'example.test/*', GOTOOLCHAIN: 'local', GOWORK: 'off',
	};
	const generator = join(root, 'db3-apps-go');
	prepare('Build the Go catalogue generator', 'go', ['build', '-o', generator, './cmd/db3-apps'], go, env);
	output('go', ['mod', 'edit', `-replace=${goFrameworkModule}=${go}`], cwd, env);
	output('go', ['mod', 'tidy'], cwd, env);
	return {
		name: 'Go', cwd, env, generated, generator, generateArgs: [generated, 'notes'], importName: goFeatureModule,
		migrate: ['-migrate'], web: ['-role=web'], ready: 'db3 Go Notes ready', health: '/healthz',
		worker: ['-role=worker'], workerReady: ['db3 Go Notes worker ready', 'Notes workspace summary relay ready.', 'Notes MariaDB queue relay ready.'],
		registration: "SELECT state, JSON_VALUE(definition,'$.version') AS version FROM db3_go_apps WHERE id=?",
		jobStatus: 'SELECT state AS status FROM db3_go_jobs WHERE id=?',
		scheduleDelivery: 'SELECT job_id FROM db3_go_scheduled_occurrences WHERE id=?',
		/** Changes only the host's direct module requirement using the Go toolchain. */
		async select(version) {
			const requirement = version ? `-require=${goFeatureModule}@v${version}` : `-droprequire=${goFeatureModule}`;
			output('go', ['mod', 'edit', requirement], cwd, env);
			if (!version) return;
			const selected = JSON.parse(output('go', ['mod', 'download', '-json', goFeatureModule], cwd, env));
			assert.equal(selected.Version, 'v' + version);
			assert.equal(selected.Replace, undefined);
			assert.ok(selected.Dir.startsWith(join(env.GOMODCACHE, goFeatureModule + '@')));
			assert.match(await readFile(join(cwd, 'go.sum'), 'utf8'), new RegExp(`^${goFeatureModule} v${version} h1:`, 'm'));
		},
		/** Links the unchanged Notes entry point against the newly generated imports. */
		async build(phase) {
			const command = join(cwd, 'db3-notes-' + phase);
			output('go', ['mod', 'tidy'], cwd, env);
			prepare('Build the Go Notes ' + phase, 'go', ['build', '-mod=readonly', '-o', command, './cmd/db3-notes'], cwd, env);
			return command;
		},
	};
}

/** Creates a standalone Rust Notes source tree with a private local Cargo registry. */
async function rustConsumer() {
	const cwd = join(root, 'rust-notes');
	const demo = join(rust, 'apps/demo');
	const crates = { app: 'db3-app', 'http-axum': 'db3-http-axum', 'ssr-vue': 'db3-ssr-vue' };
	const generated = 'src/packaged_apps.rs';
	await copySources(demo, cwd, await sourceFiles(demo, ['src', 'client', 'assets', 'tests']));
	await copySources(rust, cwd, await sourceFiles(rust, ['Cargo.lock', 'db3', 'db3.app.json']));
	await mkdir(join(cwd, 'framework-preview'));
	await writeRustProjectFiles(rust, cwd, crates, frameworkVersion, workspace);
	const manifestPath = join(cwd, 'Cargo.toml');
	let manifest = await readFile(manifestPath, 'utf8');
	for (const [directory, crate] of Object.entries(crates)) {
		manifest = manifest.replace(`"framework-preview/crates/${crate}-${frameworkVersion}"`, JSON.stringify(join(rust, 'packages', directory)));
	}
	const registry = await writeRustFeatureRegistry(root, fixture, frameworkVersion);
	await writeFile(join(cwd, '.cargo/config.toml'), `[registries.feature]
index = "${rustFeatureRegistry}"

[source.feature-index]
registry = "${rustFeatureRegistry}"
replace-with = "feature-fixture"

[source.feature-fixture]
local-registry = ${JSON.stringify(registry)}
`);
	const target = resolve(process.env.CARGO_TARGET_DIR ?? join(rust, 'target'));
	const env = {
		...process.env, CARGO_TARGET_DIR: target, CARGO_NET_OFFLINE: 'true', CARGO_BUILD_JOBS: '1',
		CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_TEST_DEBUG: '0', CARGO_INCREMENTAL: '0',
		CARGO_HOME: await fixtureCargoHome(root),
	};
	prepare('Build the Rust catalogue generator', 'cargo',
		['build', '--locked', '--no-default-features', '-p', 'db3-app', '--bin', 'db3-apps'], rust, env);
	const platform = output('rustc', ['-vV'], cwd, env).match(/^host: (\S+)$/m)?.[1];
	assert.ok(platform, 'Resolve the Rust host toolchain target.');
	const metadataOptions = ['--filter-platform', platform, '--no-default-features'];
	return {
		name: 'Rust', cwd, env, generated, generator: join(target, 'debug', 'db3-apps'), importName: rustFeatureAlias,
		generateArgs: [generated, '--', ...metadataOptions], migrate: ['--migrate'], web: ['--web'],
		ready: 'db3 Rust demo ready', health: '/health',
		worker: ['--worker'], workerReady: ['db3 Rust Notes worker ready', 'Notes MariaDB queue relay ready.'],
		registration: 'SELECT state, version FROM db3_apps WHERE owner=?',
		jobStatus: 'SELECT status FROM db3_queue_jobs WHERE id=?',
		scheduleDelivery: 'SELECT job_id FROM db3_schedule_occurrences WHERE id=?',
		/** Updates the normal dependency and lets Cargo lock the selected crate archive. */
		async select(version) {
			const selected = version
				? manifest.replace('[dependencies]\n', `[dependencies]\n${rustFeatureAlias} = { package = "${rustFeatureCrate}", version = "=${version}", registry = "feature" }\n`)
				: manifest;
			await writeFile(manifestPath, selected);
			if (version === fixture.upgrade) {
				output('cargo', ['update', '-p', rustFeatureCrate, '--precise', version, '--offline'], cwd, env);
			}
			const metadata = JSON.parse(output('cargo', ['metadata', '--offline', '--format-version=1', ...metadataOptions], cwd, env));
			const linked = metadata.packages.find(dependency => dependency.name === rustFeatureCrate);
			if (!version) {
				assert.equal(linked, undefined);
				return;
			}
			assert.equal(linked?.version, version);
			assert.equal(linked?.source, rustFeatureRegistry);
			assert.ok(linked?.manifest_path.startsWith(join(env.CARGO_HOME, 'registry', 'src') + '/'));
		},
		/** Links the normal Notes binary and retains it for later reinstall verification. */
		async build(phase) {
			prepare('Build the Rust Notes ' + phase, 'cargo', ['build', '--locked', '--no-default-features', '-p', 'db3-demo'], cwd, env);
			const command = join(cwd, 'db3-notes-' + phase);
			await copyFile(join(target, 'debug', 'db3-demo'), command, constants.COPYFILE_FICLONE);
			return command;
		},
	};
}

/** Asserts stale bindings fail CI, then regenerates and verifies the exact checked-in source. */
async function generate(edition, version) {
	await edition.select(version);
	const { generator, generateArgs, cwd, env } = edition;
	const check = ['--check', ...generateArgs];
	const stale = result(generator, check, cwd, env);
	assert.notEqual(stale.status, 0, 'A changed package selection must require generation.');
	assert.match(stale.stderr, /regenerat/i);
	output(generator, generateArgs, cwd, env);
	output(generator, check, cwd, env);
	const source = await readFile(join(cwd, edition.generated), 'utf8');
	assert.equal(source.includes(edition.importName), Boolean(version));
	if (version) assert.ok(source.includes(version));
}

/** Checks that the maintained release can admit the real Notes HTTP role. */
async function verifyWeb(edition, command, origin, env, verify) {
	let diagnostics = '';
	const stop = await start({
		name: edition.name + ' packaged web', command, args: edition.web, cwd: edition.cwd, env, ready: edition.ready,
		/** Retains a bounded tail of host output for failed assertions. */
		onOutput: chunk => { diagnostics = (diagnostics + chunk).slice(-3_000); },
	});
	try {
		const response = await fetch(origin + edition.health, { signal: AbortSignal.timeout(5_000) });
		await response.arrayBuffer();
		assert.equal(response.status, 200);
		return await verify();
	} catch (error) {
		throw new Error(`${edition.name} packaged web check failed: ${error.message}\n${diagnostics}`, { cause: error });
	} finally {
		await stop();
	}
}

/** Projects the fixture inventory with separate source, version, and admission facts. */
function packageInventory(edition, version, state, installedVersion, registered, ready) {
	const { description, model, job, schedule, rustRoute } = fixture.inventory;
	return {
		manifest: {
			id: fixture.id, name: fixture.name, version, apiVersion: fixture.apiVersion,
			icon: navigation.icon, description, navigation: fixture.client.navigation,
		},
		registered, state, ready, installedVersion,
		models: [model], routes: edition.name === 'Rust' ? [rustRoute] : [], jobs: [job], schedules: [schedule],
	};
}

/** Verifies the package's catalogue row in an ordinary maintenance invocation. */
function cliInventory(edition, command, env) {
	return JSON.parse(output(command, ['apps:list', '--json'], edition.cwd, env)).find(app => app.manifest.id === fixture.id);
}

/** Reads the same catalogue row through the authorized browser-facing route. */
async function httpInventory(origin, cookie) {
	const result = await request(origin, '/api/apps', 200, { cookie });
	assert.match(result.headers.get('cache-control'), /no-store/);
	assert.equal(result.data.canManage, false);
	return result.data.apps.find(app => app.manifest.id === fixture.id);
}

/** Proves install, mixed-version service, package removal and reinstall over one fixture database. */
async function verifyLifecycle(edition, admin, browser) {
	const schema = 'db3_feature_labels_' + randomBytes(8).toString('hex');
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const url = new URL(database);
	url.pathname = schema;
	const env = {
		...edition.env, HOST: '127.0.0.1', PORT: port, DB3_DEMO_PORT: port, APP_ORIGIN: origin,
		DATABASE_URL: url.href, DB3_DEMO_DATABASE_URL: url.href,
		DB3_DATABASE_DSN: `${login.user}:${login.password}@tcp(${login.host}:${login.port})/${schema}?parseTime=true`,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_DATA_ROOT: join(edition.cwd, 'var'),
		DB3_NOTES_FILES: join(edition.cwd, 'var/files'), OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
		DB3_DEMO_AI_MODE: 'simulated', DB3_NOTES_WORKSPACE_SUMMARY: edition.name === 'Rust' ? '1' : '', DB3_NOTES_WORKFLOW_WEBHOOKS: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '',
		DB3_NOTES_NOTIFICATION_OUTBOX: '', DB3_NOTES_WEB_PUSH: '', DB3_NOTES_REALTIME_URL: '',
		QUEUE_DRIVER: 'database', DB3_NOTES_REALTIME_TOKEN: randomBytes(32).toString('base64url'), DB3_NOTES_QUEUE_PUSH_ONLY: '',
		DB3_STORAGE_DISKS: '', DB3_NOTES_DISK: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '',
		DB3_NOTES_MACHINE_GRANT_FILE: '', GOOGLE_AUTH_CLIENT_ID: '', GOOGLE_AUTH_CLIENT_IDS: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	await admin.query('CREATE DATABASE ??', [schema]);
	let sql;
	try {
		sql = await createConnection({ ...login, database: schema });

		/** Reads the durable feature receipt from the active edition. */
		async function registration() {
			const [rows] = await sql.execute(edition.registration, [fixture.id]);
			return rows[0];
		}

		await generate(edition, fixture.baseline);
		const initial = await edition.build('initial');
		output(initial, edition.migrate, edition.cwd, env);
		assert.equal(await registration(), undefined, 'Fetching a package must not install its database schema.');
		assert.deepEqual(cliInventory(edition, initial, env), packageInventory(edition, fixture.baseline, 'available', null, true, false));
		const { viewers, notePath } = await verifyWeb(edition, initial, origin, env, async () => {
			const accounts = await registerNavigationViewers(origin, navigation);
			const { cookie } = accounts.get('owner');
			const { data: { note } } = await request(origin, '/api/notes', 201, {
				method: 'POST', body: { title: 'Review a label', body: 'One owned note for the packaged browser test.' }, cookie,
			});
			await unavailableClient(origin, cookie);
			return { viewers: accounts, notePath: '/api/notes/' + note.id };
		});
		const { cookie } = viewers.get('owner');
		output(initial, ['apps:install', fixture.id], edition.cwd, env);
		output(initial, ['apps:install', navigation.workspace.appId], edition.cwd, env);
		assert.deepEqual(await registration(), { state: 'enabled', version: fixture.baseline });
		await sql.query('INSERT INTO ?? (id, label) VALUES (?, ?)', [featureTable, 1, fixture.label]);
		await seedNavigation(sql, viewers);
		const baseline = await verifyWeb(edition, initial, origin, env, async () => {
			assert.deepEqual(await httpInventory(origin, cookie), packageInventory(edition, fixture.baseline, 'enabled', fixture.baseline, true, true));
			if (edition.name === 'Rust') {
				assert.deepEqual((await request(origin, fixture.inventory.rustRoute.path, 200, { cookie })).data, { name: fixture.name });
			}
			const client = await installedClient(origin, cookie, fixture, fixture.baseline, browser);
			await verifyNavigation(origin, navigation, viewers);
			await verifyWorkspaceFeature(origin, navigation, viewers, browser);
			return client;
		});
		console.log(edition.name + ' resolved and installed packaged Note Labels ' + fixture.baseline);
		const schedule = fixture.inventory.schedule.name;
		const schedules = output(initial, ['scheduler:list'], edition.cwd, {
			...env, DB3_NOTES_WORKSPACE_SUMMARY: '',
		}).trim().split('\n');
		assert.ok(schedules.includes([schedule, 'Hourly', fixture.inventory.job].join('\t')));
		assert.ok(!schedules.some(line => line.startsWith('demo.workspace-summary\t')));
		if (edition.name === 'Go') {
			output(initial, ['apps:install', 'workspace-summary'], edition.cwd, env);
		}

		await generate(edition, fixture.upgrade);
		const upgraded = await edition.build('upgrade');
		assert.deepEqual(cliInventory(edition, upgraded, env), packageInventory(edition, fixture.upgrade, 'enabled', fixture.baseline, true, false));
		const nextPort = String(await availablePort());
		const nextOrigin = 'http://127.0.0.1:' + nextPort;
		const nextEnv = { ...env, PORT: nextPort, DB3_DEMO_PORT: nextPort, APP_ORIGIN: nextOrigin };
		const workerEnv = { ...env, DB3_NOTES_REALTIME_URL: origin + '/_internal/realtime/publish', DB3_NOTES_QUEUE_PUSH_ONLY: '1' };
		const edit = 'Saved by the previous web process after expansion.';
		const olderInventory = packageInventory(edition, fixture.baseline, 'enabled', fixture.upgrade, true, true);
		let scheduledJob;
		/** Verifies the exact manual delivery through the public history command. */
		function assertRetainedRun(command) {
			const rows = output(command, ['scheduler:history', '--status=succeeded', '--limit', '200'], edition.cwd, env)
				.trim().split('\n').map(line => line.split('\t').slice(1, 5));
			assert.deepEqual(rows.find(row => row[2] === scheduledJob), [schedule, 'succeeded', scheduledJob, '1']);
		}
		const upgrade = await verifyWeb(edition, initial, origin, env, async () => {
			const summary = Promise.withResolvers();
			const labelRefresh = 'Note Labels ' + fixture.baseline + ' refreshed ' + viewers.size + ' viewer settings for ';
			const completed = [];
			let refresh;
			let refreshID;
			let workerOutput = '';
			const stopWorker = await start({
				name: edition.name + ' previous packaged worker', command: initial, cwd: edition.cwd,
				env: workerEnv, args: edition.worker, ready: edition.workerReady,
				/** Observes application jobs on the previous worker after the new release queues them. */
				onOutput(chunk) {
					workerOutput = (workerOutput + chunk).slice(-3000);
					if (workerOutput.includes('Notes workspace summary: 1 saved notes')) summary.resolve();
					if (refreshID && workerOutput.includes(labelRefresh + refreshID + '.')) refresh.resolve();
				},
			});

			/** Observes the expected delivery on the previous build before checking its saved outcome. */
			async function expectRefresh(id) {
				assert.match(id ?? '', /^[A-Z0-9]{26}$/);
				refresh = Promise.withResolvers();
				refreshID = id;
				if (workerOutput.includes(labelRefresh + id + '.')) refresh.resolve();
				await bounded(refresh.promise, 8_000, edition.name + ' earlier worker handled the installed package job');
				completed.push(id);
			}

			let selected;
			try {
				output(upgraded, ['apps:expand', fixture.id], edition.cwd, env);
				assert.deepEqual(await registration(), { state: 'enabled', version: fixture.upgrade });
				assert.deepEqual(await httpInventory(origin, cookie), olderInventory);
				const [rows] = await sql.query('SELECT label, colour FROM ??', [featureTable]);
				assert.deepEqual(rows, [{ label: fixture.label, colour: null }]);
				await sql.query('UPDATE ?? SET colour=? WHERE id=1', [featureTable, fixture.colour]);
				await request(origin, notePath, 200, { method: 'PATCH', cookie, body: { body: edit } });

				selected = await verifyWeb(edition, upgraded, nextOrigin, nextEnv, async () => {
					assert.equal((await request(nextOrigin, notePath, 200, { cookie })).data.note.body, edit);
					assert.deepEqual(await httpInventory(nextOrigin, cookie), packageInventory(edition, fixture.upgrade, 'enabled', fixture.upgrade, true, true));
					await retiredEntry(nextOrigin, cookie, baseline);
					assert.match(output(upgraded, ['scheduler:run', 'demo.workspace-summary'], edition.cwd, workerEnv),
						/Queued demo\.workspace-summary/);
					await bounded(summary.promise, 8_000, edition.name + ' earlier worker received the new release’s work');
					const dispatched = output(upgraded, ['queue:dispatch', fixture.inventory.job, '{}', '--queue', 'default'], edition.cwd, workerEnv);
					await expectRefresh(dispatched.match(/as job ([A-Z0-9]+)\./)?.[1]);
					const scheduled = output(upgraded, ['scheduler:run', schedule], edition.cwd, workerEnv);
					const occurrence = scheduled.match(/\(([A-Z0-9]{26})\)\./)?.[1];
					assert.ok(occurrence, scheduled);
					const [[run]] = await sql.execute(edition.scheduleDelivery, [occurrence]);
					assert.ok(run?.job_id, 'The accepted schedule must retain its queue delivery ID.');
					scheduledJob = run.job_id;
					await expectRefresh(scheduledJob);
					return installedClient(nextOrigin, cookie, fixture, fixture.upgrade, browser);
				});
			} finally {
				assert.deepEqual(await stopWorker(), { code: 0, signal: null });
			}
			assert.match(output(upgraded, ['scheduler:history', '--status=succeeded'], edition.cwd, env),
				/demo\.workspace-summary\tsucceeded\t/);
			assertRetainedRun(upgraded);
			for (const id of completed) {
				const [receipts] = await sql.execute(edition.jobStatus, [id]);
				assert.deepEqual(receipts, [{ status: 'succeeded' }]);
			}
			return selected;
		});
		await verifyWeb(edition, initial, origin, env, async () => {
			assert.deepEqual(await httpInventory(origin, cookie), olderInventory);
			assert.equal((await request(origin, notePath, 200, { cookie })).data.note.body, edit);
			assert.deepEqual(await installedClient(origin, cookie, fixture, fixture.baseline), baseline);
		});
		await rm(initial);
		console.log(edition.name + ' expanded with the previous web and worker serving, then restarted the previous web');

		output(upgraded, ['apps:disable', fixture.id], edition.cwd, env);
		const withdrawn = result(upgraded, ['queue:dispatch', fixture.inventory.job, '{}'], edition.cwd, env);
		assert.notEqual(withdrawn.status, 0);
		assert.match(withdrawn.stderr, /job is not declared by an active app/);
		const disabled = output(upgraded, ['scheduler:list'], edition.cwd, env);
		assert.ok(!disabled.split('\n').some(line => line.startsWith(schedule + '\t')));
		const disabledRun = result(upgraded, ['scheduler:run', schedule], edition.cwd, env);
		assert.notEqual(disabledRun.status, 0);
		assert.match(disabledRun.stderr, /unknown schedule|no schedule named/);
		assertRetainedRun(upgraded);
		await verifyWeb(edition, upgraded, origin, env, () => unavailableClient(origin, cookie, upgrade));
		output(upgraded, ['apps:enable', fixture.id], edition.cwd, env);
		output(upgraded, ['apps:uninstall', fixture.id], edition.cwd, env);
		assert.deepEqual(await registration(), { state: 'uninstalled', version: fixture.upgrade });
		await generate(edition, null);
		const removed = await edition.build('removed');
		assertRetainedRun(removed);
		const retainedDescription = packageInventory(edition, fixture.upgrade, 'uninstalled', fixture.upgrade, false, false);
		assert.deepEqual(cliInventory(edition, removed, env), retainedDescription);
		const absent = result(removed, ['apps:install', fixture.id], edition.cwd, env);
		assert.notEqual(absent.status, 0);
		assert.match(absent.stderr, new RegExp(fixture.id));
		await verifyWeb(edition, removed, origin, env, async () => {
			assert.deepEqual(await httpInventory(origin, cookie), retainedDescription);
			await unavailableClient(origin, cookie, upgrade);
		});
		output(upgraded, ['apps:install', fixture.id], edition.cwd, env);
		assert.deepEqual(await registration(), { state: 'enabled', version: fixture.upgrade });
		const [retained] = await sql.query('SELECT label, colour FROM ??', [featureTable]);
		assert.deepEqual(retained, [{ label: fixture.label, colour: fixture.colour }]);
		const restored = await verifyWeb(edition, upgraded, origin, env, () => installedClient(origin, cookie, fixture, fixture.upgrade));
		assert.deepEqual(restored, upgrade);
		console.log(edition.name + ' verified the catalogue, retained scheduled jobs, viewer navigation, and packaged clients through upgrade and reinstall');
		return { baseline, upgrade };
	} finally {
		await sql?.end();
		await admin.query('DROP DATABASE ??', [schema]);
	}
}

let admin;
let browser;
try {
	if (options.includes('--browser')) {
		const { chromium } = await import('playwright');
		browser = await chromium.launchPersistentContext(join(root, 'codex-notes-feature-packages-browser'), { channel: 'chrome', headless: true });
		if (!browser.pages().length) await browser.newPage();
	}
	admin = await createConnection(login);
	const goClients = await verifyLifecycle(await goConsumer(), admin, browser);
	const rustClients = await verifyLifecycle(await rustConsumer(), admin, browser);
	assert.deepEqual(rustClients, goClients, 'Both native editions must publish the same manifest and file URLs.');
} finally {
	try {
		try { await browser?.close(); } finally { await admin?.end(); }
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
