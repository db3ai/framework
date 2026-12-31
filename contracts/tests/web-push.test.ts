import assert from 'node:assert/strict';
import { test } from 'node:test';
import { App } from '../../packages/app/src/server';
import { encryptPushPayload, vapidAuthorization, vapidKeysFromSeed } from '../../packages/app/src/push/webPushCrypto.ts';
import { fixture, pushBytes, readPushRecord, verifyPushVapid } from '../web-push-fixture.mjs';

/** Checks the reference sender against the same receiver and app identity as Go and Rust. */
test('Web Push encryption and the application key match the shared browser fixture', context => {
	const app = new App({ config: { security: { key: fixture.applicationKey } } });
	context.after(() => app.close());
	const key = vapidKeysFromSeed(app.security.derive('push.vapid'));
	assert.equal(key.publicKey.toString('base64url'), fixture.publicKey);
	assert.equal(vapidKeysFromSeed(Buffer.alloc(32)).publicKey.toString('base64url'), fixture.zeroSeedPublicKey);
	const now = 1700000000;
	verifyPushVapid(vapidAuthorization(key, 'https://' + fixture.providerHost, fixture.subject, now * 1000), now);
	assert.deepEqual(readPushRecord(pushBytes('wire')), fixture.message);
	const actual = encryptPushPayload(Buffer.from(JSON.stringify(fixture.message)), pushBytes('receiverPublic'), pushBytes('auth'));
	assert.deepEqual(readPushRecord(actual), fixture.message);
	assert.notDeepEqual(actual, pushBytes('wire'));
});
