---
name: design-basics
description: Making screens look designed rather than assembled - hierarchy, spacing, type, colour, contrast, states, phone layouts and the screenshot review loop. Use for any change people will see, such as a new page, a restyle, a component or fixing something that looks wrong.
---

# Design basics

Good interfaces come from a few decisions applied consistently, then checked by looking. Make the decisions first, write them down as tokens, then build.

## Decide before you build

- **The job of the screen.** One sentence: who arrives, what they need, what they do next. Every screen has one primary action; make it the strongest thing on the page.
- **Tokens.** Pick and name them once (see the app's design system skill or its existing CSS): 1-2 typefaces, a type scale of 5-6 sizes, a spacing scale (4px base: 4, 8, 12, 16, 24, 32, 48, 64, 96), 1 accent colour plus neutrals and status colours, 1-2 corner radii, 1-2 shadows. Never use a value outside the tokens; add a token instead.
- **Character.** A deliberate look beats a generic one. Follow the app's "Design direction" note if it has one. If not, and the look is open, see the design-direction skill.

## Hierarchy

- Size, weight and colour show importance, in that order of strength. Use few of each: a page with five weights has none.
- Headings are short and specific. Body text about 16px (17-18px for reading-heavy pages), line height 1.5, line length 45-75 characters.
- Secondary text uses a muted colour that still passes contrast; labels and timestamps are secondary, content is not.
- Group related things with space and alignment before reaching for borders and boxes. More space between groups than within them.

## Layout

- Align to a grid; let edges line up. A 12-column grid or a single centred column of 640-720px for reading pages.
- Design the phone layout as a real layout, not a squeezed desktop: one column, primary action within thumb reach, tap targets at least 44px tall where possible (24px is the hard minimum).
- Nothing scrolls sideways. Long words, URLs and tables need wrapping or their own scroll container.

## Colour and contrast

- Text contrast at least 4.5:1 (3:1 for text 24px and up or 19px bold); controls and focus rings at least 3:1.
- Accent colour marks what is interactive or important. Do not spend it on decoration.
- Red means errors and destruction only. Do not use it for branding or emphasis.
- If the app has dark mode, choose dark colours deliberately (not inverted); check contrast there too.

## States

Design every state, not only the full one: empty (explain and offer the first action), loading (skeletons or a calm indicator, no layout jump), error (say what happened and what to do), success, disabled, hover, focus (always visible) and long content.

## Detail

- Icons from one set, one stroke width, sized to the text beside them.
- Images have a purpose and a consistent aspect ratio; every image has alt text.
- Motion is short (150-250ms) and explains a change; respect `prefers-reduced-motion`.
- Copy is part of the design: plain words, sentence case, buttons say what they do ("Save changes", not "Submit").

## Review loop

After building, look at the result: take screenshots at desktop and phone widths and open them. Check, in order:

1. Is the purpose and the primary action obvious within three seconds?
2. Does anything overlap, get cut off, scroll sideways or misalign?
3. Is spacing consistent with the scale, and are related things grouped?
4. Is the type readable and the hierarchy clear?
5. Do contrast, focus and tap targets pass?
6. Do the empty, loading and error states look designed?
7. Does it look like the chosen direction, or like a default template?

Fix what you find and look again. Two or three rounds are normal. Say what you could not check.
