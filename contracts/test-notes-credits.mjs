import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { applyCreditCommand, applyInvoiceCommand, withNotesBilling } from './notes-billing-fixture.mjs';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...rest] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && !rest.length, 'Usage: node contracts/test-notes-credits.mjs GO_CHECKOUT RUST_CHECKOUT');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-credits-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const empty = { available: 0, extra: 0, held: 0, owed: 0 };
const refused = /not enough .*credits/i;
const until = '2026-11-03T00:00:00Z';

/** Proves that billing standing controls new work while prior receipts can replay and settle. */
async function exerciseAccountPolicy(invoke, root) {
	const ownerId = 'credit-standing-owner';
	const failure = '2026-12-01T10:00:00Z';
	const deadline = '2026-12-04T10:00:00Z';
	const providerId = 'in_notes_credit_standing';
	/** Invokes the account's credit wallet at an explicit date. */
	const command = input => applyCreditCommand(invoke, root, { ownerId, wallet: 'notes-ai', bucket: 'ai', at: failure, ...input });
	/** Uses the edition's invoice console to change real billing state. */
	const invoice = input => applyInvoiceCommand(invoke, root, { owner: ownerId, at: failure, ...input });
	await command({ op: 'grant', key: 'fund-standing-owner', source: 'fixture', credits: 10 });
	assert.deepEqual(await command({ op: 'can-start' }), { allowed: true }, 'Prepaid admission can work before a card is saved.');
	const accepted = { op: 'spend-for-admission', key: 'admitted-summary', source: 'notes', credits: 3 };
	assert.deepEqual(await command(accepted), { available: 7, extra: 7, held: 0, owed: 0 });
	await command({ op: 'hold', key: 'admitted-run', credits: 2, until: '2026-12-10T00:00:00Z' });
	await invoice({ action: 'configure', savedCard: true });
	await invoke('notes:usage:record', ownerId, 'credit-standing-export', 'export.use', '1', '2026-11-06T00:00:00Z');
	const close = await invoice({ action: 'close', start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z',
		payment: { status: 'failed', providerId } });
	assert.equal(close.failed, 1);
	assert.deepEqual(await command({ op: 'can-start', at: '2026-12-04T09:59:59Z' }), { allowed: true });
	assert.deepEqual(await command({ op: 'can-start', at: deadline }), { allowed: false });
	await assert.rejects(command({ ...accepted, key: 'new-suspended-summary', at: deadline }), refused);
	assert.deepEqual(await command({ ...accepted, at: deadline }), { available: 5, extra: 7, held: 2, owed: 0 });
	assert.deepEqual(await command({ op: 'settle', key: 'admitted-run', source: 'notes', total: 4, at: deadline }),
		{ spent: 4, balance: { available: 3, extra: 3, held: 0, owed: 0 } });
	await invoice({ action: 'event', at: deadline, payment: { status: 'paid', providerId } });
	assert.deepEqual(await command({ op: 'can-start', at: deadline }), { allowed: true });

	const compOwner = 'complimentary-credit-owner';
	await invoice({ action: 'configure', owner: compOwner, complimentary: true });
	assert.deepEqual(await command({ op: 'can-start', ownerId: compOwner }), { allowed: true });
	assert.deepEqual(await command({ op: 'hold', ownerId: compOwner, key: 'complimentary-hold', credits: 2, until: '2026-12-10T00:00:00Z' }),
		{ available: -2, extra: 0, held: 2, owed: 0 });
	assert.deepEqual(await command({ ...accepted, ownerId: compOwner, key: 'complimentary-hold', credits: 2 }),
		{ available: -2, extra: 0, held: 0, owed: 2 });
}

/** Runs the same financial state transitions through one edition's fresh Notes consoles. */
async function exercise({ admin, schema, edition, invoke, root }) {
	/** Uses a dedicated input file so simultaneous receipts cannot overwrite each other. */
	function command(input) {
		return applyCreditCommand(invoke, root, { ...fixture.wallet, at: fixture.at, ...input });
	}

	assert.deepEqual(await command({ op: 'balance' }), empty);
	for (const [input, expected] of fixture.steps) {
		assert.deepEqual(await command(input), expected, edition.name + ' ' + input.op + ' ' + (input.key ?? ''));
		if (input.op === 'hold' && input.credits === 7) {
			await assert.rejects(command({ ...input, credits: 11 }), refused);
			await assert.rejects(command({ ...input, credits: 1, wallet: 'note:sibling' }), /key belongs to another wallet/i);
			assert.deepEqual(await command({ op: 'balance' }), expected);
		}
		if (input.op === 'settle' && input.total === 9 && input.key === 'ai-run:note') {
			await assert.rejects(command({ ...input, wallet: 'note:sibling', total: 12 }), /key belongs to another wallet/i);
			await assert.rejects(command({ op: 'hold', wallet: 'note:sibling', key: input.key, credits: 1, until }), /key belongs to another wallet/i);
		}
	}
	for (const scope of [{ wallet: 'note:sibling' }, { ownerId: 'someone-else' }]) {
		assert.deepEqual(await command({ op: 'balance', ...scope }), empty);
	}

	const wallet = 'note:concurrent';
	await command({ op: 'grant', wallet, key: 'pack:concurrent', source: 'pack', credits: 5 });
	const attempts = await Promise.allSettled(['a', 'b'].map(suffix =>
		command({ op: 'hold', wallet, key: 'work:' + suffix, credits: 4, until })));
	assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
	assert.match(attempts.find(result => result.status === 'rejected').reason.message, refused);
	assert.deepEqual(await command({ op: 'balance', wallet }), { available: 1, extra: 5, held: 4, owed: 0 });
	const accepted = attempts[0].status === 'fulfilled' ? 'work:a' : 'work:b';
	await command({ op: 'release', key: accepted });
	assert.deepEqual(await command({ op: 'balance', wallet }), { available: 5, extra: 5, held: 0, owed: 0 });
	await command({ op: 'hold', wallet, key: 'work:timed', credits: 4, until });
	assert.deepEqual(await command({ op: 'balance', wallet, at: until }), { available: 5, extra: 5, held: 0, owed: 0 });
	const debits = await Promise.all([1, 2].map(() => command({ op: 'spend', wallet, key: 'work:paid', source: 'notes', credits: 5, at: until })));
	assert.deepEqual(debits, [empty, empty]);
	assert.deepEqual(await command({ op: 'can-start', wallet }), { allowed: false });

	const restore = 'note:rollback';
	await command({ op: 'grant', wallet: restore, key: 'pack:rollback', source: 'pack', credits: 3 });
	await command({ op: 'hold', wallet: restore, key: 'work:rollback', credits: 2, until });
	await admin.query("CREATE TRIGGER ??.refuse_debit BEFORE INSERT ON ??.?? FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture refuses debit'",
		[schema, schema, edition.spends]);
	try {
		await assert.rejects(command({ op: 'settle', wallet: restore, key: 'work:rollback', source: 'notes', total: 2 }), /fixture refuses debit/);
	} finally {
		await admin.query('DROP TRIGGER ??.refuse_debit', [schema]);
	}
	assert.deepEqual(await command({ op: 'balance', wallet: restore }), { available: 1, extra: 3, held: 2, owed: 0 });
	assert.deepEqual(await command({ op: 'settle', wallet: restore, key: 'work:rollback', source: 'notes', total: 2 }),
		{ spent: 2, balance: { available: 1, extra: 1, held: 0, owed: 0 } });
	await exerciseAccountPolicy(invoke, root);
	console.log(edition.name + ' Notes passed scoped credits, rollback and billing-aware wallet admission');
}

await withNotesBilling(goCheckout, rustCheckout, context => verifyCompatibilityCase('ai.wallet-receipts.v1', context.edition.name, () => exercise(context)));
