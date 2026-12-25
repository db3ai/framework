import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withNotesBilling } from './notes-billing-fixture.mjs';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...rest] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && !rest.length, 'Usage: node contracts/test-notes-usage.mjs GO_CHECKOUT RUST_CHECKOUT');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-usage-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const empty = { ...fixture.expected, lines: [], amount: 0 };

/** Proves a failed replacement rolls back the prior span's close in the actual data store. */
async function verifyRollback(admin, schema, edition, command) {
	const owner = 'resize-rollback';
	await command('start', owner, 'worker', 'worker.small', '2026-11-30T09:00:00Z');
	await admin.query("CREATE TRIGGER ??.refuse_resize BEFORE INSERT ON ??.?? FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture refuses replacement'",
		[schema, schema, edition.spans]);
	try {
		await assert.rejects(command('start', owner, 'worker', 'worker.medium', '2026-11-30T10:00:00Z'), /fixture refuses replacement/);
	} finally {
		await admin.query('DROP TRIGGER ??.refuse_resize', [schema]);
	}
	const invoice = await command('preview', owner, fixture.cutoff);
	assert.deepEqual(invoice.lines.map(line => [line.price, line.quantity]), [['worker.small', 3], ['platform-fee', 1]]);
	assert.equal(invoice.amount, 13);
}

/** Exercises pricing and the durable metering console in one edition. */
async function exercise({ admin, schema, edition, invoke }) {
	/** Verifies receipts and normalizes language-specific UTC timestamp formatting. */
	async function command(action, owner, ...params) {
		const payload = await invoke('notes:usage:' + action, owner, ...params);
		if (action !== 'preview') {
			assert.deepEqual(payload, { ok: true });
			return;
		}
		for (const name of ['start', 'end']) payload.period[name] = new Date(payload.period[name]).toISOString();
		return payload;
	}

	assert.deepEqual(await command('preview', fixture.owner, fixture.cutoff), empty);
	for (const [action, ...params] of fixture.operations) await command(action, fixture.owner, ...params);
	await command('record', fixture.otherOwner, 'export-a', 'export.use', '49', '2026-11-05T00:00:00Z');
	await command('record', fixture.otherOwner, 'free-export', 'export.free', '10', '2026-11-05T00:00:00Z');
	await assert.rejects(command('record', fixture.owner, 'wrong-unit', 'worker.small', '5', fixture.cutoff), /use price|per use/);
	assert.deepEqual(await command('preview', fixture.otherOwner, fixture.cutoff), empty);
	assert.deepEqual(await command('preview', fixture.owner, fixture.cutoff), fixture.expected);
	await command('record', 'precision-workspace', 'precision-export', 'export.use', '2', '2026-11-30T12:00:00.900Z');
	const precision = await command('preview', 'precision-workspace', '2026-11-30T12:00:00.500Z');
	assert.equal(precision.amount, 16, 'Durable metering records are stored at second precision.');

	const concurrentOwner = 'concurrent-workspace';
	await Promise.all([0, 1].map(() => command('start', concurrentOwner, 'worker', 'worker.small', '2026-11-30T08:00:00Z')));
	await Promise.all([0, 1].map(() => command('record', concurrentOwner, 'concurrent-export', 'export.use', '1', '2026-11-30T08:00:00Z')));
	const simultaneous = await command('preview', concurrentOwner, fixture.cutoff);
	assert.deepEqual(simultaneous.lines.map(line => [line.price, line.quantity]), [['export.use', 1], ['worker.small', 4], ['platform-fee', 1]]);
	assert.equal(simultaneous.amount, 17);
	const [[retained]] = await admin.query('SELECT COUNT(*) AS spanCount FROM ??.??', [schema, edition.spans]);
	assert.equal(Number(retained.spanCount), 7, 'Concurrent same-price starts share one stored span.');
	await verifyRollback(admin, schema, edition, command);
	assert.deepEqual(await command('preview', fixture.owner, fixture.cutoff), fixture.expected);
	console.log(edition.name + ' Notes passed metering, idempotent receipts, owner scoping and resize rollback');
}

await withNotesBilling(goCheckout, rustCheckout, context => verifyCompatibilityCase(
	'workflows.metered-usage.v1', context.edition.name, () => exercise(context),
));
