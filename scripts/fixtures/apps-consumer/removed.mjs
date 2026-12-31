import assert from 'node:assert/strict';
import { App } from '@db3.ai/app';

await assert.rejects(import('@db3.ai/social'), { code: 'ERR_MODULE_NOT_FOUND' });
const host = new App();
try {
	await host.apps.boot();
	const [retained] = await host.apps.describe();
	assert.equal(retained.registered, false);
	assert.equal(retained.state, 'uninstalled');
	assert.equal(retained.ready, false);
	assert.equal(retained.installedVersion, retained.manifest.version);
	assert.ok(retained.models.some(model => model.table === 'social_opportunities'));
	assert.ok(retained.routes.some(route => route.path.startsWith('/api/apps/social')));
	assert.ok(retained.jobs.includes('social.review-saved-opportunities'));
	assert.ok(retained.schedules.some(schedule => schedule.owner === 'social'
		&& schedule.name === 'social.review-saved-opportunities' && schedule.frequency.type === 'hourly'));
	assert.equal((await host.db.knex('social_opportunities')).length, 1);
} finally { await host.close(); }
