import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { open, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { queueFailureSummaries } from './verify-queue-failures.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && rest.length === 0, 'Use test-notes-database-backup.mjs GO_CHECKOUT RUST_CHECKOUT');

const exec = promisify(execFile);
const kind = 'demo.database-backup';
const lane = 'notes-backups';
const webRoles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', table: 'notes' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at', table: 'db3_go_notes' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at', table: 'demo_notes' },
};
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-database-backup-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const { request: first, original, changedTitle } = fixture;
const second = { ...first, backupId: fixture.nextBackupId, trigger: 'schedule' };
const integrityFailure = /completed Notes backup failed verification/i;

/** Uses a private options file for the disposable MariaDB account. */
async function backupClient(path) {
	const db = new URL(process.env.DB3_TEST_DATABASE_URL);
	await writeFile(path, [
		'[client]', 'protocol=tcp', 'host=' + db.hostname, 'port=' + (db.port || '3306'),
		'user=' + JSON.stringify(decodeURIComponent(db.username)),
		'password=' + JSON.stringify(decodeURIComponent(db.password)), '',
	].join('\n'), { flag: 'wx', mode: 0o600 });
}

/** Feeds the real archive to the MariaDB client and verifies a row in a fresh database. */
async function restore({ admin, target, source, client, table, noteId, expected }) {
	await admin.query('CREATE DATABASE ??', [target]);
	try {
		const input = await open(source, 'r');
		try {
			const result = spawnSync('mariadb', ['--defaults-file=' + client, target], {
				stdio: [input.fd, 'pipe', 'pipe'], encoding: 'utf8', timeout: 30_000,
			});
			assert.equal(result.status, 0, result.error?.message ?? result.stderr);
		} finally {
			await input.close();
		}
		const [rows] = await admin.query('SELECT title, body FROM ??.?? WHERE id=?', [target, table, noteId]);
		assert.deepEqual(rows, [expected]);
	} finally {
		await admin.query('DROP DATABASE ??', [target]);
	}
}

/** Verifies the private archive's identity, bytes and integrity manifest before restore. */
async function inspectArchive(directory, schema, request) {
	const archive = resolve(directory, request.backupId);
	const manifestFile = resolve(archive, 'manifest.json');
	const dumpFile = resolve(archive, 'database.sql');
	const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
	const bytes = await readFile(dumpFile);
	const dumpStat = await stat(dumpFile);
	assert.deepEqual(manifest, {
		version: 1, id: request.backupId, createdAt: request.createdAt, trigger: request.trigger,
		database: schema, path: request.backupId + '/database.sql', size: bytes.length,
		sha256: createHash('sha256').update(bytes).digest('hex'),
	});
	assert.ok(bytes.length > 0);
	if (process.platform !== 'win32') {
		assert.equal((await stat(archive)).mode & 0o077, 0);
		assert.equal((await stat(manifestFile)).mode & 0o077, 0);
		assert.equal(dumpStat.mode & 0o077, 0);
	}
	return { manifestFile, dumpFile, manifest, bytes, inode: dumpStat.ino };
}

/** Exercises the actual producer, worker, backup client and restore in one edition. */
async function verify({ admin, edition, env, root, schema }) {
	const profile = webRoles[edition.name];
	const client = resolve(root, schema + '.cnf');
	const backups = resolve(root, schema + '-backups');
	await backupClient(client);
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const role = {
		...env, APP_ORIGIN: origin, PORT: String(port), HOST: '127.0.0.1', DB3_DEMO_PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		DB3_DEMO_AI_MODE: 'simulated', DB3_DEMO_DATA_ROOT: resolve(root, schema),
		DB3_NOTES_BACKUP_DIR: backups, DB3_NOTES_BACKUP_CLIENT_FILE: client,
	};
	const stop = await start({ ...edition, ...profile, env: { ...role, QUEUE_WORKER: 'false' } });
	try {
		const { cookie } = await request(origin, '/api/register', 201, {
			method: 'POST', body: { name: 'Backup fixture', email: 'backup@example.test', password: 'Backup fixture password 1!' },
		});
		const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: original });
		const seenFailures = new Set();
		/** Invokes an ordinary Notes command using the fixture's isolated connection. */
		const run = async (args, settings = {}) => {
			const { stdout } = await exec(edition.command, [...edition.prefix, ...args], {
				cwd: edition.cwd, env: { ...role, ...settings }, timeout: 45_000,
			});
			return stdout;
		};
		/** Queues a stable backup request and claims it with a finite SQL worker. */
		async function deliver(metadata, settings, tries = 1) {
			const receipt = await run(['queue:dispatch', kind, JSON.stringify(metadata), '--queue=' + lane, '--tries=' + tries]);
			const id = / as job ([A-Z0-9]+)\./.exec(receipt)?.[1];
			assert.ok(id, receipt);
			return { id, output: await run(['queue:work', '--once', '--queue=' + lane], settings) };
		}
		/** Checks the durable failed job list for an expected sanitized exception. */
		async function failed(reason, tries) {
			const output = await run(['queue:failed', '--limit=10']);
			const matches = queueFailureSummaries(output).filter(failure => failure.job === kind && failure.queue === lane);
			assert.equal(matches.length, seenFailures.size + 1, output);
			const next = matches.filter(failure => !seenFailures.has(failure.id));
			assert.equal(next.length, 1, output);
			assert.equal(next[0].maxTries, tries);
			assert.match(next[0].exception, reason);
			assert.ok(!next[0].exception.includes(root), 'A backup failure must not expose its local options or archive path.');
			seenFailures.add(next[0].id);
		}

		await deliver(first, { DB3_NOTES_BACKUP_CLIENT_FILE: '', DB3_NOTES_BACKUP_DIR: '' }, 3);
		await failed(/database backup has not been configured/i, 3);
		await assert.rejects(stat(backups), { code: 'ENOENT' });
		const published = await deliver(first);
		assert.ok(published.output.includes('Processed ' + kind + '#' + published.id), published.output);
		const { manifestFile, dumpFile, manifest, bytes, inode } = await inspectArchive(backups, schema, first);

		await request(origin, '/api/notes/' + note.id, 200, { method: 'PATCH', cookie, body: { title: changedTitle } });
		const replay = await deliver(first);
		assert.ok(replay.output.includes('Processed ' + kind + '#' + replay.id), replay.output);
		assert.equal((await stat(dumpFile)).ino, inode);
		assert.deepEqual(await readFile(dumpFile), bytes);
		assert.deepEqual(JSON.parse(await readFile(manifestFile, 'utf8')), manifest);

		await deliver({ ...first, trigger: 'schedule' }, {}, 3);
		await failed(/already bound to a different request/i, 3);
		await deliver(second, { DB3_NOTES_BACKUP_CLIENT_FILE: resolve(root, 'missing-client.cnf') });
		await failed(/could not create the Notes database dump/i, 1);
		assert.deepEqual(await readdir(backups), [first.backupId]);
		assert.deepEqual(await readFile(dumpFile), bytes);

		const scheduled = await deliver(second);
		assert.ok(scheduled.output.includes('Processed ' + kind + '#' + scheduled.id), scheduled.output);
		const scheduledArchive = await inspectArchive(backups, schema, second);
		const restoreOptions = { admin, target: schema + '_restored', client, table: profile.table, noteId: note.id };
		await restore({ ...restoreOptions, source: dumpFile, expected: original });
		await restore({ ...restoreOptions, source: scheduledArchive.dumpFile, expected: { ...original, title: changedTitle } });

		const savedDump = resolve(root, schema + '-verified.sql');
		await rename(dumpFile, savedDump);
		try {
			await deliver(first, {}, 3);
			await failed(integrityFailure, 3);
			await assert.rejects(stat(dumpFile), { code: 'ENOENT' });
		} finally {
			await rename(savedDump, dumpFile);
		}
		const damaged = Buffer.from(bytes);
		damaged[0] ^= 1;
		await writeFile(dumpFile, damaged);
		try {
			await deliver(first, {}, 3);
			await failed(integrityFailure, 3);
			assert.deepEqual(await readFile(dumpFile), damaged);
		} finally {
			await writeFile(dumpFile, bytes);
		}
		assert.deepEqual(JSON.parse(await readFile(manifestFile, 'utf8')), manifest);
		assert.deepEqual((await readdir(backups)).sort(), [first.backupId, second.backupId]);
		const recovered = await deliver(first);
		assert.ok(recovered.output.includes('Processed ' + kind + '#' + recovered.id), recovered.output);
		assert.equal((await stat(dumpFile)).ino, inode);
		assert.deepEqual(await readFile(dumpFile), bytes);
		const { data } = await request(origin, '/api/notes/' + note.id, 200, { cookie });
		assert.equal(data.note.title, changedTitle);
		console.log(edition.name + ' Notes verified private MariaDB dumps, replay, failed-dump cleanup, integrity checks and restoration.');
	} finally {
		await stop();
	}
}

await withNotesDatabase(go, rust, context => verifyCompatibilityCase('data.notes-database-backup.v1', context.edition.name,
	() => verify(context)));
