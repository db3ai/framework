# @db3.ai/console

Browser screens and pieces shared by db3 apps: the console screens (Database,
Storage, Flows, Agents), `AiPrompt`, and views.

## Views: open what an AI links

An AI reply can link things it made or means, such as
`[the plan](view:file/01J…)` (see "Showing people what an agent made" in the
AI README). Three pieces show them, and none knows about the others' data:

- `MarkdownView` (or `markdownNodes(text, { openView, viewIcon })`, also from
  `@db3.ai/console/markdown` for code that loads no Vue files) renders
  Markdown as literal Vue nodes: no HTML, no scripts, no images loaded from the
  text. Web links open in a new tab; `view:` links become buttons that emit
  `open-view`.
- `ViewPanel` shows one open view: a single header row with its title, the
  kind's buttons, an `actions` slot for the app's own buttons and a close
  button, then the kind's component.
- A `ViewKind` is `{ kind, icon, label, component }`. The component gets
  `view` and may emit `title` and `open-view`; it puts its buttons in the
  header with `useViewPanelTools()` and `<Teleport>`.

```vue
<MarkdownView :text="reply" :view-icon="kind => kinds.find(item => item.kind === kind)?.icon" @open-view="open = $event" />
<ViewPanel v-if="open" :view="open" :kinds="kinds" @close="open = null" @open-view="open = $event" />
```

`fileViewKind({ url })` shows files from an app's download route: Markdown,
HTML prototypes in a sandboxed frame, Mermaid and SVG diagrams (Mermaid loads
only when one is shown), images, CSV tables and text, with versions, Download
and Open in new tab. Other types are offered as a download. At most 2 MB of a
text file is read into the page. A link to an older version opens on that
version; Latest shows the newest. To build your own file screen, `useFileView(view, url)`
gives the same state (details, versions, chosen version, text) without the UI.

Diagrams open fitted to the panel. People zoom with the header's −, % and +
buttons (from small screens up; phones pinch), a pinch, or Ctrl/⌘ with the wheel, pan by dragging or scrolling,
double-click to zoom in, and press Fit (or `0`) to fit again. The SVG is drawn in
a frame with no scripts that takes no pointer events, so an SVG's own scripts
never run; `fitZoom`, `zoomAt` and `svgSize` in `file/zoomPan.ts` hold the maths.
