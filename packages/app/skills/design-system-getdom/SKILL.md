---
name: design-system-getdom
description: Building Vue app interfaces with DOM Studio (@getdom/studio) - its blocks, components, headless elements and theme tokens on Tailwind CSS v4. Use for dashboards, tools, settings and other app-like screens in a Vue app, or when the app already depends on @getdom/studio.
---

# DOM Studio (getdom)

DOM Studio (https://getdom.studio, package `@getdom/studio`) is a Vue 3 and Web Component interface system for app-like screens: complete blocks (dashboard, chat, mail, forms, login, app shell), components with built-in focus and keyboard handling, and a theme of semantic Tailwind v4 tokens.

## When it fits

- The app uses Vue 3 with Vite and Tailwind CSS v4, or the user agrees to add them.
- The screens are app-like: navigation, data, forms, overlays. For a marketing site, a Tailwind theme is usually a better fit.

Production use of DOM Studio needs a DOM Studio licence (see `LICENSE.md` in the package). Mention it when you add the package to an app.

## Use the package's own guide

The package ships instructions matched to its version. When the app depends on `@getdom/studio`, read them before writing UI:

- `node_modules/@getdom/studio/SKILL.md`: workflow, imports, which component to choose.
- `node_modules/@getdom/studio/docs/components/<Name>.md`: one component's props, events, slots and examples. Read it before using the component.
- `node_modules/@getdom/studio/src/pages/blocks/`: complete screens to start from.

## Theme

DOM Studio's look comes from its theme tokens in `@getdom/studio/theme.css`: `--canvas`, `--canvas-fg`, `--primary`, `--muted`, `--muted-fg`, `--accent`, `--border`, `--ring`, `--radius`, the shadows and `--chart-1` to `--chart-5`, with a `[data-theme="dark"]` set. Apply the "Design direction" by overriding those token values in the app's stylesheet, not by restyling components one by one. getdom.studio has a theme builder for making and previewing a theme; a theme from it can be pasted in as token values.

## Rules

- Compose from blocks and components before writing custom markup; never rebuild overlays, menus, focus handling or keyboard navigation.
- Style with the theme's semantic utilities (such as `bg-canvas`, `text-muted-fg`, `bg-primary`), not raw colours.
- Check each changed route at desktop and phone widths.
