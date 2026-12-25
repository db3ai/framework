import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { totpCode, totpStep } from '@db3.ai/app/auth';

test('matches the shared RFC 6238 authenticator codes', async () => {
	const { authenticator } = JSON.parse(await readFile(new URL('../fixtures/two-factor-v1.json', import.meta.url), 'utf8'));
	for (const { seconds, code } of authenticator.vectors) {
		assert.equal(totpCode(authenticator.secret, totpStep(seconds * 1000)), code);
	}
});
