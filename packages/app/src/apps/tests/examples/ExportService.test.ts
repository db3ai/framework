import { expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { checkAppBoundaries } from '@db3.ai/app/apps';
import { App } from '@db3.ai/app/server';
import Reports from '../../examples/reporting/apps/reports/App';

it('checks the service boundary and exercises the contract through Reports', async () => {
	const root = fileURLToPath(new URL('../../examples/reporting/', import.meta.url));
	const report = checkAppBoundaries(root);
	expect(report.problems).toEqual([]);
	expect(report.apps[0]?.services).toEqual(['exports']);
	const host = new App({ directory: root });
	try {
		const reports = new Reports(host);
		expect(reports.exports.plan(500)).toBe('download');
		expect(reports.exports.plan(501)).toBe('queue');
		expect(() => reports.exports.plan(0.5)).toThrow('Expected a non-negative row count.');
		expect(() => reports.exports.plan(-1)).toThrow('Expected a non-negative row count.');
	} finally {
		await host.close();
	}
});
