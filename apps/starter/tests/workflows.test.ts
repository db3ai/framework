import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createGeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { FlowRun } from '@db3.ai/app/flows';
import { ScheduledOccurrence } from '@db3.ai/app/scheduler';
import { createApplication } from '../server/app';
import cli from '../server/cli.config';
import type { StarterConfig } from '../server/config';
import { createServer } from '../server/http/createServer';

const contracts = process.env.DB3_CONTRACTS_DIR;

describe('Notes workflows', () => {
	it.skipIf(!contracts)('runs webhook, form and scheduled starts through the starter and its durable queue', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		const testUrl = databaseUrl && /^\/db3_app_test(?:_[A-Za-z0-9_]+)?$/.test(new URL(databaseUrl).pathname)
			? databaseUrl
			: undefined;
		vi.stubEnv('DATABASE_URL', testUrl);
		vi.stubEnv('DB_CONNECTION', 'mariadb');
		vi.stubEnv('DB_HOST', process.env.TEST_DB_HOST || '127.0.0.1');
		vi.stubEnv('DB_PORT', process.env.TEST_DB_PORT || '3306');
		vi.stubEnv('DB_USER', process.env.TEST_DB_USER || 'root');
		vi.stubEnv('DB_PASSWORD', process.env.TEST_DB_PASSWORD || '');
		vi.stubEnv('DB_DATABASE', 'db3_app_test');
		vi.stubEnv('DB_TEST_DATABASE_PREFIX', 'db3_app_test');
		vi.stubEnv('NOTE_INTAKE_TOKEN', 'notes-test-hook');
		let database: Awaited<ReturnType<typeof createGeneratedTestDatabase>> | undefined;
		let application: ReturnType<typeof createApplication> | undefined;
		let server: Awaited<ReturnType<typeof createServer>> | undefined;
		try {
			database = await createGeneratedTestDatabase('starter_workflows');
			const config: StarterConfig = {
				name: 'Notes workflow test',
				origin: 'http://localhost:5173',
				port: 3001,
				host: '127.0.0.1',
				production: false,
				auth: { googleClientId: '' },
				ai: { apiKey: '', model: 'test-model' },
				notesWorkflowFile: join(contracts!, 'fixtures', 'note-intake.flow.json'),
			};
			application = createApplication(config, { db: database.db });
			await application.db.migrations.migrate();
			await cli.prepareApp(application);
			expect(application.scheduler.definitions()).toContainEqual(
				expect.objectContaining({ name: 'flows.note-intake.daily' }),
			);
			server = await createServer(application, config);
			vi.useFakeTimers({ toFake: ['Date'] });
			try {
				vi.setSystemTime(new Date('2025-01-01T05:00:00Z'));
				await application.scheduler.keep();
			} finally { vi.useRealTimers(); }
			const daily = await ScheduledOccurrence.where({ name: 'flows.note-intake.daily' }).first();
			expect(daily).toMatchObject({ status: 'queued', scheduledFor: new Date('2025-01-01T07:30:00Z') });
			expect(await application.queue.workNextJob('default')).toMatchObject({ status: 'succeeded' });
			const request = { method: 'POST' as const, url: '/_db3/flows/note-intake/web', payload: { body: '  inbound memo  ' } };
			expect((await server.inject(request)).statusCode).toBe(401);
			expect((await server.inject({ method: 'POST', url: '/api/register', payload: {} })).statusCode).toBe(403);
			const accepted = await server.inject({ ...request, headers: { authorization: 'Bearer notes-test-hook', 'idempotency-key': 'test-notes-delivery' } });
			expect(accepted.statusCode).toBe(202);
			const id: string = accepted.json().runId;
			const form = '/_db3/flows/note-intake/intake/form';
			const page = await server.inject(form);
			expect(page.statusCode).toBe(200);
			expect(page.headers['x-frame-options']).toBeUndefined();
			expect(page.headers['content-security-policy']).toContain('frame-ancestors *');
			expect(page.body).toContain('<h1>Add note</h1>');
			const submitted = await server.inject({
				method: 'POST', url: form,
				headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://notes-embed.example.test' },
				payload: 'body=Form+note',
			});
			expect(submitted.statusCode).toBe(200);
			expect(submitted.body).toContain('Thank you. We have your message.');
			for (let step = 0; step < 16 && await application.queue.processNextJob('flows'); step++) {
				// Process the finite test run with the starter's installed handlers.
			}
			expect(await FlowRun.findOrFail(id)).toMatchObject({ status: 'completed', output: { saved: 'stored inbound memo' } });
			const runs = await FlowRun.query().all();
			expect(runs.find(run => run.input?.body === 'Form note')).toMatchObject({ status: 'completed', output: { saved: 'stored Form note' } });
			expect(runs.find(run => run.input?.body === 'Scheduled Notes check-in')).toMatchObject({ status: 'completed', output: { saved: 'stored Scheduled Notes check-in' } });
		} finally {
			try { await server?.close(); }
			finally {
				try { await application?.close(); }
				finally {
					try { await database?.destroy(); }
					finally { vi.unstubAllEnvs(); }
				}
			}
		}
	});
});
