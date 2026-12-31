import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { App } from '@db3.ai/app';
import { createEnv, defineConfig } from '@db3.ai/app/config';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/config-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	settings: Record<string, unknown>;
	lookup: Array<{ path: string; value?: unknown; error?: true }>;
	environment: Array<{ reader: keyof ReturnType<typeof createEnv>; raw?: string; value?: unknown; error?: true }>;
};
assert.equal(fixture.version, 1);

test('application configuration resolves the shared dot paths and fallback rules', async () => {
	const settings = defineConfig(fixture.settings);
	const application = new App({ config: settings });
	try {
		assert.equal(application.config.all(), settings);
		for (const entry of fixture.lookup) {
			const { path, value } = entry;
			if (entry.error) {
				assert.throws(() => application.config.get(path));
				assert.throws(() => application.config.has(path));
				continue;
			}
			assert.deepEqual(application.config.get(path), value, path);
			assert.equal(application.config.has(path), Object.hasOwn(entry, 'value'), path);
			assert.deepEqual(application.config.get(path, 'fallback'), Object.hasOwn(entry, 'value') ? value : 'fallback', path);
		}
	} finally {
		await application.close();
	}
});

test('environment readers implement the shared raw and typed setting contract', () => {
	for (const entry of fixture.environment) {
		const env = createEnv({ SETTING: entry.raw });
		const read = () => env[entry.reader]('SETTING');
		if (entry.error) {
			assert.throws(read, error => error instanceof Error && /SETTING/.test(error.message) && !/secret-config/.test(error.message));
		} else {
			assert.deepEqual(read(), entry.value, entry.reader);
		}
	}
});

test('application configuration retains settings already read from a live environment source', async () => {
	const source = { LIMIT: '43' };
	const env = createEnv(source);
	const application = new App({ config: { limit: env.integer('LIMIT') } });
	try {
		source.LIMIT = '80';
		assert.equal(env.integer('LIMIT'), 80);
		assert.equal(application.config.get('limit'), 43);
	} finally {
		await application.close();
	}
});
