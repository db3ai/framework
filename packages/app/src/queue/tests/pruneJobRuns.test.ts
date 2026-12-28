import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { ulid } from '@db3.ai/pure';
import { App } from '../../server/App';
import { createGeneratedTestDatabase } from '../../db/test/db';
import { JobRunAttempt, JobRunEvent, RunnableJob, pruneJobRuns } from '../index';

const DAY = 86_400_000;
const fixture = JSON.parse(await readFile(new URL('../../../../../contracts/fixtures/job-run-retention-v1.json', import.meta.url), 'utf8')) as {
	now: string;
	retention: NonNullable<Parameters<typeof pruneJobRuns>[0]>;
	cases: Array<{ name: string; jobType: string; status: string; ageDays: number; extraMillis?: number; parent?: string; pruned: boolean }>;
	bulkCount: number;
};
const now = new Date(fixture.now);

describe('pruneJobRuns', () => {
	let database: Awaited<ReturnType<typeof createGeneratedTestDatabase>>;
	let application: App;
	beforeAll(async () => {
		database = await createGeneratedTestDatabase('prune_job_runs');
		application = new App({ db: database.db, dbOptions: { reportSchemaDiff: false } });
		await application.db.install(RunnableJob, JobRunAttempt, JobRunEvent);
	});
	afterAll(async () => { try { await application?.close(); } finally { await database?.destroy(); } });

	/** Inserts one run with evidence, optionally correlated to a retained parent. */
	async function run(jobType: string, status: string, ageDays: number, extraMillis = 0, parentRunId?: string): Promise<string> {
		const created = new Date(now.getTime() - ageDays * DAY - extraMillis);
		const id = ulid(created);
		await database.db(RunnableJob.table).insert({ id, job_type: jobType, tenant_id: 't', parent_run_id: parentRunId ?? null, trigger: 'schedule', status, input: '{}', state: '{}', completed: 0, failures: 0, attempt_count: 1, created_at: now, updated_at: now });
		await database.db(JobRunAttempt.table).insert({ id: ulid(created), run_id: id, tenant_id: 't', attempt: 1, delivery_id: 'd', status, started_at: created });
		await database.db(JobRunEvent.table).insert({ id: ulid(created), run_id: id, tenant_id: 't', attempt: 1, level: 'info', message: 'done', created_at: created });
		return id;
	}

	it('applies the shared retention windows and preserves each active run with its evidence', async () => {
		const ids = new Map<string, string>();
		for (const example of fixture.cases) {
			const parent = example.parent ? ids.get(example.parent) : undefined;
			ids.set(example.name, await run(example.jobType, example.status, example.ageDays, example.extraMillis, parent));
		}
		expect(await pruneJobRuns(fixture.retention, now)).toBe(fixture.cases.filter(example => example.pruned).length);
		for (const example of fixture.cases) {
			const id = ids.get(example.name);
			const count = example.pruned ? 0 : 1;
			expect(await database.db(RunnableJob.table).where('id', id).count({ n: '*' }), example.name).toEqual([{ n: count }]);
			expect(await database.db(JobRunAttempt.table).where('run_id', id).count({ n: '*' }), example.name).toEqual([{ n: count }]);
			expect(await database.db(JobRunEvent.table).where('run_id', id).count({ n: '*' }), example.name).toEqual([{ n: count }]);
		}
		expect(await pruneJobRuns(fixture.retention, now)).toBe(0);
	}, 30_000);

	it('works through more rows than one batch', async () => {
		await database.db(JobRunEvent.table).delete();
		await database.db(JobRunAttempt.table).delete();
		await database.db(RunnableJob.table).delete();
		const created = new Date(now.getTime() - 40 * DAY);
		await database.db(RunnableJob.table).insert(Array.from({ length: fixture.bulkCount }, (_, index) => ({
			id: ulid(created.getTime() + index), job_type: 'Bulk', tenant_id: 't', trigger: 'schedule', status: 'completed',
			input: '{}', state: '{}', completed: 0, failures: 0, attempt_count: 1, created_at: created, updated_at: created,
		})));
		const counts = await Promise.all([pruneJobRuns(undefined, now), pruneJobRuns(undefined, now)]);
		expect(counts[0] + counts[1]).toBe(fixture.bulkCount);
		expect(await database.db(RunnableJob.table).count({ n: '*' })).toEqual([{ n: 0 }]);
	}, 30_000);

	it('validates the full policy before deleting and rolls back failed batches', async () => {
		const id = await run('Report', 'completed', 31);
		await expect(pruneJobRuns({ ...fixture.retention, failedDays: 0 }, now)).rejects.toThrow('at least one day');
		await database.db.raw("CREATE TRIGGER deny_run_delete BEFORE DELETE ON job_runs FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'test retention rollback'");
		try {
			await expect(pruneJobRuns(fixture.retention, now)).rejects.toThrow('test retention rollback');
			expect(await database.db(RunnableJob.table).where('id', id).count({ n: '*' })).toEqual([{ n: 1 }]);
			expect(await database.db(JobRunAttempt.table).where('run_id', id).count({ n: '*' })).toEqual([{ n: 1 }]);
			expect(await database.db(JobRunEvent.table).where('run_id', id).count({ n: '*' })).toEqual([{ n: 1 }]);
		} finally {
			await database.db.raw('DROP TRIGGER deny_run_delete');
		}
		expect(await pruneJobRuns(fixture.retention, now)).toBe(1);
	});
});
