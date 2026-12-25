import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertValid, validate, ValidationException, type ValidationFailure, type ValidationRule, type ValidationRuleName } from '@db3.ai/app/validation';

type FixtureRule = ValidationRule & string | { use?: ValidationRuleName; choices?: unknown[]; message?: string };
interface Case {
	id: string;
	data: unknown;
	rules: Record<string, FixtureRule[]>;
	errors: Pick<ValidationFailure, 'field' | 'rule' | 'message'>[];
}
const fixture: { version: number; cases: Case[] } = JSON.parse(readFileSync(new URL('../fixtures/request-validation-v1.json', import.meta.url), 'utf8'));

/** Maps the portable fixture format to the public TypeScript rule API. */
function toRule(rule: FixtureRule): ValidationRule {
	if (typeof rule === 'string') return rule;
	if ('choices' in rule) return { rule: 'in', values: rule.choices, message: rule.message };
	assert.ok(rule.use);
	return { rule: rule.use, message: rule.message };
}

/** Checks accepted values, original data and ordered public failures. */
test('runs the portable request validation cases', () => {
	assert.equal(fixture.version, 1);
	for (const scenario of fixture.cases) {
		const rules = Object.fromEntries(Object.entries(scenario.rules).sort().map(([field, rules]) => [field, rules.map(toRule)]));
		const result = validate(scenario.data, rules);
		assert.equal(result.valid, scenario.errors.length === 0, scenario.id);
		assert.deepEqual(result.errors.map(({ field, rule, message }) => ({ field, rule, message })), scenario.errors, scenario.id);
		assert.deepEqual(result.data, Array.isArray(scenario.data) ? {} : scenario.data, scenario.id);
		if (result.valid) {
			assert.equal(assertValid(scenario.data, rules), scenario.data, scenario.id);
		} else {
			assert.throws(() => assertValid(scenario.data, rules), ValidationException);
		}
	}
});
