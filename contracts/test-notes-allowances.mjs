import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { applyCreditCommand, withNotesBilling } from './notes-billing-fixture.mjs';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && !rest.length, 'Usage: node contracts/test-notes-allowances.mjs GO_CHECKOUT RUST_CHECKOUT');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-allowances-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);

/** Checks the reference allowance operations through fresh processes using the same wallet state. */
async function exercise({ admin, schema, edition, invoke, root }) {
	/** Runs one portable wallet input and returns its committed result. */
	function run(wallet, input) {
		return applyCreditCommand(invoke, root, { ownerId: fixture.ownerId, bucket: fixture.bucket, wallet, ...input });
	}
	for (const test of fixture.cases) {
		for (const [input, expected] of test.steps) {
			assert.deepEqual(await run(test.wallet, input), expected, `${edition.name} ${test.wallet} ${input.op} ${input.at}`);
		}
	}
	const empty = { available: 0, extra: 0, held: 0, owed: 0 };
	assert.deepEqual(await run('website:unfunded', { op: 'balance', at: '2026-12-16T00:00:00Z' }), empty);

	/** Counts committed grants in the fixture database without materializing another allowance. */
	async function countGrants() {
		const [[row]] = await admin.query('SELECT COUNT(*) AS count FROM ??.??', [schema, edition.grants]);
		return Number(row.count);
	}
	const wallet = 'website:renewal';
	const first = '2026-11-30T00:00:00Z';
	const second = '2026-12-01T00:00:00Z';
	const third = '2027-01-01T00:00:00Z';
	await run(wallet, { op: 'set-allowance', at: first, allowance: { credits: 5 } });
	const beforeSecond = await countGrants();
	await admin.query("CREATE TRIGGER ??.refuse_refill BEFORE INSERT ON ??.?? FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture refuses renewal'",
		[schema, schema, edition.renewals]);
	try {
		await assert.rejects(run(wallet, { op: 'balance', at: second }), /fixture refuses renewal/);
	} finally {
		await admin.query('DROP TRIGGER ??.refuse_refill', [schema]);
	}
	assert.equal(await countGrants(), beforeSecond, 'A failed refill leaves no grant.');
	await assert.rejects(run(wallet, { op: 'hold', at: second, credits: 6, key: 'renewal:too-large', until: third }), /not enough .*credits/i);
	assert.equal(await countGrants(), beforeSecond + 1, 'A refused hold keeps the allowance already issued for that period.');
	const expected = { available: 5, extra: 0, held: 0, owed: 0, monthly: { credits: 5, left: 5, endsAt: '2027-02-01T00:00:00.000Z' } };
	const concurrent = await Promise.all([0, 1].map(() => run(wallet, { op: 'balance', at: third })));
	assert.deepEqual(concurrent, [expected, expected]);
	assert.equal(await countGrants(), beforeSecond + 2, 'Only the first touch materializes a wallet period.');
	console.log(edition.name + ' Notes passed calendar and anchored allowances, expiry, pause, resume, debt and concurrent renewal');
}

await withNotesBilling(go, rust, context => verifyCompatibilityCase('ai.monthly-allowance.v1', context.edition.name, () => exercise(context)));
