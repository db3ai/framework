import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tsImport } from 'tsx/esm/api';

/** Loads the Cloud readers used by the agent snapshot and the authorized detail route. */
export async function cloudQueueReaders(checkout) {
	const deployments = resolve(checkout, 'apps/deployments');
	const module = name => pathToFileURL(resolve(deployments, name)).href;
	const [{ query }, { readQueueStats }, { createFailedJobs, failedJobsQuery }, { environmentReport }] = await Promise.all([
		import(module('agent/mysql.mjs')),
		import(module('agent/runtime.mjs')),
		tsImport(module('server/failedJobs.ts'), import.meta.url),
		tsImport(module('protocol/runtime.ts'), import.meta.url),
	]);
	return { query, readQueueStats, createFailedJobs, failedJobsQuery, environmentReport };
}

/** Verifies that the agent's observations survive Cloud's receiving schema. */
async function observedQueue(readers, connection) {
	const queues = await readers.readQueueStats(connection);
	assert.ok(queues, 'The Cloud agent must recognize the installed database queue.');
	const observedAt = new Date().toISOString();
	const report = readers.environmentReport.parse({
		namespace: 'db3-notes-queue-fixture', observedAt, pods: [], workloads: [], events: [], logs: [], error: null,
		services: { observedAt, database: null, tunnel: null, queues },
	});
	assert.deepEqual(report.services?.queues, queues);
	return queues;
}

/** Opens Cloud's normal database reader with access limited to one Notes fixture schema. */
export async function openCloudQueue(readers, admin, target) {
	const user = 'db3_queue_audit_' + randomBytes(6).toString('hex');
	const password = randomBytes(16).toString('hex');
	/** Removes only the synthetic credentials for this verification. */
	async function close() {
		await admin.query("DROP USER IF EXISTS ?@'%', ?@'localhost'", [user, user]);
	}
	try {
		await admin.query("CREATE USER ?@'%' IDENTIFIED BY ?, ?@'localhost' IDENTIFIED BY ?", [user, password, user, password]);
		await admin.query("GRANT SELECT ON ??.* TO ?@'%', ?@'localhost'", [target.database, user, user]);
	} catch (error) {
		await close();
		throw error;
	}
	const connection = { ...target, user, password };
	const failures = readers.createFailedJobs(statements => readers.query(connection, statements));
	return {
		close,
		/** Checks the active attempt through the agent while the worker waits on the simulated provider. */
		async running(delivery, lane) {
			const stats = await observedQueue(readers, connection);
			const running = stats.running.find(job => job.id === delivery);
			assert.equal(running?.attempts, 1);
			assert.equal(running.queue, lane);
			assert.notEqual(running.startedAt, null);
			assert.ok(running.seconds >= 0 && running.seconds < 30);
			assert.equal(stats.queues.find(queue => queue.name === lane)?.running, 1);
		},
		/** Verifies the operator path can find the same receipt, then inspect its original payload. */
		async retained(summary, edition, attempts, diagnostic, payload) {
			const { id, queue, job, maxTries, failedAt } = summary;
			const cloudId = edition === 'TypeScript' ? id : edition.toLowerCase() + '.' + id;
			const stats = await observedQueue(readers, connection);
			const lane = stats.queues.find(item => item.name === queue);
			assert.ok(lane.failed >= 1 && lane.failedToday >= 1);
			assert.equal(lane.lastFailedAt, failedAt);
			const listed = await failures.list(readers.failedJobsQuery({ queue, job }));
			assert.equal(listed.jobs[0].id, cloudId);
			assert.equal(listed.jobs[0].job, job);
			assert.equal(listed.jobs[0].maxTries, maxTries);
			assert.equal(listed.jobs[0].failedAt, failedAt);
			assert.ok(!('data' in listed.jobs[0]) && !('exception' in listed.jobs[0]));
			const detail = await failures.detail(cloudId);
			assert.equal(detail.attempts, edition === 'TypeScript' ? null : attempts);
			assert.equal(detail.exception, diagnostic);
			assert.deepEqual(JSON.parse(detail.data), payload);
			if (edition !== 'TypeScript') assert.equal(detail.uuid, id);
		},
	};
}
