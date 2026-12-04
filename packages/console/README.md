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
version; Latest shows the newest. `useFileView(view, url)` gives the details,
versions, chosen version and the version `shown` without the UI.

Each version carries the chat and run that wrote it when an agent did
(`conversation`, `run`). Two options let an app use that: `describeVersion`
adds words to a version in the picker (`v3 · 4 Dec 2026, 14:02 · Booking
flow`), and `shown(file, version)` is told each time the version on screen
changes, so the app can open the chat that wrote it.

```ts
fileViewKind({
	url: id => `/api/apps/studio/files/${id}`,
	describeVersion: version => chats.get(version.conversation ?? '')?.title,
	shown: (_file, version) => { if (version.conversation) openChat(version.conversation); },
});
```

## Previewing any file

`FilePreview` is the part that shows one file, and knows nothing about where it
lives. Give it a name, a media type and a URL to read the bytes from, plus a
Download address; it emits `open-view` for view links in Markdown.

```vue
<FilePreview :file="{ name: 'plan.md', mimeType: 'text/markdown', url }" :download-url="url + '&download=1'" />
```

It reads text itself with `fetch`, so the route only has to send the bytes: a
route that labels everything `application/octet-stream` or `attachment` still
previews, and how a route frames a file never decides what runs. HTML pages run
in a `srcdoc` frame with no origin (`sandbox` without `allow-same-origin`) and
a Content-Security-Policy set before anything the page holds, so a page may run
its own scripts and load from https but never reach the app or send anything.
Images load straight from the URL, so it must show them inline.
Word documents (`.docx`) are drawn as pages with their fonts, pictures, tables,
headers and footers by [docx-preview](https://github.com/VolodymyrBaydalka/docxjs),
loaded only the first time one is shown. The browser reads the file (up to
`MAX_WORD_BYTES`, 25 MB; a bigger one is offered as a download without being read
to the end) and draws it in a `srcdoc` frame with no scripts, no origin and a policy
that allows only `data:` pictures and fonts from the document itself. Links keep
only web, email and in-document addresses and open in a new tab. Older `.doc`
files are offered as a download.
`useFilePreview(file)` gives the same state (renderer, text, table rows, SVG)
without the UI. Studio's file views and the storage browser both use it.

Diagrams open fitted to the panel. People zoom with the header's −, % and +
buttons (from small screens up; phones pinch), a pinch, or Ctrl/⌘ with the wheel, pan by dragging or scrolling,
double-click to zoom in, and press Fit (or `0`) to fit again. The SVG is drawn in
a frame with no scripts that takes no pointer events, so an SVG's own scripts
never run; `fitZoom`, `zoomAt` and `svgSize` in `file/zoomPan.ts` hold the maths.

## Storage browser

`StorageBrowser` is the one storage browser every db3 app shares: disks first,
drawn as drives, then the files inside one in getdom.studio's media browser,
with uploads, new folders, renames, moves, deletes, Download, and opening a
file in `FilePreview`. It knows nothing about where files live: each disk is
`{ key, name, files }`, and `files` is a `StorageFiles` (`list`, `change`,
`upload`, `url`). A disk whose `files` is null can't be opened; choosing it
selects it so the `inspector` slot can say why. Slots: `drive` (a disk at the
root), `inspector` (a selected disk), `toolbar` (inside a disk) and `empty`.
`canAdd` shows a "+ Disk" tile that emits `add`; `listed` reports each folder
read, for usage. `useStorageBrowser` holds its state and workflows (where it
is, rows, selection, preview, uploads and changes) without the UI.

`StorageScreen` is the console's Storage tab: the app's own disks through
`consoleStorageFiles(source, disk)`. db3 Cloud passes its own `StorageFiles`
for a hosted app's disks.
