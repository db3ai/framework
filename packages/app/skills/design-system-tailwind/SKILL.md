---
name: design-system-tailwind
description: A Tailwind CSS v4 design system with theme tokens and component conventions, for sites and apps that already build their CSS with Tailwind. Use when styling a Tailwind app without a component library, setting up its theme, or turning a saved design direction into Tailwind tokens.
---

# Tailwind design system

For apps that already compile CSS with Tailwind CSS v4 (through Vite, the Tailwind CLI or PostCSS). Do not add Tailwind and a build step to an app that has none unless the user agrees; use design-system-plain-css there.

## Theme

Tailwind v4 reads tokens from CSS. Put the direction's tokens in the app's main stylesheet, starting from `assets/theme.css`:

- Colours as semantic names (`--color-surface`, `--color-accent`, `--color-muted`), so utilities read as intent: `bg-surface`, `text-muted`, `bg-accent`.
- Fonts in `--font-sans`, `--font-display`, `--font-mono`; save web font files in the app and declare them with `@font-face`.
- Radius and shadow as named tokens (`--radius-card`, `--shadow-card`).
- Dark mode: override the same colour variables under `@media (prefers-color-scheme: dark)` or a `.dark` class, so markup needs no `dark:` variants for colour.

## Conventions

- Use theme utilities, never raw values (`bg-[#3758f9]`, `p-[13px]`). If you need a new value, add a token.
- Keep spacing on Tailwind's scale; pick a few steps for the page (for example 2, 4, 6, 10, 16) and reuse them.
- Repeated patterns become components in the app's framework (a Vue or partial template), not long `@apply` blocks.
- Order classes: layout, box, spacing, type, colour, state. Keep lines readable; split long class lists across lines.
- Every interactive element gets `focus-visible:` styles and a visible hover state.
- Check the phone layout first: write mobile classes bare and add `sm:`/`md:`/`lg:` for larger screens.
