import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readConfig } from '../server/config';

beforeEach(() => {
	for (const name of ['APP_ADMIN_EMAIL', 'APP_ADMIN_USER_ID', 'APPS_MANAGE_ONLINE', 'TRUSTED_PROXIES', 'NODE_ENV', 'APP_ORIGIN', 'APP_NAME', 'PORT', 'HOST', 'GOOGLE_AUTH_CLIENT_ID', 'GOOGLE_AUTH_CLIENT_IDS', 'GOOGLE_AUTH_HOSTED_DOMAIN', 'DB3_NOTES_GOOGLE_JWKS_URL', 'OPENAI_API_KEY', 'OPENAI_MODEL']) vi.stubEnv(name, undefined);
	for (const name of ['DB3_NOTES_CACHE_STORE', 'DB3_NOTES_CACHE_URL', 'DB3_NOTES_CACHE_NAMESPACE', 'DB3_NOTES_CACHE_CLONE']) vi.stubEnv(name, undefined);
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('Starter server configuration', () => {
	it('uses deterministic local defaults without provider credentials', () => {
		expect(readConfig()).toEqual({ name: 'My DB3 app', origin: 'http://localhost:5173', production: false, appsAdminEmail: undefined, appsAdminUserId: undefined, appsManageOnline: false, trustedProxies: [], port: 3001, host: '127.0.0.1', auth: { googleClientId: '' }, ai: { apiKey: '', model: 'gpt-4.1-mini' } });
	});

	it('reads explicitly configured server settings and trims the provider key', () => {
		for (const [name, value] of Object.entries({ NODE_ENV: 'production', APP_ORIGIN: 'https://example.com', APP_NAME: 'Example', PORT: '4000', HOST: '0.0.0.0', GOOGLE_AUTH_CLIENT_ID: 'test-client', OPENAI_API_KEY: ' test-key ', OPENAI_MODEL: 'test-model' })) vi.stubEnv(name, value);
		expect(readConfig()).toEqual({ name: 'Example', origin: 'https://example.com', production: true, appsAdminEmail: undefined, appsAdminUserId: undefined, appsManageOnline: false, trustedProxies: [], port: 4000, host: '0.0.0.0', auth: { googleClientId: 'test-client' }, ai: { apiKey: 'test-key', model: 'test-model' } });
	});

	it('configures trusted Google clients and confines fixture keys to local development', () => {
		vi.stubEnv('GOOGLE_AUTH_CLIENT_ID', ' test-client ');
		vi.stubEnv('GOOGLE_AUTH_CLIENT_IDS', 'test-client,mobile-client');
		vi.stubEnv('GOOGLE_AUTH_HOSTED_DOMAIN', ' workspace.example.test ');
		vi.stubEnv('DB3_NOTES_GOOGLE_JWKS_URL', 'http://127.0.0.1:9840/keys');
		expect(readConfig().auth).toEqual({
			googleClientId: 'test-client', googleClientIds: ['test-client', 'mobile-client'],
			googleHostedDomain: 'workspace.example.test', googleJwksUrl: 'http://127.0.0.1:9840/keys',
		});
		vi.stubEnv('HOST', '0.0.0.0');
		expect(() => readConfig()).toThrow('loopback app and provider addresses');
		vi.stubEnv('HOST', '127.0.0.1');
		vi.stubEnv('NODE_ENV', 'production');
		vi.stubEnv('APP_ORIGIN', 'https://localhost:5173');
		expect(() => readConfig()).toThrow('loopback app and provider addresses');
	});

	it('rejects insecure production origins while allowing local HTTP development', () => {
		vi.stubEnv('APP_ORIGIN', 'http://localhost:5173');
		expect(readConfig().production).toBe(false);
		vi.stubEnv('NODE_ENV', 'production');
		const cloudHost = 'web.db3-01jd7v0q8m4v7k9r2s6t3w5x26.svc.cluster.local';
		for (const origin of ['http://localhost:5173', 'http://example.test:3001', 'http://' + cloudHost, 'http://' + cloudHost + '.example.test:3001']) {
			vi.stubEnv('APP_ORIGIN', origin);
			expect(() => readConfig()).toThrow('production requires HTTPS or a private db3 Cloud service origin');
		}
	});

	it('accepts the exact service origin assigned to private Cloud releases', () => {
		vi.stubEnv('NODE_ENV', 'production');
		const origin = 'http://web.db3-01jd7v0q8m4v7k9r2s6t3w5x26.svc.cluster.local:3001';
		vi.stubEnv('APP_ORIGIN', origin);
		expect(readConfig()).toMatchObject({ origin, production: true });
	});

	it('rejects URLs that are not exact origins', () => {
		const credentialUrl = new URL('https://example.com');
		credentialUrl.username = 'test-user';
		credentialUrl.password = 'test-password';
		for (const origin of ['not a URL', 'https://example.com/', 'https://example.com/path', 'https://example.com?query=1', 'https://example.com#fragment', credentialUrl.href]) {
			vi.stubEnv('APP_ORIGIN', origin);
			expect(() => readConfig()).toThrow();
		}
	});

	it('falls back from empty environment settings and whitespace-only keys', () => {
		for (const name of ['APP_ORIGIN', 'APP_NAME', 'PORT', 'HOST', 'GOOGLE_AUTH_CLIENT_ID', 'OPENAI_MODEL']) vi.stubEnv(name, '');
		vi.stubEnv('OPENAI_API_KEY', '  ');
		expect(readConfig()).toMatchObject({ name: 'My DB3 app', origin: 'http://localhost:5173', port: 3001, host: '127.0.0.1', auth: { googleClientId: '' }, ai: { apiKey: '', model: 'gpt-4.1-mini' } });
	});

	it('honours the named memory store with inactive Redis settings', () => {
		vi.stubEnv('DB3_NOTES_CACHE_STORE', ' memory ');
		vi.stubEnv('DB3_NOTES_CACHE_URL', 'unused-cache-setting');
		expect(readConfig().notesCache).toEqual({
			default: 'memory', stores: { memory: { driver: 'memory', ttl: 30_000 } },
		});
	});

	it('opts into shared memory values and rejects invalid ownership settings', () => {
		vi.stubEnv('DB3_NOTES_CACHE_CLONE', ' false ');
		expect(readConfig().notesCache).toEqual({
			default: 'memory', stores: { memory: { driver: 'memory', ttl: 30_000, clone: false } },
		});
		vi.stubEnv('DB3_NOTES_CACHE_CLONE', 'unknown');
		expect(() => readConfig()).toThrow('DB3_NOTES_CACHE_CLONE must be true or false');
	});

	it('preserves selection from legacy Redis settings and rejects unknown stores', () => {
		vi.stubEnv('DB3_NOTES_CACHE_URL', 'redis://127.0.0.1:6379/2');
		vi.stubEnv('DB3_NOTES_CACHE_NAMESPACE', 'notes-test');
		const legacy = readConfig().notesCache;
		expect(legacy).toMatchObject({ default: 'shared', stores: { shared: { driver: 'redis', namespace: 'notes-test' } } });
		vi.stubEnv('DB3_NOTES_CACHE_STORE', 'shared');
		expect(readConfig().notesCache).toEqual(legacy);
		vi.stubEnv('DB3_NOTES_CACHE_STORE', 'missing');
		expect(() => readConfig()).toThrow('DB3_NOTES_CACHE_STORE must be memory or shared');
	});
});


it('requires an out-of-band administrator subject before online management can start', () => {
	vi.stubEnv('APP_ADMIN_EMAIL', ' Admin@Example.test ');
	vi.stubEnv('APP_ADMIN_USER_ID', '01ARZ3NDEKTSV4RRFFQ69G5FAV');
	vi.stubEnv('APPS_MANAGE_ONLINE', 'false');
	expect(readConfig()).toMatchObject({ appsAdminEmail: 'admin@example.test', appsAdminUserId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', appsManageOnline: false });
	vi.stubEnv('NODE_ENV', 'production');
	vi.stubEnv('APP_ORIGIN', 'https://example.test');
	vi.stubEnv('APPS_MANAGE_ONLINE', 'true');
	expect(readConfig().appsManageOnline).toBe(true);
	vi.stubEnv('APP_ADMIN_USER_ID', undefined);
	expect(() => readConfig()).toThrow('requires APP_ADMIN_USER_ID');
});

it('accepts only explicitly configured proxy ranges', () => {
	vi.stubEnv('TRUSTED_PROXIES', '127.0.0.1, ::1 ');
	expect(readConfig().trustedProxies).toEqual(['127.0.0.1', '::1']);
});
