---
name: design-system-plain-css
description: A small design system in plain CSS with custom-property tokens, for apps with no build step (plain HTML, CSS and JavaScript). Use when styling such an app, setting up its look for the first time, or turning a saved design direction into CSS.
---

# Plain CSS design system

For apps that serve their own HTML, CSS and JavaScript with no build step. Everything visual comes from tokens in one file, so the look can change in one place.

## Set up

1. Copy `assets/tokens.css` into the app's public folder (for example `public/tokens.css`) and link it before the app's own stylesheet.
2. Fill in the tokens from the "Design direction" note: colours, fonts, radius and spacing. Keep the token names; change the values.
3. If the direction uses web fonts, download the font files (woff2) into the app, for example `public/fonts/`, and declare them with `@font-face` in `tokens.css`. Do not link other sites.
4. Write the app's CSS using only `var(--...)` tokens. When you need a value that is not a token, add a token.

## Conventions

- Style elements and a few component classes (`.button`, `.card`, `.field`, `.badge`, `.stack`, `.cluster`), not one class per page element. Keep specificity low: one class per selector where possible.
- Layout with flexbox and grid. `.stack` puts children in a column with `gap: var(--space-4)`; `.cluster` lays out a wrapping row with `gap: var(--space-3)`.
- Use `rem` for type and spacing so text respects the browser's size.
- Use `:focus-visible` with the focus ring token on everything interactive.
- Dark mode: set the colour tokens again inside `@media (prefers-color-scheme: dark)` (the starter file shows how). Components then need no dark-mode rules.
- Respect `prefers-reduced-motion` for transitions and animation.

## Components to start with

Buttons (primary, secondary, quiet, danger), text fields with labels and errors, cards, a top bar, a list row, a table, a badge and an empty state. Build them once in the stylesheet, then reuse them.
