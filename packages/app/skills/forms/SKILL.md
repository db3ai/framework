---
name: forms
description: Designing forms people can finish - labels, field types, validation, error messages, long and multi-step forms, and accessibility. Use when building sign-up, checkout, settings, contact or any data entry form.
---

# Forms

Every field is a question someone has to answer. Ask fewer, ask clearly, and help people fix mistakes.

## Fields

- Ask only for what you need now. Optional fields say "(optional)"; do not mark required ones with asterisks alone.
- Every field has a visible `<label>` above it. Placeholders are examples, never labels.
- Use the right input type and attributes: `type="email"`, `type="tel"`, `inputmode="numeric"`, and `autocomplete` values (`name`, `email`, `street-address`, `cc-number`, `one-time-code`) so browsers and password managers fill them.
- One column. Group related fields under a short heading. Size a field to its expected answer (a postcode field is short).
- Choices: radio buttons for up to about five options, a select or searchable list for more, a switch only for settings that apply at once.

## Validation and errors

- Validate on the server always; on the client, validate a field when the person leaves it, not on every keystroke.
- Error messages say what to do: "Enter an email address like name@example.com", not "Invalid input".
- Show the error next to the field, in red with an icon, and connect it with `aria-describedby`. On submit, show a summary at the top that links to each field with a problem, and move focus to it.
- Never clear what the person typed when there is an error.

## Submitting

- The primary button says what happens ("Create account", "Pay £24"). Place it at the end of the form, aligned with the fields.
- Disable double submission: show progress on the button while saving.
- After success, say so and show what happens next; do not leave people on an unchanged form.

## Long forms

- Split into steps only when the steps are meaningful (details, delivery, payment). Show progress, allow going back without losing answers, and save drafts when the form is long.
- Show a review step before anything that costs money or cannot be undone.

## Accessibility

- Everything works with the keyboard in a sensible order; focus is always visible.
- Group radio buttons and checkboxes in a `<fieldset>` with a `<legend>`.
- Tap targets at least 44px tall on phones; labels are clickable.
