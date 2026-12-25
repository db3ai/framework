import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord } from '@db3.ai/app/db';
import { SerializationError, Serializer } from '@db3.ai/app/serialization';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/serialization-v1.json', import.meta.url), 'utf8'));
const ContractNote = ActiveRecord.define({
	table: 'contract_notes',
	/** The allowlisted identity used to test rejection before the first SQL query. */
	fields: field => ({ id: field.ulid() }),
});

/** A root with private state constructed on both sides of the JSON boundary. */
class ContractRequest {
	readonly #state: unknown;

	/** Deliberately rejects one fixture value during worker reconstruction. */
	constructor(state: unknown) {
		if (state === 'reject') throw new Error('fixture constructor refusal');
		this.#state = state;
	}

	/** Exports the same constructor state once per serialization. */
	toJSON() { return this.#state; }
}

/** Matches the portable machine failure and diagnostic path. */
function failsWith(code: string, path: string) {
	return (error: unknown) => error instanceof SerializationError && error.code === code && error.path === path;
}

/** Runs both directions using only the public registry and serializer. */
test('round trips the shared serializer envelope and validates before lookups', async () => {
	assert.equal(fixture.version, 1);
	const { root, model, alias, invalidNames } = fixture.registration;
	const serializer = new Serializer();
	const registry = serializer.registry;
	const classFailure = { name: 'SerializationRegistryError', entryType: 'class' };
	const modelFailure = { name: 'SerializationRegistryError', entryType: 'model' };
	for (const name of invalidNames) {
		assert.throws(() => registry.registerClass(name, ContractRequest), classFailure, JSON.stringify(name));
		assert.throws(() => registry.registerModel(name, ContractNote), modelFailure, JSON.stringify(name));
	}
	registry.registerClass(root, ContractRequest).registerModel(model, ContractNote);
	registry.registerClass(fixture.scalar.name, ContractRequest).registerModel(fixture.records.model, ContractNote);
	class AlternateRequest extends ContractRequest {}
	class AlternateNote extends ContractNote {}
	assert.throws(() => registry.registerClass(alias, ContractRequest), classFailure);
	assert.throws(() => registry.registerClass(root, AlternateRequest), classFailure);
	assert.throws(() => registry.registerModel(alias, ContractNote), modelFailure);
	assert.throws(() => registry.registerModel(model, AlternateNote), modelFailure);
	assert.equal(registry.modelForName(fixture.records.model), ContractNote);
	assert.deepEqual(serializer.serialize(new ContractRequest(fixture.scalar.state)), fixture.scalar);
	const wire = JSON.parse(JSON.stringify(fixture.scalar));
	assert.deepEqual((await serializer.deserialize<ContractRequest>(wire)).toJSON(), wire.state);
	for (const item of fixture.invalid) {
		await assert.rejects(serializer.deserialize(item.wire), failsWith(item.code, item.path), item.id);
	}
	assert.throws(() => serializer.serialize(new ContractRequest(fixture.reserved)), failsWith('invalid_value', '$.state.metadata.$platform'));
	const reference = fixture.records.wire.state[0];
	await assert.rejects(serializer.deserialize({ ...wire, state: Array(fixture.limits.references + 1).fill(reference) }),
		failsWith('invalid_payload', '$.state[256]'));
});

/** Checks paths from saved JSON, including ECMAScript enumeration and quoted Unicode keys. */
test('reports the same first invalid saved field and bounded path', async () => {
	const diagnostics = JSON.parse(readFileSync(new URL('../fixtures/serialization-diagnostics-v1.json', import.meta.url), 'utf8'));
	assert.equal(diagnostics.version, 1);
	const serializer = new Serializer({
		classes: { [fixture.scalar.name]: ContractRequest },
		models: { [fixture.records.model]: ContractNote },
	});
	for (const sample of diagnostics.invalid) {
		const wire = { ...fixture.scalar, state: JSON.parse(sample.stateJson) };
		await assert.rejects(serializer.deserialize(wire), failsWith(sample.code, sample.path), sample.id);
	}
	for (const sample of diagnostics.constructorInvalid) {
		assert.throws(() => serializer.serialize(new ContractRequest(JSON.parse(sample.stateJson))),
			failsWith(sample.code, sample.path), sample.id);
	}
	for (const sample of diagnostics.pathBounds) {
		const key = sample.character.repeat(sample.repeat);
		const path = sample.prefix + sample.character.repeat(sample.expectedRepeat) + sample.suffix;
		await assert.rejects(serializer.deserialize({ ...fixture.scalar, state: { [key]: -0 } }),
			failsWith('invalid_payload', path), sample.id);
	}
	for (const sample of diagnostics.valid) {
		const wire = { ...fixture.scalar, state: JSON.parse(sample.stateJson) };
		assert.deepEqual((await serializer.deserialize<ContractRequest>(wire)).toJSON(), sample.expected, sample.id);
	}
	const limit = fixture.limits.depth;
	for (const depth of [limit - 1, limit]) {
		const state = JSON.parse('['.repeat(depth) + 'null' + ']'.repeat(depth));
		const wire = { ...fixture.scalar, state };
		if (depth === limit) {
			await assert.rejects(serializer.deserialize(wire), failsWith('invalid_payload', '$.state' + '[0]'.repeat(limit)));
		} else {
			assert.deepEqual((await serializer.deserialize<ContractRequest>(wire)).toJSON(), state);
		}
	}
});

/** Checks ordinary binary64 state separately from the stricter model-key contract. */
test('round trips saved numbers and rejects unsafe numeric model keys', async () => {
	const numbers = JSON.parse(readFileSync(new URL('../fixtures/serialization-numbers-v1.json', import.meta.url), 'utf8'));
	assert.equal(numbers.version, 1);
	const serializer = new Serializer({
		classes: { [fixture.scalar.name]: ContractRequest },
		models: { [fixture.records.model]: ContractNote },
	});
	for (const sample of numbers.restored) {
		const wire = { ...fixture.scalar, state: JSON.parse(sample.stateJson) };
		const restored = await serializer.deserialize<ContractRequest>(wire);
		assert.deepEqual(restored.toJSON(), sample.expected, sample.id);
		assert.deepEqual(serializer.serialize(restored).state, sample.expected, sample.id);
	}
	for (const sample of numbers.invalid) {
		const wire = { ...fixture.scalar, state: JSON.parse(sample.stateJson) };
		await assert.rejects(serializer.deserialize(wire), failsWith(sample.code, sample.path), sample.id);
	}
	for (const sample of numbers.nativeIntegers) {
		const exact = BigInt(sample.value);
		if (sample.exact) {
			const state = { value: Number(exact) };
			assert.equal(BigInt(state.value), exact);
			assert.deepEqual(serializer.serialize(new ContractRequest(state)).state, state);
		} else {
			assert.notEqual(BigInt(Number(exact)), exact);
			assert.throws(() => serializer.serialize(new ContractRequest({ value: exact })),
				failsWith('unsupported_type', '$.state.value'));
		}
	}
});

/** Uses the reference parser's original number tokens and compares observable field diagnostics. */
test('reports the saved field of an overflowing number', async () => {
	const overflow = JSON.parse(readFileSync(new URL('../fixtures/serialization-overflow-v1.json', import.meta.url), 'utf8'));
	assert.equal(overflow.version, 1);
	const serializer = new Serializer({
		classes: { [fixture.scalar.name]: ContractRequest },
		models: { [fixture.records.model]: ContractNote },
	});
	for (const sample of overflow.invalid) {
		await assert.rejects(serializer.deserialize(JSON.parse(sample.wire)), failsWith(sample.code, sample.path), sample.id);
	}
	for (const sample of overflow.valid) {
		const result = await serializer.deserialize<ContractRequest>(JSON.parse(sample.wire));
		assert.deepEqual(result.toJSON(), sample.state, sample.id);
	}
	for (const invalidJson of overflow.malformed) {
		assert.throws(() => JSON.parse(invalidJson), SyntaxError);
	}
});

/** Checks document parsing, constructor depth, and field ordering at the same boundary. */
test('reports the constructor state path for deeply nested saved JSON', async () => {
	const depth = JSON.parse(readFileSync(new URL('../fixtures/serialization-depth-v1.json', import.meta.url), 'utf8'));
	assert.equal(depth.version, 1);
	const serializer = new Serializer({
		classes: { [fixture.scalar.name]: ContractRequest },
		models: { [fixture.records.model]: ContractNote },
	});
	const { format, version, name } = fixture.scalar;
	const base = JSON.stringify({ format, version, name }).slice(0, -1);
	/** Builds raw JSON so repeated keys reach the parser in their original order. */
	const document = (state: string) => base + ',"state":' + state + '}';
	const leaf = JSON.stringify(depth.leaf);
	for (const sample of depth.cases) {
		const wire = document(sample.open.repeat(sample.levels) + leaf + sample.close.repeat(sample.levels));
		await assert.rejects(serializer.deserialize(JSON.parse(wire)),
			failsWith('invalid_payload', '$.state' + sample.pathPart.repeat(depth.limit)), sample.id);
	}
	const nested = '['.repeat(depth.notesLevels) + leaf + ']'.repeat(depth.notesLevels);
	const reference = '['.repeat(depth.limit - 2) + JSON.stringify(fixture.records.wire.state[0]) + ']'.repeat(depth.limit - 2);
	const afterReference = document('{"note":' + reference + ',"branch key":' + nested + '}');
	await assert.rejects(serializer.deserialize(JSON.parse(afterReference)),
		failsWith('invalid_payload', '$.state["branch key"]' + '[0]'.repeat(depth.limit - 1)));
	const overflowFirst = document('{"amount":1e400,"deep":' + nested + '}');
	await assert.rejects(serializer.deserialize(JSON.parse(overflowFirst)), failsWith('invalid_payload', '$.state.amount'));
	const overwritten = await serializer.deserialize<ContractRequest>(JSON.parse(document('{"value":' + nested + ',"value":' + leaf + '}')));
	assert.deepEqual(overwritten.toJSON(), { value: depth.leaf });
	assert.throws(() => JSON.parse(document(nested.slice(0, -1))), SyntaxError);
});
