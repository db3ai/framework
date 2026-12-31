import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { availablePort, bounded, request, start } from './notes-process-fixture.mjs';
import { migrationNotesCommand } from './notes-authoring-projects.mjs';

/** Adds the reviewed reversal before the expansion can be recorded by an installed release. */
export async function authorNotesReversal(edition, path, table, column) {
	assert.match(table, /^[a-z_]+$/);
	assert.match(column, /^[a-z_]+$/);
	const sql = 'ALTER TABLE `' + table + '` DROP COLUMN `' + column + '`';
	const original = await readFile(path, 'utf8');
	if (edition.name === 'TypeScript') {
		const generatedDown = /export function down\(_knex\) \{[^}]*\}/;
		assert.match(original, generatedDown);
		await writeFile(path, original.replace(generatedDown,
			`export async function down(knex) {\n\tawait knex.raw(${JSON.stringify(sql)});\n}`));
	} else {
		const artifact = JSON.parse(original);
		assert.equal(artifact.migration.phase, 'expand');
		assert.equal(artifact.migration.down?.length ?? 0, 0);
		artifact.migration.down = [sql];
		await writeFile(path, JSON.stringify(artifact, null, '\t') + '\n');
	}
}

/** Checks runtime admission and durable feature data before, during and after an authored reversal. */
export async function verifyNotesFeatureLifecycle({ edition, fixture, previous, replacement, env, connection }) {
	const native = edition.name !== 'TypeScript';
	const workerSettings = native ? { DB3_NOTES_WORKSPACE_SUMMARY: '1', DB3_NOTES_WORKER_POOLS: 'summaries',
		DB3_NOTES_REALTIME_TOKEN: randomBytes(32).toString('base64url') } : {};
	const [oldPort, newPort] = [await availablePort(), await availablePort()];
	const oldOrigin = 'http://127.0.0.1:' + oldPort;
	const newOrigin = 'http://127.0.0.1:' + newPort;
	const wake = { DB3_NOTES_REALTIME_URL: oldOrigin + '/_internal/realtime/publish', DB3_NOTES_QUEUE_PUSH_ONLY: '1' };
	const admitted = new Set();
	const source = { ...previous, env: { ...env, ...workerSettings, HOST: '127.0.0.1', APP_ORIGIN: oldOrigin,
		PORT: String(oldPort), DB3_DEMO_PORT: String(oldPort) } };
	const target = { ...replacement, env: { ...env, ...workerSettings, HOST: '127.0.0.1', APP_ORIGIN: newOrigin,
		PORT: String(newPort), DB3_DEMO_PORT: String(newPort) } };
	const rollback = ['apps:rollback', fixture.app, ...(native ? ['--allow-contract'] : [])];
	const { table, field, row } = fixture;

	/** Invokes a normal console command under one of the two reviewed releases. */
	const run = (release, args, status = 0) =>
		migrationNotesCommand(edition, release.command, release.cwd, release.env, args, status);

	/** Starts an owned Notes role and makes a successful drain observable. */
	async function launch(release, overrides = {}) {
		const stop = await start({ ...edition, ...release, ...overrides });
		admitted.add(stop);
		return async () => {
			assert.equal((await stop()).code, 0);
			admitted.delete(stop);
		};
	}

	/** Reads the optional column from the isolated schema. */
	async function column() {
		return (await connection.query('SHOW COLUMNS FROM ?? LIKE ?', [table, field.name]))[0];
	}

	/** Verifies the row written through the original feature and its expanded field. */
	async function assertReview(value) {
		const [rows] = await connection.query('SELECT id,label,?? FROM ??', [field.name, table]);
		assert.deepEqual(rows, [{ ...row, [field.name]: value }]);
	}

	try {
		if (edition.name === 'Go') await run(source, ['apps:install', 'workspace-summary']);
		const closeOld = await launch(source);
		const { cookie } = await request(oldOrigin, '/api/register', 201, {
			method: 'POST', body: { email: 'reviewer@example.test', password: 'FixturePasswordOnly-247!', name: 'Reviewer' },
		});
		assert.ok(cookie);
		const body = { title: 'Retain this note through a release', body: 'Review Labels has its own migration history.' };
		const note = (await request(oldOrigin, '/api/notes', 201, { method: 'POST', cookie, body })).data.note;
		let finishSummary;
		let stopWorker;
		if (native) {
			const observed = Promise.withResolvers();
			let output = '';
			stopWorker = await launch(source, {
				env: { ...source.env, ...wake },
				args: edition.name === 'Go' ? ['-role=worker'] : ['--worker'],
				ready: [edition.name === 'Go' ? 'Go Notes worker ready' : 'Rust Notes worker ready', 'Notes MariaDB queue relay ready.'],
				/** Observes the previous release completing work without polling the database. */
				onOutput(chunk) {
					output = (output + chunk).slice(-4000);
					if (output.includes('Notes workspace summary: 1 saved notes')) observed.resolve();
				},
			});
			finishSummary = observed.promise;
		} else {
			await closeOld();
		}

		await run(target, [native ? 'apps:expand' : 'apps:install', fixture.app]);
		assert.equal((await column())[0].Null, 'YES');
		await assertReview(null);
		if (native) {
			assert.equal((await request(oldOrigin, '/api/notes/' + note.id, 200, { cookie })).data.note.title, body.title);
			await run({ ...target, env: { ...target.env, ...wake } }, ['scheduler:run', 'demo.workspace-summary']);
			await bounded(finishSummary, 12_000, edition.name + ' previous worker completes the replacement schedule');
			await stopWorker();
			await closeOld();
		}
		const closeRestarted = await launch(source);
		const later = (await request(oldOrigin, '/api/notes', 201, { method: 'POST', cookie,
			body: { ...body, title: 'Saved by the earlier release after expansion' } })).data.note;
		await closeRestarted();
		const closeNew = await launch(target);
		assert.equal((await request(newOrigin, '/api/notes/' + later.id, 200, { cookie })).data.note.title, later.title);
		await closeNew();

		await connection.query('UPDATE ?? SET ?? = ? WHERE id = ?', [table, field.name, 'blue', row.id]);
		await run(target, rollback, 1);
		await assertReview('blue');
		await run(target, ['apps:disable', fixture.app]);
		await run(target, rollback);
		assert.deepEqual(await column(), []);
		assert.deepEqual((await connection.query('SELECT id,label FROM ??', [table]))[0], [row]);
		await run(target, ['apps:enable', fixture.app], 1);
		await run(target, ['apps:install', fixture.app]);
		await assertReview(null);
		const closeReinstalled = await launch(target);
		assert.equal((await request(newOrigin, '/api/notes/' + note.id, 200, { cookie })).data.note.title, body.title);
		await closeReinstalled();
		console.log(edition.name + ' Notes expanded a feature, read data from the earlier release, reversed reviewed SQL and reinstalled.');
	} finally {
		const drained = await Promise.allSettled([...admitted].map(stop => stop()));
		for (const result of drained) {
			if (result.status === 'rejected') throw result.reason;
			assert.equal(result.value.code, 0);
		}
	}
}
