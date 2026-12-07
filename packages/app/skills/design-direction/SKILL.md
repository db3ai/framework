---
name: design-direction
description: Agreeing how an app should look before building it - proposing two or three clearly different directions as small prototypes, choosing a design system, and saving the chosen direction as a project note. Use for a new app, a redesign, or whenever the look is undecided and the user has not described it.
---

# Design direction

A distinctive look comes from choosing one on purpose. Agree it with the user before building, then hold to it.

## When to use this

Use it when all of these are true:

- The app has no settled look: it is new, or the user asked for a redesign.
- No project note records a "Design direction".
- The user has not described the look they want or shared a site or picture to follow.

If the user described a look or shared a reference, skip the prototypes: write the direction from what they gave you, save it, and build.

## Propose directions

1. Read the request for audience, purpose and tone. A children's reading app, a law firm and a developer tool should not look alike.
2. Pick two or three **clearly different** directions from `references/styles.md`, or invent your own. Different means a person could tell them apart at a glance: different type, colour, density and shape, not three shades of the same layout. At least one should be bolder than the obvious choice.
3. Write each as a small, self-contained HTML prototype of the app's main screen, with real-sounding content (no lorem ipsum), inline CSS and its tokens at the top. Save it as a file the user can open, outside the app's source: when you have a `file_write` tool, use it, so each prototype gets a link.
4. Show them side by side: link each, say in one line what each feels like and who it suits, recommend one and say why. Then stop and let the user choose. Do not build the app yet.

## Choose a design system

Pick the design system that suits the app's stack, and say which you chose:

- Plain HTML, CSS and JavaScript with no build step: **design-system-plain-css**.
- A Vue app with Vite and Tailwind CSS: **design-system-getdom** for app-like interfaces (dashboards, tools, admin screens), or **design-system-shadcn-vue** when the app already uses shadcn-vue.
- A site or app with Tailwind CSS but no component library: **design-system-tailwind**.
- An organisation's own design system skill, when one is listed and fits: prefer it.

Do not add a build step, framework or packages to an app just to use a design system unless the user agrees.

## Save the direction

When the user chooses, describes a look, or tells you to go ahead with your recommendation, save a project note with the subject "Design direction":

```
Design system: design-system-plain-css
Style: Editorial calm (see why below)
Colours: background #FBF8F3, text #1E1B16, muted #6B6358, accent #B4532A, accent text #FFFFFF, border #E6DFD3
Type: headings "Fraunces" 600, body "Inter" 400/500, base 17px, scale 14/17/20/26/34/48
Radius: 6px controls, 12px cards
Spacing: 4px base, comfortable density
Tone: warm, unhurried, plain words
Why: a cooking blog for home cooks; feels like a good magazine, not a SaaS dashboard
```

Then build with it, and follow it in later turns. Update the note when the user changes the look.
