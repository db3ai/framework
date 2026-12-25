import assert from 'node:assert/strict';

/** Checks the normal queue console's JSON response and its payload-free failure summaries. */
export function queueFailureSummaries(stdout) {
	const lines = stdout.split('\n').filter(line => /^\[(?:\{|\])/.test(line.trim()));
	assert.equal(lines.length, 1, 'queue:failed must emit a single JSON array');
	const failures = JSON.parse(lines[0]);
	assert.ok(Array.isArray(failures));
	for (const failure of failures) {
		assert.deepEqual(Object.keys(failure).sort(), ['connection', 'exception', 'failedAt', 'id', 'job', 'maxTries', 'queue']);
		assert.equal(typeof failure.id, 'string');
		assert.ok(failure.id);
		assert.ok(Number.isInteger(failure.maxTries) && failure.maxTries >= 1);
		assert.ok(!failure.exception.includes('\n') && Array.from(failure.exception).length <= 300);
		if (failure.failedAt !== null) {
			assert.equal(new Date(failure.failedAt).toISOString(), failure.failedAt);
		}
	}
	return failures;
}
