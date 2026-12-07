---
name: design-system-shadcn-vue
description: Building Vue interfaces with shadcn-vue - copy-in components on Reka UI with a CSS-variable theme on Tailwind CSS. Use when the app already uses shadcn-vue or the user asks for it.
---

# shadcn-vue

shadcn-vue (https://www.shadcn-vue.com, MIT licence) is not a package you import: its CLI copies component source into the app (usually `components/ui/`), and the app owns and edits it. Components are built on Reka UI, so focus and keyboard behaviour come with them.

## When it fits

- The app uses Vue 3 with Tailwind CSS, and already has a `components.json` from shadcn-vue, or the user asked for shadcn-vue.
- Do not add it to an app without a build step; use design-system-plain-css there.

## Working with it

- Add a component with the CLI, for example `npx shadcn-vue@latest add button dialog`, instead of writing one by hand. Read `components.json` for the app's aliases and style.
- Customise the copied component when the design needs it; it is the app's code now. Keep variants in the component's `cva` definitions.
- The theme is CSS variables (`--background`, `--foreground`, `--primary`, `--muted`, `--border`, `--radius` and others) in the app's main stylesheet, with a `.dark` block. Apply the "Design direction" by changing those values, not by restyling components individually.
- Use the semantic utilities the theme defines (`bg-background`, `text-muted-foreground`, `bg-primary`), not raw colours.
- Check each changed route at desktop and phone widths, in dark mode if the app has it.
