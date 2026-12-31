import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { watch } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { bounded, request, start } from './notes-process-fixture.mjs';
import { assertNotesAgentCatalog } from './notes-agent-catalog.mjs';

const [cloud, checkout, image, context, previousImage, ...extra] = process.argv.slice(2);
assert.ok(cloud && checkout && image && context && !extra.length,
	'Usage: node contracts/test-notes-image.mjs CLOUD_CHECKOUT EDITION_CHECKOUT LOCAL_IMAGE LOCAL_DOCKER_CONTEXT [PREVIOUS_LOCAL_IMAGE]');
const dockerEnv = { ...process.env };
delete dockerEnv.DOCKER_HOST;
delete dockerEnv.DOCKER_CONTEXT;
const databaseImage = 'docker.io/library/mariadb:12.3';

/** Executes a bounded command on the selected local Docker engine. */
function docker(args, env = dockerEnv) {
	const result = spawnSync('docker', ['--context', context, ...args], { env, encoding: 'utf8', timeout: 90_000 });
	assert.equal(result.status, 0, `docker ${args[0]} failed: ${result.error?.message ?? result.stderr}`);
	return result.stdout.trim();
}

const endpoint = docker(['context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}']);
assert.match(endpoint, /^unix:\/\//, 'Use a Docker engine on a local Unix socket.');
const candidate = inspectImage(image);
const { platform } = candidate;
assert.match(platform, /^linux\/(arm64|amd64)$/);
if (previousImage) {
	const previous = inspectImage(previousImage);
	assert.equal(previous.platform, platform, 'Both releases must use the same Linux architecture.');
	assert.notEqual(previous.id, candidate.id, 'The earlier release must use a different image.');
}
if (!docker(['image', 'ls', '--quiet', databaseImage])) docker(['pull', '--quiet', databaseImage]);

const profile = JSON.parse(await readFile(resolve(checkout, 'db3.app.json'), 'utf8'));
assert.ok(['db3-notes-go', 'db3-notes-rust'].includes(profile.name), 'Use the Go or Rust Notes release profile.');
const go = profile.name === 'db3-notes-go';
const edition = go ? 'Go' : 'Rust';
const readyWeb = go ? 'db3 Go Notes ready at' : 'db3 Rust demo ready at';
const readyWorker = `db3 ${edition} Notes worker ready`;
const { namespaceFor, renderAgentsList, renderBase, renderMigrate, renderProcesses } = await import(pathToFileURL(resolve(cloud, 'apps/deployments/agent/render.mjs')));
const { readAgentCatalog } = await import(pathToFileURL(resolve(cloud, 'apps/deployments/agent/agent.mjs')));
const values = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const webhook = JSON.parse(await readFile(new URL('fixtures/notes-webhooks.json', import.meta.url), 'utf8'));
const delivery = webhook.deliveries.find(item => item.name === 'keyed');
const flowMount = '/fixtures/notes.flow.json';
const workflowArgs = ['-workflow', flowMount, '-workflow-webhooks'];
const webProcess = profile.processes.find(item => item.kind === 'web');
const splitProfile = go ? {
	...profile, database: { ...profile.database, migrate: [...profile.database.migrate, ...workflowArgs] },
	processes: [
		{ ...webProcess, command: [...webProcess.command, '-role=web', ...workflowArgs] },
		{ name: 'worker', kind: 'worker', command: [...webProcess.command, '-role=worker', ...workflowArgs] },
	],
} : profile;
const id = 'db3-native-notes-' + randomBytes(6).toString('hex');
const appOrigin = 'https://notes-image.example.test';
const dbPassword = randomBytes(24).toString('base64url');
const rootPassword = randomBytes(24).toString('base64url');
const release = {
	id, namespace: id, number: previousImage ? 2 : 1, image, profile: splitProfile, labels: {},
	env: { APP_ORIGIN: appOrigin, DB3_DEMO_AI_MODE: 'simulated' },
	secrets: { APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_PASSWORD: dbPassword },
};
const workflowEnv = go ? webhook.settings : {
	...webhook.settings, DB3_NOTES_FLOW_FILE: flowMount, DB3_NOTES_WORKFLOW_WEBHOOKS: '1',
};
const runtimeEnv = { ...releaseEnvironment(release), ...workflowEnv };
const defaultRelease = { ...release, profile };
const defaultEnv = releaseEnvironment(defaultRelease);
const migration = renderMigrate(release).spec.template.spec.containers[0];
const agents = renderAgentsList(release).spec.template.spec.containers[0];
const deployments = renderProcesses(release).filter(item => item.kind === 'Deployment');
const web = deployments.find(item => item.metadata.name === 'web').spec.template.spec.containers[0];
const worker = deployments.find(item => item.metadata.name === 'worker').spec.template.spec.containers[0];
const earlierRelease = previousImage ? { ...release, number: 1, image: previousImage } : undefined;
const earlierEnv = earlierRelease && { ...releaseEnvironment(earlierRelease), ...workflowEnv };
const root = await mkdtemp(resolve(tmpdir(), 'db3-native-image-test-'));
const disk = resolve(root, 'storage');
const flowPath = resolve(root, 'notes.flow.json');
const workerData = resolve(root, 'worker');
const mail = resolve(workerData, 'mail');
const containers = new Map();
let network = false;

/** Verifies the application image's account and reads its local identity. */
function inspectImage(reference) {
	const [id, platform, user] = docker(['image', 'inspect', reference, '--format', '{{.Id}} {{.Os}}/{{.Architecture}} {{.Config.User}}']).split(' ');
	assert.equal(user, '1000:1000');
	return { id, platform };
}

/** Reads the same rendered environment and credentials Kubernetes would mount. */
function releaseEnvironment(candidate) {
	const base = renderBase(candidate);
	const config = base.find(item => item.kind === 'ConfigMap' && item.metadata.name === 'db3-env').data;
	const secret = base.find(item => item.kind === 'Secret' && item.metadata.name === 'db3-secrets').data;
	return { ...config, ...Object.fromEntries(Object.entries(secret).map(([name, value]) => [name, Buffer.from(value, 'base64').toString()])) };
}

/** Runs a rendered Cloud role with a writable disk and otherwise unchanged release settings. */
function appCommand(container, extraArgs = [], env = runtimeEnv) {
	const [executable, ...args] = container.command;
	const mount = container.volumeMounts.find(volume => volume.name === 'disk-local').mountPath;
	const memory = /^(\d+)Mi$/.exec(container.resources.limits.memory);
	assert.ok(memory, 'Cloud provides the release memory limit in MiB.');
	assert.equal(container.securityContext.allowPrivilegeEscalation, false);
	assert.ok(container.securityContext.capabilities.drop.includes('ALL'));
	return ['--platform', platform, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
		'--memory', `${memory[1]}m`, '--memory-swap', `${memory[1]}m`,
		'--mount', `type=bind,source=${disk},target=${mount}`,
		'--mount', `type=bind,source=${flowPath},target=${flowMount},readonly`, ...extraArgs,
		...Object.keys(env).flatMap(name => ['--env', name]), '--entrypoint', executable, container.image, ...args];
}

/** Runs a release migration to completion against the disposable database. */
function migrate(container, role, env = runtimeEnv) {
	const name = `${id}-${role}`;
	containers.set(name, null);
	docker(['run', '--rm', '--name', name, '--network', id, ...appCommand(container, [], env)], { ...dockerEnv, ...env });
	containers.delete(name);
}

/** Starts an owned container and returns its graceful shutdown function. */
async function launch(role, args, ready, env = runtimeEnv) {
	const name = `${id}-${role}`;
	containers.set(name, null);
	const stop = await start({ command: 'docker', args: ['--context', context, 'run', '--rm', '--name', name, '--network', id, ...args],
		env: { ...dockerEnv, ...env }, cwd: root, name, ready }, 90_000);
	containers.set(name, stop);
	return async () => {
		assert.equal((await stop()).code, 0, `${role} shutdown`);
		containers.delete(name);
	};
}

/** Waits for an atomic Rust mail receipt published after its summary commits. */
function observeSummary() {
	const { promise, resolve: reportReceipt, reject } = Promise.withResolvers();
	const watcher = watch(mail);
	watcher.on('error', reject);
	watcher.on('change', async (_event, filename) => {
		try {
			const files = filename ? [filename] : await readdir(mail);
			for (const file of files.filter(name => name.endsWith('.json'))) {
				const receipt = JSON.parse(await readFile(resolve(mail, file), 'utf8'));
				if (receipt.subject === 'AI summary ready') reportReceipt(receipt);
			}
		} catch (error) {
			if (error.code !== 'ENOENT') reject(error);
		}
	});
	return { promise, close: () => watcher.close() };
}

/** Queries the isolated fixture database. Application containers keep app-level credentials. */
function databaseQuery(statement) {
	return docker(['exec', '--env', 'MYSQL_PWD', `${id}-database`, 'mariadb', '--user=root',
		'--batch', '--skip-column-names', '--database', runtimeEnv.DB_DATABASE, '--execute', statement],
	{ ...dockerEnv, MYSQL_PWD: rootPassword });
}

/** Reads the worker's committed row event from MariaDB without timing-based retries. */
function watchWorkflow(runId, table, expected) {
	const [file, cursor] = databaseQuery('SHOW BINLOG STATUS').split('\t');
	assert.match(file, /^fixture-bin\.\d+$/);
	assert.match(cursor, /^\d+$/);
	const child = spawn('docker', ['--context', context, 'exec', '--env', 'MYSQL_PWD', `${id}-database`,
		'stdbuf', '-oL', 'mariadb-binlog', '--user=root', '--read-from-remote-server', '--stop-never',
		'--stop-never-slave-server-id=22', '--base64-output=decode-rows', '--verbose', `--start-position=${cursor}`, file],
	{ env: { ...dockerEnv, MYSQL_PWD: rootPassword }, stdio: ['ignore', 'pipe', 'pipe'] });
	const { promise, resolve: committed, reject } = Promise.withResolvers();
	let stderr = '';
	child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3_000); });
	child.once('error', reject);
	const exit = new Promise(accept => child.once('close', code => {
		reject(new Error(`Workflow event reader exited (${code}): ${stderr}`));
		accept();
	}));
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
	const update = `### UPDATE \`${runtimeEnv.DB_DATABASE}\`.\`${table}\``;
	let matchingTable = false;
	let matchingRun = false;
	let finished = false;
	lines.on('line', line => {
		if (/^### (UPDATE|INSERT|DELETE)\b/.test(line)) {
			matchingTable = line === update;
			matchingRun = false;
		} else if (matchingTable && line.startsWith('###   @')) {
			matchingRun ||= line.includes(`'${runId}'`);
			finished ||= matchingRun && line.includes(expected);
		} else if (line.startsWith('COMMIT')) {
			if (finished) committed();
			finished = false;
			matchingTable = false;
			matchingRun = false;
		}
	});
	const done = bounded(promise, 30_000, `${edition} workflow commit`);
	done.catch(() => {});
	return { done, async close() {
		lines.close();
		child.kill('SIGTERM');
		try { await bounded(exit, 5_000, 'workflow reader shutdown'); }
		catch { child.kill('SIGKILL'); await exit; }
	} };
}

/** Submits the existing cross-edition webhook fixture and reads its durable receipt. */
async function submitWorkflow(origin, duplicate, key = delivery.key) {
	const reply = await fetch(`${origin}/_db3/flows/${webhook.definition.name}/incoming`, {
		method: 'POST', headers: { Authorization: delivery.authorization, 'Idempotency-Key': key, 'Content-Type': 'application/json' },
		body: delivery.body, signal: AbortSignal.timeout(8_000),
	});
	assert.equal(reply.status, 202, await reply.clone().text());
	const receipt = await reply.json();
	assert.equal(receipt.status, 'accepted');
	assert.equal(receipt.duplicate, duplicate);
	assert.match(receipt.runId, /^[0-9A-HJKMNP-TV-Z]{26}$/);
	return receipt.runId;
}

/** Resolves only the published loopback address for one owned web container. */
function webOrigin(role) {
	const entry = docker(['port', `${id}-${role}`, `${web.ports[0].containerPort}/tcp`]);
	assert.match(entry, /^127\.0\.0\.1:\d+$/);
	return 'http://' + entry;
}

/** Asserts the shared readiness body and authenticated note and file reads after a role restart. */
async function verifyRetainedNote(origin, path, attachment, cookie, contents) {
	const { data: health } = await request(origin, web.readinessProbe.httpGet.path, 200);
	assert.equal(health.checks.database.status, 'ok');
	const { data: saved } = await request(origin, path, 200, { cookie });
	assert.equal(saved.note.title, values.note.title);
	assert.equal(saved.note.body, values.note.body);
	if (!go) assert.equal(saved.note.status, 'ready');
	const download = await fetch(`${origin}${path}/attachments/${attachment.id}`, {
		headers: { Cookie: cookie }, signal: AbortSignal.timeout(8_000),
	});
	assert.equal(download.status, 200);
	assert.equal(await download.text(), contents);
}

/** Starts Go Notes with the origin Cloud assigns to a private environment. */
async function verifyPrivateOrigin(candidate, container) {
	const namespace = namespaceFor(webhook.definition.id);
	const port = container.ports[0].containerPort;
	const origin = `http://${container.name}.${namespace}.svc.cluster.local:${port}`;
	const env = releaseEnvironment({ ...candidate, namespace, env: { ...candidate.env, APP_ORIGIN: origin } });
	const args = appCommand(container, ['--publish', `127.0.0.1::${port}`], env);
	const stop = await launch('private', args, readyWeb, env);
	try {
		const address = webOrigin('private');
		await request(address, container.readinessProbe.httpGet.path, 200);
		const body = { email: values.owner.email, password: values.owner.password };
		await request(address, '/api/login', 403, { method: 'POST', requestOrigin: appOrigin, body });
		const { cookie, headers } = await request(address, '/api/login', 200, { method: 'POST', requestOrigin: origin, body });
		assert.ok(cookie);
		assert.match(headers.get('set-cookie'), /\bHttpOnly\b/);
		assert.doesNotMatch(headers.get('set-cookie'), /\bSecure\b/);
	} finally {
		await stop();
	}
}

try {
	await mkdir(disk);
	await writeFile(flowPath, JSON.stringify(webhook.definition), { mode: 0o644 });
	await mkdir(mail, { recursive: true });
	for (const directory of [disk, workerData, mail]) await chmod(directory, 0o777);
	const catalogue = `${id}-agents`;
	containers.set(catalogue, null);
	const output = docker(['run', '--rm', '--name', catalogue, '--network', 'none', ...appCommand(agents, ['--read-only'], {})]);
	containers.delete(catalogue);
	assertNotesAgentCatalog(go ? 'go' : 'rust', output, readAgentCatalog);
	docker(['network', 'create', id]);
	network = true;
	await launch('database', ['--network-alias', 'mariadb', '--env', 'MARIADB_DATABASE', '--env', 'MARIADB_USER', '--env', 'MARIADB_PASSWORD',
		'--env', 'MARIADB_ROOT_PASSWORD', databaseImage, '--innodb-buffer-pool-size=32M',
		'--log-bin=fixture-bin', '--server-id=21', '--binlog-format=ROW', '--binlog-row-image=FULL'], 'port: 3306', {
		MARIADB_DATABASE: runtimeEnv.DB_DATABASE, MARIADB_USER: runtimeEnv.DB_USER, MARIADB_PASSWORD: dbPassword,
		MARIADB_ROOT_PASSWORD: rootPassword,
	});
	if (earlierRelease) migrate(renderMigrate(earlierRelease).spec.template.spec.containers[0], 'earlier-migration', earlierEnv);
	migrate(migration, 'migration');
	const webArgs = appCommand(web, ['--publish', `127.0.0.1::${web.ports[0].containerPort}`]);
	const stopFirst = await launch('web', webArgs, readyWeb);
	const origin = webOrigin('web');
	const options = { method: 'POST', requestOrigin: appOrigin };
	const health = await request(origin, web.readinessProbe.httpGet.path, 200);
	assert.equal(health.data.checks.database.status, 'ok');
	const owner = await request(origin, '/api/register', 201, { ...options, body: values.owner });
	assert.ok(owner.cookie);
	assert.match(owner.headers.get('set-cookie'), /\bSecure\b/);
	const { data } = await request(origin, '/api/notes', 201, { ...options, cookie: owner.cookie, body: values.note });
	const path = `/api/notes/${data.note.id}`;
	const fileName = 'release.txt';
	const contents = 'Private file from the earlier Notes container';
	const upload = await fetch(origin + path + '/attachments', { method: 'POST',
		headers: { Origin: appOrigin, Cookie: owner.cookie, 'Content-Type': 'application/octet-stream', 'X-Filename': fileName },
		body: contents, signal: AbortSignal.timeout(8_000),
	});
	assert.equal(upload.status, 201, await upload.clone().text());
	const { attachment } = await upload.json();
	assert.ok(attachment.id);
	const runId = await submitWorkflow(origin, false);
	const table = go ? 'db3_go_flow_runs' : 'db3_flow_graph_runs';
	const receiptQuery = `SELECT status, COALESCE(JSON_UNQUOTE(JSON_EXTRACT(output, '$.saved')), '') FROM ${table} WHERE id='${runId}'`;
	assert.equal(databaseQuery(receiptQuery), 'queued');
	const workflow = watchWorkflow(runId, table, delivery.output);
	const summary = go ? null : observeSummary();
	const summaryDone = summary && bounded(summary.promise, 30_000, 'summary from the separate Rust worker');
	summaryDone?.catch(() => {});
	const workerMount = summary ? ['--mount', `type=bind,source=${workerData},target=/app/var`] : [];
	let stopWorker;
	try {
		if (summary) {
			await request(origin, '/demo/note/summarize', 202, { ...options, cookie: owner.cookie, body: { id: data.note.id } });
			const pending = await request(origin, path, 200, { cookie: owner.cookie });
			assert.equal(pending.data.note.status, 'queued');
		}
		stopWorker = await launch('worker', appCommand(worker, workerMount), readyWorker);
		await workflow.done;
		assert.equal(databaseQuery(receiptQuery), `completed\t${delivery.output}`);
		assert.equal(await submitWorkflow(origin, true), runId);
		if (summaryDone) {
			assert.equal((await summaryDone).text, values.note.title);
			const written = await request(origin, path, 200, { cookie: owner.cookie });
			assert.equal(written.data.note.status, 'ready');
			assert.ok(written.data.note.summary);
		}
	} finally {
		summary?.close();
		await workflow.close();
	}
	await stopFirst();
	const defaultWeb = renderProcesses(defaultRelease).find(item => item.kind === 'Deployment' && item.metadata.name === 'web').spec.template.spec.containers[0];
	const replacementEnv = go ? defaultEnv : runtimeEnv;
	const replacementArgs = appCommand(defaultWeb, ['--publish', `127.0.0.1::${web.ports[0].containerPort}`], replacementEnv);
	const stopReplacement = await launch('replacement', replacementArgs, readyWeb, replacementEnv);
	const replacement = webOrigin('replacement');
	await verifyRetainedNote(replacement, path, attachment, owner.cookie, contents);
	if (go) await verifyPrivateOrigin(defaultRelease, defaultWeb);
	if (earlierRelease) {
		await stopReplacement();
		await stopWorker();
		const priorDeployments = renderProcesses(earlierRelease).filter(item => item.kind === 'Deployment');
		const priorWeb = priorDeployments.find(item => item.metadata.name === 'web').spec.template.spec.containers[0];
		const priorWorker = priorDeployments.find(item => item.metadata.name === 'worker').spec.template.spec.containers[0];
		await launch('rollback', appCommand(priorWeb, ['--publish', `127.0.0.1::${web.ports[0].containerPort}`], earlierEnv), readyWeb, earlierEnv);
		const origin = webOrigin('rollback');
		await verifyRetainedNote(origin, path, attachment, owner.cookie, contents);
		assert.equal(await submitWorkflow(origin, true), runId);
		const next = await submitWorkflow(origin, false, `${delivery.key}-rollback`);
		const commit = watchWorkflow(next, table, delivery.output);
		try {
			await launch('rollback-worker', appCommand(priorWorker, workerMount, earlierEnv), readyWorker, earlierEnv);
			await commit.done;
		} finally {
			await commit.close();
		}
		process.stdout.write(`${edition} Notes ${platform} rolled back to ${previousImage}, retained the note, file and workflow receipt, and completed new work with the earlier worker.\n`);
	}
	process.stdout.write(`${edition} Notes ${platform} image passed offline agent discovery, migration, web, separate worker and persistent file replacement checks.\n`);
} finally {
	try {
		const failures = [];
		for (const [name, stop] of [...containers].reverse()) {
			try {
				if (stop) assert.equal((await stop()).code, 0, `${name} shutdown`);
			} catch (error) {
				failures.push(error);
			}
			try {
				if (docker(['ps', '-aq', '--filter', `name=^/${name}$`])) docker(['rm', '-f', name]);
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length) throw new AggregateError(failures, 'Release test container cleanup failed.');
	} finally {
		try { if (network) docker(['network', 'rm', id]); }
		finally { await rm(root, { recursive: true, force: true }); }
	}
}
