import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { App } from '@db3.ai/app';
import { UrlGenerator, type UrlGeneratorOptions } from '@db3.ai/app/url';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/application-url-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	cases: Array<{
		name: string;
		options: UrlGeneratorOptions;
		environment?: Record<string, string>;
		base?: string;
		error?: keyof typeof errors;
		links?: Array<{ reference: string; value?: string; invalid?: boolean }>;
	}>;
};
const errors = {
	missing: /base URL is not configured/,
	base: /Invalid URL/,
	scheme: /must use http or https/,
	port: /local port must be an integer/,
};
assert.equal(fixture.version, 1);

test('application links preserve the shared canonical URL and reference outcomes', () => {
	const names = ['APP_URL', 'PUBLIC_APP_URL'] as const;
	const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
	try {
		for (const entry of fixture.cases) {
			for (const name of names) {
				const value = entry.environment?.[name];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			if (entry.error) {
				assert.throws(() => new UrlGenerator(entry.options), errors[entry.error], entry.name);
				continue;
			}
			const links = new UrlGenerator(entry.options);
			assert.equal(links.baseUrl, entry.base, entry.name);
			for (const link of entry.links ?? []) {
				if (link.invalid) assert.throws(() => links.to(link.reference), /Invalid URL/, entry.name);
				else assert.equal(links.to(link.reference), link.value, entry.name);
			}
		}
	} finally {
		for (const name of names) {
			const value = original[name];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test('application links share one service across foreground and background use', async () => {
	const application = new App({ url: { baseUrl: 'https://notes.example.test/app/' } });
	try {
		assert.equal(application.url, application.url);
		assert.equal(application.url.to('queue'), 'https://notes.example.test/app/queue');
	} finally {
		await application.close();
	}
});
