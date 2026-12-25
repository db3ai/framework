# Validation

`@db3.ai/app/validation` provides a small validation layer for
plain request data.

## Run a note-input boundary

Complete [Installation](https://db3.ai/docs/installation), using the matching tarballs while npm publication is pending. From your independent app:

```sh
npm install --save-dev tsx typescript @types/node vitest
mkdir -p examples
cp -R node_modules/@db3.ai/app/src/validation/examples/. examples/
npx tsx examples/runNoteValidation.ts
```

The lab reports a blank title and excessive priority, then returns
`{ title: "First note", priority: 2 }` for repaired input. It selects writable
fields in memory and uses public failure messages.

Copy the [walkthrough test](https://db3.ai/docs/validation#testing) to
`tests/validation/runNoteValidation.test.ts` and run it with the example.

```sh
npx vitest run tests/validation/runNoteValidation.test.ts
npx tsc --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --types node --skipLibCheck examples/*.ts
```

Before writing data, check ownership and select writable fields. Let the
model's fields convert accepted values.

```ts
import { validate } from '@db3.ai/app/validation';

const result = validate(request.body, {
	email: ['required', 'email'],
	name: ['required', 'string', { rule: 'maxLength', value: 80 }],
});

if (!result.valid) {
	return reply.status(422).send({
		errors: result.errors.map(({ field, rule, message }) => ({ field, rule, message })),
	});
}
```

## API

### `validate(data, rules)`

Returns `{ valid, data, errors }` for a plain object. Use `errors` to inspect
every failed rule. The `integer` rule accepts `"42"` and retains it as text
in `data`. Nonobjects are checked as empty records.

### `assertValid(data, rules)`

Returns the original record or throws `ValidationException` with the same
`errors`. Use the public error fields shown in the route example.

## Rules

Rules are keyed by field name. Field names currently match top-level keys on the
input object.

```ts
const rules = {
	email: ['required', 'email'],
	age: ['nullable', 'integer', 'min:18'],
	role: [{ rule: 'in', values: ['admin', 'editor'] }],
};
```

Rules can be written in three forms:

```ts
type ValidationRule =
	| 'required'
	| 'email'
	| 'maxLength:80'
	| {
		rule: 'maxLength';
		value: 80;
		message?: string;
	};
```

Use the object form when a rule needs structured values, a regular expression,
or a custom message.

## Presence Rules

### `required`

The field must be present and non-empty.

Whitespace-only strings are not empty to this rule. Add a non-whitespace pattern such as `/\S/` when required, then explicitly trim or let your field normalize the value.

These values fail `required`:

- missing key
- `undefined`
- `null`
- empty string
- empty array

### `nullable`

Allows the field to be missing, `undefined`, `null`, or an empty string. When a
nullable value is empty, the rest of that field's rules are skipped.

```ts
validate(data, {
	website: ['nullable', 'url'],
});
```

Without `nullable`, optional missing values are still skipped by non-presence
rules. Use `required` when the field must be supplied.

## Type And Format Rules

### `string`

Passes when the value is a string.

### `number`

Passes for finite numbers and number-like strings such as `"12.5"`.

### `integer`

Passes for integers and integer-like strings such as `"42"`.

### `boolean`

Passes for booleans, `0`, `1`, and common form strings:

- `true`
- `false`
- `1`
- `0`
- `yes`
- `no`
- `on`
- `off`

### `email`

Passes for basic email-shaped strings.

### `url`

Passes for HTTP/HTTPS-shaped URLs. This is not an SSRF, public-network or authorization check. Values without a protocol are checked as if
they had `https://` prepended.

```ts
validate({
	website: 'example.com',
}, {
	website: ['url'],
});
```

The URL rule requires a hostname containing a dot, so `localhost` fails.

### `array`

Passes for arrays.

### `object`

Passes for objects other than arrays and `Date` instances. This does not enforce a plain-object prototype.

### `ulid`

Passes for canonical ULID-shaped strings.

### `uuid`

Passes for versioned UUID strings.

## Size And Comparison Rules

### `min`

For numeric values, compares the number. For non-numeric strings and arrays,
compares length.

```ts
validate(data, {
	age: ['integer', 'min:18'],
	tags: ['array', { rule: 'min', value: 1 }],
});
```

### `max`

For numeric values, compares the number. For non-numeric strings and arrays,
compares length.

```ts
validate(data, {
	score: ['number', 'max:100'],
	tags: ['array', { rule: 'max', value: 7 }],
});
```

### `minLength`

Compares string or array length.

### `maxLength`

Compares string or array length.

## Choice And Pattern Rules

### `in`

Passes when the value matches one of the allowed values.

```ts
validate(data, {
	status: [{ rule: 'in', values: ['draft', 'published'] }],
});
```

String shorthand is also available:

```ts
validate(data, {
	status: ['in:draft,published'],
});
```

### `regex`

Passes when a string matches the pattern.

Prefer expressions without `g` or `y`: these flags make `RegExp.test()` stateful when the same object is reused.

```ts
validate(data, {
	slug: [{ rule: 'regex', pattern: /^[a-z0-9-]+$/ }],
});
```

String shorthand accepts either a plain pattern or slash-delimited pattern:

```ts
validate(data, {
	slug: ['regex:/^[a-z0-9-]+$/'],
});
```

## Error Shape

Validation failures are returned as structured errors:

```ts
interface ValidationFailure {
	field: string;
	rule: ValidationRuleName;
	message: string;
	value?: unknown;
	details?: Record<string, unknown>;
}
```

Example:

```json
[
	{
		"field": "email",
		"rule": "email",
		"message": "email must be a valid email address",
		"value": "not-an-email"
	}
]
```

Rule object messages override the default message:

```ts
validate(data, {
	email: [{
		rule: 'email',
		message: 'Enter a valid work email address.',
	}],
});
```

## ActiveRecord Integration

Generate rules with `Website.validationRules()`. Defaults exclude primary,
generated and hidden fields and respect `requestFillable` and `requestGuarded`.
Use `includePrimary`, `includeGenerated`, `includeHidden`, `fillable` and
`guarded` to tailor the set for a particular request.

```ts
const rules = Website.validationRules({
	fillable: ['url', 'businessName', 'targetAudiencePhrases'],
});
const result = validate(request.body, rules);

if (!result.valid) {
	return reply.status(422).send({
		errors: result.errors.map(({ field, rule, message }) => ({ field, rule, message })),
	});
}

const website = new Website();

website.setFromRequestWithMap(request.body, Website.onboardingRequestMap);
website.assign({ user: currentUser });
await website.save();
```

Record validation still runs during `record.validate()` and `record.save()`.

## Coverage and limits

Check only top-level keys. Use explicit nested validation, ownership checks
and application-level uniqueness checks. `in` accepts equal string
representations. Return only the three public fields from each failure.
[Exported rules and signatures](https://db3.ai/docs/validation-api)

## Field-Generated Rules

Custom fields extend `getValidationRules()` with request checks and own their
stored and display values. Place cross-field rules on the model or request.
