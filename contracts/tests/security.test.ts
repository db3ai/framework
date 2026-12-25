import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { defaultPasswordHash } from '../../packages/app/src/auth/passwordHash';
import { App } from '../../packages/app/src/server';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/security-v1.json', import.meta.url), 'utf8'));

/** Verifies the stored-password format against real TypeScript crypto. */
test('validates the portable scrypt credential', async () => {
	assert.equal(fixture.version, 1);
	const { valid, invalid, encoded } = fixture.password;
	assert.equal(await defaultPasswordHash.verify(valid, encoded), true);
	assert.equal(await defaultPasswordHash.verify(invalid, encoded), false);
	const fresh = await defaultPasswordHash.hash(valid);
	assert.ok(fresh.startsWith('scrypt$1$'));
	assert.equal(await defaultPasswordHash.verify(valid, fresh), true);
});

/** Verifies ownership-bound encryption and purpose-bound key derivation. */
test('reads the portable encryption envelope and derives matching key bytes', async (context) => {
	const data = fixture.encryption;
	const app = new App({ config: { security: { key: Buffer.from(data.keyHex, 'hex') } } });
	context.after(async () => { await app.close(); });
	assert.deepEqual(app.security.decryptJson(data.encoded, { additionalAuthenticatedData: data.context }), data.expected);
	assert.throws(() => app.security.decryptJson(data.encoded, { additionalAuthenticatedData: data.wrongContext }));
	assert.equal(app.security.derive(data.derivationPurpose).toString('hex'), data.derivedKeyHex);
	const fresh = app.security.encryptJson(data.expected, { additionalAuthenticatedData: data.context });
	assert.deepEqual(app.security.decryptJson(fresh, { additionalAuthenticatedData: data.context }), data.expected);
});
