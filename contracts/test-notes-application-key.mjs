import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'dotenv';
import { notesFixtureBinaries, reportCompatibilityCase, typescriptNotesProject } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...extra] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && extra.length === 0,
	'Usage: node contracts/test-notes-application-key.mjs GO_CHECKOUT RUST_CHECKOUT');
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const starter = typescriptNotesProject();
const fixture = JSON.parse(await readFile(new URL('./fixtures/application-key-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);

const root = await mkdtemp(join(tmpdir(), 'db3-notes-application-key-'));
const caseId = 'auth.application-key.v1';
const exec = promisify(execFile);

/** Runs the ordinary Notes command with disposable settings and captures its public receipt. */
async function provision(edition, cwd, inherited) {
	const env = { ...process.env, NODE_ENV: 'development', OPENAI_API_KEY: '', DB3_AI_API_KEY: '', DOTENV_CONFIG_PATH: join(cwd, '.env') };
	delete env.APP_KEY;
	if (inherited !== undefined) env.APP_KEY = inherited;
	return exec(edition.command, edition.args, { cwd, env, timeout: 30_000, killSignal: 'SIGKILL' });
}

/** Materializes only fixture-owned settings in the directory used by the Notes command. */
async function configure(directory, entry, edition) {
	await mkdir(directory, { recursive: true });
	if (edition.name === 'TypeScript') await symlink(join(starter.cwd, 'server'), join(directory, 'server'), 'dir');
	const settings = join(directory, '.env');
	if (entry.directory) await mkdir(settings);
	if (entry.dotenv !== undefined) await writeFile(settings, entry.dotenv, { mode: entry.readOnly ? 0o400 : 0o600 });
	if (entry.pending) await writeFile(settings + '.db3-app-key.pending', entry.pending, { mode: 0o600 });
	return settings;
}

/** Checks the stored bytes and repeat behavior without printing generated key material. */
async function exercise(edition, entry, index) {
	if (entry.readOnly && (process.platform === 'win32' || process.getuid?.() === 0)) return;
	const label = edition.name + ' ' + entry.name;
	const directory = join(root, edition.name, String(index));
	const settings = await configure(directory, entry, edition);
	if (entry.invalid) {
		await assert.rejects(provision(edition, directory, entry.environment), error => {
			assert.equal(error.code, 1, label);
			assert.ok(!/invalid-(file|injected)-fixture/.test(error.stdout + error.stderr), label + ' leaked a configured value');
			return true;
		});
	} else {
		const reply = await provision(edition, directory, entry.environment);
		assert.match(reply.stdout, /Application key is configured\./, label);
		assert.doesNotMatch(reply.stdout + reply.stderr, /base64:[A-Za-z0-9+/]{43}=/, label);
	}
	if (entry.directory) {
		assert.deepEqual(await readdir(settings), [], label);
		return;
	}
	const content = await readFile(settings, 'utf8');
	const key = parse(content).APP_KEY?.trim();
	if (entry.key !== undefined) assert.ok(key === entry.key, label + ' selected a different key');
	if (entry.generated) {
		assert.ok(/^base64:[A-Za-z0-9+/]{43}=$/.test(key ?? ''), label + ' did not persist the portable format');
		if (process.platform !== 'win32') assert.equal((await stat(settings)).mode & 0o777, 0o600, label);
	}
	assert.ok(content === (entry.saved?.replace('{key}', key) ?? entry.dotenv), label + ' changed unrelated settings');
	assert.equal((await readdir(directory)).filter(name => name.startsWith('.env.')).length, 0, label + ' left staging files');
	if (entry.saved) {
		await provision(edition, directory);
		assert.ok(await readFile(settings, 'utf8') === content, label + ' changed the key on retry');
	}
}

try {
	const { go: goBinary, rust: rustBinary } = notesFixtureBinaries(go, rust, root, { rustDefaults: true });
	const editions = [
		{ name: 'TypeScript', command: starter.command, args: [resolve(starter.cwd, starter.prefix[0]), 'security:ensure-key'] },
		{ name: 'Go', command: goBinary, args: ['security:ensure-key'] },
		{ name: 'Rust', command: rustBinary, args: ['security:ensure-key'] },
	];
	for (const edition of editions) {
		reportCompatibilityCase(caseId, edition.name, 'started');
		for (const [index, entry] of fixture.cases.entries()) await exercise(edition, entry, index);
		console.log(edition.name + ' passed the shared local application key cases');
	}
	const shared = join(root, 'mixed-runtimes');
	const path = await configure(shared, { dotenv: 'APP_KEY=\nLOCAL_SETTING=kept\n' }, editions[0]);
	await Promise.all(editions.map(edition => provision(edition, shared)));
	const saved = await readFile(path, 'utf8');
	assert.ok(/^APP_KEY=base64:[A-Za-z0-9+/]{43}=\nLOCAL_SETTING=kept\n$/.test(saved));
	await Promise.all(editions.map(edition => provision(edition, shared)));
	assert.ok(await readFile(path, 'utf8') === saved, 'A replacement command changed the shared key.');
	assert.equal((await readdir(shared)).filter(name => name.startsWith('.env.')).length, 0);
	console.log('Concurrent Notes commands from the three editions committed one stable key.');
	for (const edition of editions) reportCompatibilityCase(caseId, edition.name, 'passed');
} finally {
	await rm(root, { recursive: true, force: true });
}
