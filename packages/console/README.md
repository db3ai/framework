# @db3.ai/console

Browser screens and pieces shared by db3 apps: the console screens (Database,
Storage, Flows, Agents), `AiPrompt` (the Markdown AI prompt box), and views.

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
Download address; it emits `open-view` for view links in Markdown. Studio's file
views and the storage browser both use it.

```vue
<FilePreview :file="{ name: 'plan.md', mimeType: 'text/markdown', url }" :download-url="url + '&download=1'" />
```

Each viewer reads the bytes itself with `fetch`, so the route only has to send
them: a route that labels everything `application/octet-stream` or `attachment`
still previews, and how a route frames a file never decides what runs.

### Viewers

Every file type is one viewer, in its own file under `src/views/file/viewers/`:

| Viewer | Files | How it shows them |
| --- | --- | --- |
| `markdown` | `.md`, `text/markdown` | Rendered Markdown with view links |
| `page` | `.html` | A `srcdoc` frame with no origin and a policy set before anything the page holds: its scripts run, but it never reaches the app or sends anything |
| `image` | `.png` `.jpg` `.webp` `.gif` `.avif` | Straight from the URL, so the route must send images inline |
| `diagram` | `.svg`, `.mmd` (Mermaid) | Zoom and pan, drawn in a frame with no scripts |
| `table` | `.csv`, `.tsv` | The first 1,000 rows as a table |
| `spreadsheet` | `.xlsx` | Read in a sandbox frame; each sheet a table (first 1,000 rows) with a tab |
| `word` | `.docx` | Read and drawn as pages in a sandbox frame |
| `pdf` | `.pdf` | The browser's own PDF viewer; where it has none (Android Chrome), an Open button for a new tab |
| `text` | `.txt` `.json` `.yaml` code, and any `text/*` | Plain text, the first 2 million characters |

Anything no viewer takes is offered as a download. Word, Excel and PDF files
over 25, 25 and 100 MB are offered as a download, and reading stops as soon as
the file passes that size.

`fileViewer({ name, mimeType })` returns the viewer for a file, or null. Viewers
are tried by exact file name or pattern first, then extension, then media type,
then their `test`, so a viewer for `db3.app.json` wins over the JSON text viewer.

### Adding a viewer

A viewer is a component plus what it matches. Apps and sub apps add their own
with `registerFileViewer`, for any file they understand better, such as their own
config files. A viewer added later is tried before earlier ones and the built-in
ones; the call returns a function that removes it.

```ts
import { defineAsyncComponent } from 'vue';
import { registerFileViewer } from '@db3.ai/console';

registerFileViewer({
	name: 'db3-app',
	filenames: ['db3.app.json', /^db3\..+\.json$/],
	component: defineAsyncComponent(() => import('./AppConfigViewer.vue')),
});
```

The component gets `file` (`{ name, mimeType, url }`), `downloadUrl` and
`viewIcon` props, and may emit `open-view`. `useFileRead(file, read)` reads what
it needs again whenever the file changes, cancels the read in flight, and sets
`error` or `tooLarge`; `readText(url)` and `readBytes(url, maxBytes)` are the two
reads. `FileNotice` shows Loading…, a problem or a Download card, and `DataTable`
shows rows of text cells.

```vue
<script setup lang="ts">
import { toRef } from 'vue';
import { FileNotice, readText, useFileRead, type PreviewFile } from '@db3.ai/console';

const props = defineProps<{ file: PreviewFile; downloadUrl: string }>();
const { value, error } = useFileRead(toRef(props, 'file'), async (url, signal) => JSON.parse((await readText(url, signal)).text));
</script>
```

A built-in viewer is one file in `viewers/` that exports what it matches from a
plain `<script>` block (`export const viewer = { name, extensions, types }`)
beside its `<script setup>`, plus one line in `builtInViewers.ts`.

### Sandbox frames: reading files people upload

Formats that need a library to read (Word, Excel) are read inside a sandbox
frame, never in the app's page: a frame with `sandbox="allow-scripts"` and no
`allow-same-origin` has no origin, so a crafted file, or a fault in the library
that reads it, cannot reach the app, the person's session or the network. Its
policy allows only its one script, inline styles, and `data:` pictures and fonts.

`SandboxFrame` sends the file's bytes to the frame once its script says it is
ready, and emits `done` with the frame's answer or `failed`. A frame that draws
(Word) is shown; one that only reads (Excel, with `hidden`) answers with plain
data, which the viewer treats as untrusted and keeps only what it shows (see
`excelSheets.ts`). Inside the frame, `serveSandbox(bytes => ...)` takes the bytes
and answers.

Frame scripts are `viewers/*Frame.ts`. A frame with no origin can load only one
plain script, with no module imports, so `npm run build:frames` bundles each into
`frames/<name>.js` (it runs before packing and testing), and the viewer points at
it with `new URL('../../../../frames/<name>.js', import.meta.url)`.

Word documents are drawn by [docx-preview](https://github.com/VolodymyrBaydalka/docxjs)
with their fonts, pictures, tables, headers and footers; links keep only web,
email and in-document addresses and open in a new tab. Excel workbooks are read
by [read-excel-file](https://gitlab.com/catamphetamine/read-excel-file); dates
show as dates. Old `.doc` and `.xls` files are offered as a download.

PDFs are labelled `application/pdf` whatever the route said, and shown only when
they start like a PDF, so the browser always opens them in its PDF viewer and
never as a page.

### Diagrams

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

A source that takes bigger files than the console's 50 MB says so with
`maxBytes`, and can report bytes sent through `upload`'s third argument, for
example by sending in parts with `uploadFile()` to a resumable upload route:

```ts
import { uploadFile } from '@db3.ai/app/media/upload-client';

const files: StorageFiles = {
	...consoleStorageFiles(source, 'media'),
	maxBytes: 5 * 1024 ** 3,
	upload: (path, file, onProgress) => uploadFile(`/api/apps/media/files?path=${encodeURIComponent(path)}`, file, { onProgress }),
};
```

The browser's progress bar then counts bytes across every dropped file.
