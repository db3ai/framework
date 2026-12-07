---
name: dashboards
description: Designing dashboards, admin screens and data-heavy app pages - layout and navigation, key numbers, tables, filters, and empty, loading and error states. Use when building a screen people use to monitor, find or manage records.
---

# Dashboards and app screens

People come to a dashboard with a question ("Is anything wrong?", "Where is order 1042?", "How did this week go?"). Design for the questions, not for showing every number.

## Layout

- A consistent shell: navigation (side bar on desktop, bottom bar or menu on phones), a page title with the page's main action at the top right, then content.
- Put the most important information top left. Group by question, not by data source.
- Use a grid with consistent gaps; cards only when they separate unrelated things. A plain section with a heading is often enough.
- Dense is fine for tools used all day, but keep alignment strict and type sizes few.

## Key numbers

- Show at most four to six headline numbers. Each has a label, the value, the period, and a comparison (vs last week) with direction and colour that respects meaning: up is not always good.
- Format numbers for people: thousands separators, sensible rounding, units, relative dates ("2 hours ago") with the exact time on hover.

## Tables and lists

- Left-align text, right-align numbers, and use tabular figures so digits line up.
- Make the main column (the name) a link to the detail. Put row actions at the end or in a menu.
- Sort, filter and search for anything over a screenful. Keep the filter state in the URL so it survives a refresh and can be shared.
- Paginate or virtualise long lists; say how many results there are.
- On phones, turn wide tables into cards with the two or three most important fields, or let the table scroll inside its own container.

## States

- Empty: explain what will appear here and offer the first action ("No invoices yet. Create your first invoice").
- Loading: skeletons in the shape of the content; never a blank page or a layout that jumps when data arrives.
- Error: say what failed in plain words and offer a retry; keep the rest of the page usable.
- Stale or live data: show when it was last updated.

## Status colour

Use colour plus a word or icon (never colour alone): green for good, amber for attention, red only for errors and failures, grey for inactive. Keep the same meaning everywhere in the app.
