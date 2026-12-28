import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, open, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { createClient } from '@redis/client';
import { buildWorkflowBinaries, buildWorkflowPeer, notesBuildProfiles, prepareWorkflowProjects } from './native/workflow-projects.mjs';
import { requiresCloudCheckout, sha256, workflowGuideEvidence, workflowSourceEvidence } from './workflow-evidence.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const editions = ['TypeScript', 'Go', 'Rust'];
const prefix = 'DB3_COMPATIBILITY ';

/** Runs one registered section with the shared source and installed-release checks. */
export async function runCompatibilityGate(suite, { installedProbes = false, catalogName = suite } = {}) {
	assert.match(suite, /^[a-z-]+$/);
	assert.match(catalogName, /^[a-z-]+$/);
	const catalogPath = `contracts/fixtures/${catalogName}-cases-v1.json`;
	const catalogText = await readFile(join(source, catalogPath), 'utf8');
	const catalog = JSON.parse(catalogText);
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			case: { type: 'string', multiple: true }, all: { type: 'boolean' }, 'peer-release': { type: 'string' },
			report: { type: 'string' }, list: { type: 'boolean' }, help: { type: 'boolean' },
		},
	});
	if (values.help) {
		const needsBrowser = suite === 'requests' || catalog.cases.some(item => item.args.includes('--browser'));
		console.log(`node contracts/check-${suite}.mjs GO_CHECKOUT RUST_CHECKOUT [--all | --case CASE_ID] [--peer-release DIRECTORY] [--report NEW_FILE]\n`
			+ 'Set DB3_TEST_DATABASE_URL to disposable loopback MariaDB. Redis cases use DB3_TEST_REDIS_URL. Provide DB3_TEST_MYSQL_URL to include MySQL in native vector checks. '
			+ (requiresCloudCheckout(suite, catalog.cases) ? 'Cloud-dependent cases use DB3_CLOUD_CHECKOUT. ' : '')
			+ (needsBrowser ? 'Browser cases use Playwright with Chromium and require OpenSSL. ' : '')
			+ 'The native rolling-upgrade case uses --peer-release. Use --list for case IDs.');
		return;
	}
	if (values.list) {
		for (const item of catalog.cases) console.log(item.id);
		return;
	}
	try { await checkCompatibility(suite, catalogPath, catalogText, catalog, values, positionals, installedProbes); }
	catch (error) { console.error(error.message); process.exitCode = 1; }
}

/** Runs the same selected cases against source executables and fresh local packages. */
async function checkCompatibility(suite, catalogPath, catalogText, catalog, values, positionals, installedProbes) {
	assert.equal(positionals.length, 2, 'Supply the Go and Rust checkouts. Use --help for options.');
	const [typescript, go, rust] = await Promise.all([source, ...positionals].map(path => realpath(path)));
	const roots = { typescript, go, rust };
	assert.ok(!values.all || !values.case, 'Choose either --all or specific cases.');
	const selection = values.case ?? catalog.cases.filter(item => values.all || !item.requires).map(item => item.id);
	assert.equal(new Set(selection).size, selection.length, 'Select each compatibility case once.');
	const cases = selection.map(id => {
		const item = catalog.cases.find(test => test.id === id);
		assert.ok(item, `Unknown compatibility case ${id}. Use --list for the available cases.`);
		return item;
	});
	if (requiresCloudCheckout(suite, cases)) {
		assert.ok(process.env.DB3_CLOUD_CHECKOUT, 'Set DB3_CLOUD_CHECKOUT to the local db3.ai checkout.');
		roots.cloud = await realpath(resolve(process.env.DB3_CLOUD_CHECKOUT));
	}
	assert.equal(catalog.format, 1);
	assert.equal(catalog.backend, 'mariadb');
	const profiles = new Map();
	for (const item of cases) {
		const { id, runner, args, requires, editions: scope, profile, packaged, optionalMySQL, sourceRunner, timeout } = item;
		assert.match(id, new RegExp(`^${suite}\\.[a-z][a-z\\d-]*\\.v\\d+$`));
		assert.match(runner, /^test-[a-z\d-]+\.mjs$/);
		assert.ok(args.every(arg => /^--[a-z-]+$/.test(arg)));
		assert.ok([undefined, 'redis', 'native-peer', 'cloud-checkout'].includes(requires));
		assert.deepEqual(scope ?? editions, requires === 'native-peer' ? ['Go', 'Rust'] : editions);
		assert.ok(packaged === undefined || typeof packaged === 'boolean');
		assert.ok(optionalMySQL === undefined || optionalMySQL === true);
		assert.ok(sourceRunner === undefined || typeof sourceRunner === 'boolean');
		assert.ok(timeout === undefined || Number.isSafeInteger(timeout) && timeout > 0);
		const build = profile === undefined && suite === 'workflows' ? (requires === 'redis' ? 'redis-queue' : 'database') : profile ?? null;
		assert.ok(build === null || Object.hasOwn(notesBuildProfiles, build), `Unsupported build profile for ${id}.`);
		if (!profiles.has(build)) profiles.set(build, []);
		profiles.get(build).push(item);
	}
	const redis = cases.some(item => item.requires === 'redis');
	const s3 = [...profiles.keys()].some(profile => notesBuildProfiles[profile]?.example === 'notes-s3');
	const needsPeer = cases.some(item => item.requires === 'native-peer');
	const intercomNotifications = cases.some(item => item.id === 'realtime.intercom-notifications.v1');
	const database = loopbackAddress('DB3_TEST_DATABASE_URL', ['mysql:', 'mariadb:']);
	const broker = redis ? loopbackAddress('DB3_TEST_REDIS_URL', ['redis:']) : undefined;
	const mysql = cases.some(item => item.optionalMySQL) && process.env.DB3_TEST_MYSQL_URL
		? loopbackAddress('DB3_TEST_MYSQL_URL', ['mysql:']) : undefined;
	assert.ok(Boolean(values['peer-release']) === needsPeer, 'Supply --peer-release DIRECTORY when selecting the native rolling-upgrade case.');
	const peerRelease = needsPeer ? await realpath(resolve(values['peer-release'])) : undefined;

	const reportFile = values.report ? await open(resolve(values.report), 'wx', 0o600) : null;
	const report = {
		format: 1, backend: catalog.backend, catalog: { path: catalogPath, sha256: sha256(catalogText) },
		startedAt: new Date().toISOString(), status: 'failed',
		cases: cases.map(({ id, runner, topics, requires, editions: scope }) => ({
			id, runner, topics, requires, source: pending(scope), packaged: pending(scope),
		})),
	};
	let scratch;
	let phase = 'guide and source verification';
	try {
		const registry = JSON.parse(await readFile(join(typescript, 'contracts/sections.json'), 'utf8'));
		report.guides = await workflowGuideEvidence(roots, registry[catalog.section], cases, catalog.contractHeadings);
		report.sources = await workflowSourceEvidence(roots);
		phase = 'disposable service verification';
		report.services = await fixtureVersions(database, broker);
		if (mysql) {
			report.services.mysql = await sqlFixtureVersion(mysql);
			assert.doesNotMatch(report.services.mysql, /MariaDB/i, 'Use MySQL at DB3_TEST_MYSQL_URL.');
		}
		scratch = await realpath(await mkdtemp(join(tmpdir(), `db3-${suite}-gate-`)));
		const env = {
			...process.env, DB3_TEST_DATABASE_URL: database.href, DB3_TEST_REDIS_URL: broker?.href ?? '',
			DB3_TEST_MYSQL_URL: '', DB3_TEST_MYSQL_SOCKET: '',
			DB3_FRAMEWORK_REPOSITORY_URL: '', DB3_COMPATIBILITY_EVIDENCE: '1',
			TMPDIR: scratch,
			OPENAI_API_KEY: '', DB3_AI_API_KEY: '', STRIPE_SECRET_KEY: '', DB3_DEMO_AI_MODE: 'simulated',
			OPENROUTER_API_KEY: '', GROQ_API_KEY: '', DEEPSEEK_API_KEY: '', XAI_API_KEY: '', OPENAI_AGENTS_TRACING_DISABLED: 'true',
			PLATFORM_DEVTOOLS_EVENTS_URL: 'http://127.0.0.1:1/api/events',
			GOWORK: 'off', GOTOOLCHAIN: 'local', GOPROXY: 'off', GOSUMDB: 'off', GONOPROXY: 'none',
			GOFLAGS: [process.env.GOFLAGS, '-modcacherw'].filter(Boolean).join(' '),
			CARGO_TARGET_DIR: resolve(process.env.CARGO_TARGET_DIR || join(rust, 'target')),
			CARGO_NET_OFFLINE: 'true', CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || '1',
			CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_TEST_DEBUG: '0', CARGO_INCREMENTAL: '0',
		};
		delete env.DB3_NOTES_TEST_TYPESCRIPT_APP;
		delete env.DB3_GO_NOTES_BIN;
		delete env.DB3_RUST_NOTES_BIN;
		delete env.DB3_COMPATIBILITY_PACKAGE_ROOT;
		delete env.DB3_TEST_RUST_PREVIOUS_BUDGET_BINARY;
		delete env.DB3_TEST_RUST_PREVIOUS_BINARY;
		delete env.CARGO_BUILD_TARGET;
		const addresses = [database, ...(broker ? [broker] : []), ...(mysql ? [mysql] : [])];
		/** Runs build and metadata tools with diagnostics scoped to the same disposable service URLs. */
		const run = (command, args, cwd, childEnv) => successful(command, args, cwd, childEnv, addresses);
		phase = 'toolchain verification';
		report.toolchains = {
			node: process.version, go: await run('go', ['version'], go, env), rust: await run('rustc', ['--version'], rust, env),
			cargo: await run('cargo', ['--version'], rust, env), npm: await run('npm', ['--version'], typescript, env),
		};
		phase = 'native peer build';
		if (peerRelease) console.error('Building the preceding Go and Rust Notes packages.');
		const peer = peerRelease ? await buildWorkflowPeer(peerRelease, scratch, env, run) : undefined;
		if (peer) report.peer = peer.artifacts;
		const { cloud: _cloud, ...editionSources } = report.sources;
		const packageRoot = process.env.DB3_COMPATIBILITY_PACKAGE_ROOT;
		for (const mode of ['source', 'packaged']) {
			phase = `${mode} project preparation`;
			const candidate = await prepareWorkflowProjects({
				roots, scratch, env, run, mode, redis, s3, installedProbes, stripeBilling: profiles.has('stripe-billing'), intercomNotifications,
				sharedPackages: packageRoot ? { root: packageRoot, sources: editionSources, toolchains: report.toolchains } : undefined,
			});
			if (candidate.artifacts) {
				report.artifacts = candidate.artifacts;
				if (peer) {
					for (const edition of ['go', 'rust']) {
						assert.notEqual(peer.artifacts[edition], report.artifacts[edition], `Use a different ${edition} framework package as the peer.`);
					}
				}
			}
			const packed = mode === 'packaged';
			for (const [profile, selected] of profiles) {
				const testEnv = { ...env };
				if (profile) {
					phase = `${mode} ${profile} build`;
					console.error(`Building ${mode} Notes for the ${profile} profile.`);
					const binaries = await buildWorkflowBinaries(candidate, env, run, profile);
					testEnv.DB3_GO_NOTES_BIN = binaries.go;
					testEnv.DB3_RUST_NOTES_BIN = binaries.rust;
				}
				if (packed) testEnv.DB3_NOTES_TEST_TYPESCRIPT_APP = candidate.projects.typescript;
				for (const item of selected) {
					phase = `${mode} ${item.id}`;
					const entry = report.cases.find(row => row.id === item.id);
					// A probe can retain source-only test helpers while launching the generated consumers.
					const runnerRoot = packed && installedProbes && !item.sourceRunner ? candidate.projects.typescript : typescript;
					const caseEnv = item.optionalMySQL && mysql ? { ...testEnv, DB3_TEST_MYSQL_URL: mysql.href } : testEnv;
					const cloud = requiresCloudCheckout(suite, [item]) ? roots.cloud : undefined;
					runCase(item, { projects: candidate.projects, runnerRoot, packed, cloud,
						peer: item.requires === 'native-peer' ? peer : undefined, outcomes: entry[mode], phase, env: caseEnv, addresses });
				}
			}
		}
		phase = 'source identity verification';
		assert.deepEqual(await workflowSourceEvidence(roots), report.sources, 'A source checkout changed during the gate.');
		report.status = 'passed';
	} catch (error) {
		report.failure = { phase, message: error.message };
		throw error;
	} finally {
		try { if (scratch) await rm(scratch, { recursive: true, force: true }); }
		finally {
			report.finishedAt = new Date().toISOString();
			const result = JSON.stringify(report, null, '\t') + '\n';
			if (reportFile) {
				try { await reportFile.writeFile(result); } finally { await reportFile.close(); }
			console.error(`Compatibility evidence saved to ${resolve(values.report)}.`);
			} else process.stdout.write(result);
		}
	}
}

/** Restricts each dependency to the IPv4 loopback endpoint used by the disposable fixtures. */
function loopbackAddress(variable, protocols) {
	const address = process.env[variable];
	assert.ok(address && URL.canParse(address), `Set ${variable} to a disposable server on IPv4 loopback.`);
	const parsed = new URL(address);
	assert.ok(protocols.includes(parsed.protocol) && parsed.hostname === '127.0.0.1', `Use a disposable IPv4 loopback URL for ${variable}.`);
	return parsed;
}

/** Reads the version of a disposable SQL server without recording its connection details. */
async function sqlFixtureVersion(database) {
	const sql = await createConnection({
		host: database.hostname, port: Number(database.port || 3306),
		user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5_000,
	});
	try {
		const [[row]] = await sql.query('SELECT VERSION() AS version');
		return row.version;
	} finally {
		await sql.end();
	}
}

/** Identifies the services behind the gate without recording their connection details. */
async function fixtureVersions(database, broker) {
	const mariadb = await sqlFixtureVersion(database);
	assert.match(mariadb, /MariaDB/i, 'The compatibility fixtures require MariaDB.');
	if (!broker) return { mariadb };
	const client = createClient({ url: broker.href, socket: { connectTimeout: 5_000, reconnectStrategy: false } });
	client.on('error', () => {});
	try {
		await client.connect();
		const server = await client.info('server');
		const version = /^(valkey|redis)_version:([^\r\n]+)/gm;
		const versions = Object.fromEntries([...server.matchAll(version)].map(([, name, value]) => [name, value]));
		assert.ok(versions.valkey || versions.redis, 'The broker must report a Redis or Valkey version.');
		return { mariadb, ...(versions.valkey ? { valkey: versions.valkey } : { redis: versions.redis }) };
	} finally {
		if (client.isOpen) await client.close();
	}
}

/** Runs a declared probe and accepts only a successful exit with every expected edition result. */
function runCase(item, { projects, runnerRoot, packed, cloud, peer, outcomes, phase, env, addresses }) {
	console.error(`Checking ${phase}.`);
	const args = ['--import', 'tsx', join(runnerRoot, 'contracts', item.runner),
		...(cloud ? [cloud] : []), projects.go, projects.rust, ...item.args];
	if (packed && item.packaged) args.push('--packaged');
	if (peer) args.push('--peer-go-notes', peer.binaries.go, '--peer-rust-notes', peer.binaries.rust,
		'--peer-go-project', peer.projects.go, '--peer-rust-project', peer.projects.rust);
	const result = execute(process.execPath, args, runnerRoot, env, item.timeout);
	checkCaseResult(item.id, result, outcomes);
	if (result.status !== 0) printDiagnostics(result, addresses);
	assert.equal(result.status, 0, `${phase} failed or did not finish.`);
	assert.ok(Object.values(outcomes).every(status => status === 'passed'), `${phase} is missing an edition result.`);
	console.error(`${phase} passed in ${Object.keys(outcomes).join(', ')}.`);
}

/** Provides an explicit outcome for every required edition, even after an early failure. */
function pending(scope = editions) {
	return Object.fromEntries(scope.map(edition => [edition, 'not-run']));
}

/** Accepts only completed probes in their declared case and edition. */
function checkCaseResult(id, result, outcomes) {
	for (const line of (result.stdout ?? '').split('\n')) {
		if (!line.startsWith(prefix)) continue;
		const event = JSON.parse(line.slice(prefix.length));
		assert.ok(event.id === id && Object.hasOwn(outcomes, event.edition), `Unexpected edition evidence for ${id}.`);
		const expected = { started: 'not-run', passed: 'started' }[event.status];
		assert.equal(outcomes[event.edition], expected, `Invalid ${event.edition} evidence order for ${id}.`);
		outcomes[event.edition] = event.status;
	}
	for (const edition of Object.keys(outcomes)) {
		if (outcomes[edition] === 'started') outcomes[edition] = 'failed';
	}
}

/** Starts one finite tool without shell expansion. */
function execute(command, args, cwd, env, timeout = 300_000) {
	return spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 });
}

/** Checks a staging or build command and returns its exact standard output. */
function successful(command, args, cwd, env, addresses) {
	const result = execute(command, args, cwd, env);
	if (result.status !== 0) {
		printDiagnostics(result, addresses);
		throw new Error(`${command} ${args[0]} failed (${result.status ?? result.signal ?? result.error?.code}).`);
	}
	return result.stdout.trim();
}

/** Emits bounded tool diagnostics without disclosing disposable service credentials. */
function printDiagnostics(result, addresses) {
	let output = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n');
	for (const address of addresses) {
		const secrets = [address.href, address.password, decodeURIComponent(address.password)];
		for (const secret of secrets) if (secret) output = output.replaceAll(secret, '[redacted]');
	}
	if (output) console.error(output.slice(-8_000));
}
