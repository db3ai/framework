# @db3.ai/app/media

Storage owns bytes and disk paths. Media owns durable file IDs, library
scopes and browser placements.

Per process: 2 active/32 waiting renders. Excess misses fail
`image_render_capacity` (HTTP metadata 503); cache hits work. Apps bound widths/rates.
`npm test -w @db3.ai/app -- src/media/tests`.

## Tables

`media_libraries` is the ownership and configuration boundary. It stores an
app scope and optional `default_disk` and `path_prefix`. `media_files` holds
managed files. `media_items` holds roots, directories and file placements.
`items(library)` lists the authorized tree. `attachFile` checks the file's
library before creating folders.

## Scoped Libraries

The application authorizes a scope before resolving its library.

```ts
const library = await app.media.libraryFor({
	scopeType: 'app.website',
	scopeId: website.id,
	key: 'default',
	name: 'Website media',
	pathPrefix: `websites/${website.id}/media`,
});
```

`scope_type`, `scope_id` and `library_key` identify a library. Concurrent
creators reuse its root and folders with their original metadata.

## Managed Files Without Browser Items

Use `storeFile()` when a file should be managed, loaded by ULID, and scoped to a
library, but should not appear in the media browser.

```ts
const file = await app.media.storeFile({
	library,
	contents: Buffer.from('private export'),
	name: 'export.txt',
	mimeType: 'text/plain',
	source: 'export',
	meta: {
		jobId: job.id,
	},
});

const bytes = await app.media.readFile(file.id);
```

This creates a `media_files` row only.

## Browser-Visible Files

Use `storeVisibleFile()` when a file should also appear in the browser tree.

```ts
const stored = await app.media.storeVisibleFile({
	library,
	contents: imageBytes,
	name: 'hero-preview.png',
	mimeType: 'image/png',
	source: 'generated-image',
	folderPath: '/Generated images',
	meta: {
		model: 'gpt-image-2',
		prompt,
	},
});

stored.file.id;
stored.item.path;
```

The write creates a managed file, its browser item and any missing folders.
Within a library, duplicate display names get numbered paths such as
`moon-2.png` while the original filename and file ID stay fixed.

## Streaming Completed Uploads

Trusted HTTP adapters can stream an assembled file into managed media.

```ts
import { createReadStream } from 'node:fs';

const stored = await app.media.storeVisibleFileStream({
	library,
	stream: createReadStream(temporaryPath),
	size: upload.size,
	name: upload.name,
	mimeType: upload.mimeType,
	source: 'upload',
	folderPath: '/Campaigns',
});
```

Use `storeFileStream()` to omit browser placement. Supply a trusted size or let
the disk measure the completed object before saving its row.

## Uploads

`storeUpload()` is the one way an untrusted file enters media. App routes reach it
through an [upload route](../apps/README.md#upload-routes-one-way-files-come-in);
call it directly only from another adapter that has already signed the sender in:

```ts
import { DOCUMENT_UPLOAD_TYPES, IMAGE_UPLOAD_TYPES } from '@db3.ai/app/media';

const stored = await app.media.storeUpload({
	library,
	stream: request.raw,
	name: 'Quote.pdf',
	types: [...IMAGE_UPLOAD_TYPES, ...DOCUMENT_UPLOAD_TYPES],
	maxBytes: 20 * 1024 * 1024,
	folderPath: '/Attachments',
});
```

The file streams to storage; no more than one chunk is held in memory. It is
refused with `MediaUploadError`, whose message is written for the sender, when:

- its extension is not one of `types` (`MEDIA_UPLOAD_TYPES` lists every kind:
  PNG, JPEG, WebP, GIF, PDF, Word `.docx`/`.doc`, Excel `.xlsx`/`.xls`, CSV, TSV,
  Markdown, plain text, and videos: MP4, QuickTime `.mov` and WebM),
- its first bytes are not that kind's (a renamed file is caught before anything
  is written),
- it passes `maxBytes`,
- a text file is not UTF-8 or holds a NUL byte, or
- an image cannot be decoded.

The stored MIME type comes from the kind, never from the sender. Images are
reconstructed: Sharp fully decodes the input within its pixel and timeout limits,
applies orientation, strips metadata and trailing bytes, and writes a new image
in the same format. A refused or failed upload leaves no row and no partial file.
`mediaUploadAccept(types)` gives the matching `accept` list for a file picker; it
is also exported from `@db3.ai/app/media/upload-types`, which browser code can import.

For an already admitted raster stream, `storeReconstructedVisibleImageStream`
returns the managed file and its numbered browser item. It uses the authorized
library's folder tree. A refused placement removes the staged managed file and
its generated object. An explicit object path remains under the caller's control.

## Spreadsheet rows

`readRows()` reads any rows of a stored CSV, TSV or Excel `.xlsx` file:

```ts
const page = await app.media.readRows(file, { sheet: 'Sales', from: 2001, count: 200 });
// { sheets: ['Sales', 'Costs'], sheet: 'Sales', rows: [{ row: 2001, cells: ['Ada', '3'] }, …], more: true }
```

Row numbers count from 1, as spreadsheets do. CSV and TSV are read as a stream
and reading stops once the rows are found. A workbook is copied to a temporary
file, because a zip is read from its end, then the sheet is streamed only up to
the rows asked for and the shared strings only to pick out the ones they use.
The ZIP reader loads on the first workbook read. CSV and TSV use Node streams.
Excel dates come back as day numbers and formulas as their saved results. Old
`.xls` workbooks are not read this way.

## Pictures in Word documents

`documentImages()` takes the pictures out of a stored Word `.docx`, in the order
they appear in its body, each with its alt text and the text just before and
after it:

```ts
const { images, skipped } = await app.media.documentImages(wordFile);
// images: [{ file: MediaFile, alt: 'Old kitchen', before: '…the current kitchen:', after: 'Proposed layout below…' }, …]
// skipped: ['image3.emf (a type the AI cannot read)']
```

Each picture becomes a media file of its own in the document's library
(`source` `document-image`, `meta.document` the document's id), so it can be
shown, attached to a folder or used anywhere a media id goes. They are taken out
the first time and remembered in the document's `meta.documentImages`; later
calls read them back, and deleting the document deletes them. The document is
copied to a temporary file and each picture streamed from it to storage, so
nothing is loaded whole.

PNG, JPEG, GIF and WebP are taken, up to 20 per document and 20 MB each. Others,
such as EMF charts, are named in `skipped`. Pictures in headers and footers,
such as logos, are left out, and a picture used twice is taken once. Other file
types have none. [importWordPictures.ts](./examples/importWordPictures.ts) puts a
document's pictures into a media folder.

## Loading Files

The file ULID is the durable reference. Folder paths can change without
changing the file id.

```ts
const file = await app.media.file(fileId);
const bytes = file ? await app.media.readFile(file) : null;
const stream = file ? await app.media.readFileStream(file) : null;
```

Routes remain responsible for authentication, authorization, headers, and
response shaping. The media package only knows the library scope, not whether a
given user can access that scope.

## Deleting Files

Use `deleteFile()` after the application has applied its own ownership and usage
policy:

```ts
await app.media.deleteFile(file);
```

The manager removes disposable responsive-image variants, deletes the durable
source bytes, and then deletes the `media_files` row. Database foreign keys
remove every browser placement that points at the file. Application references
such as article content remain app-owned and must be checked before calling this
framework method.

## Versions

A browser file can keep every version. `storeVersion()` streams new bytes into
a new managed file and points the item at it; the item's id and path stay the
same, so a link to the item always shows the latest version and a link to a
version's own file id keeps showing that version.

```ts
const { file } = await app.media.storeVersion({ item, stream: Readable.from([markdown]) });
const versions = await app.media.versions(item); // newest first
await app.media.deleteItem(item); // every version and its bytes
```

Each version records its item in `media_files.item_id` (a plain id, not a
foreign key, because `media_items` already links to the file). Name, type and
source default to the current version's. Two writers at once both store a
version and the later one is current. Delete a versioned file with
`deleteItem()`; `deleteFile()` on its current version would leave the older
versions behind.

Use `storeItemVersion({ library, path, stream, mimeType })` and
`deleteVersionedItem(library, itemId)` for exact paths that web and worker
processes share. Run the generated media schema migration before the new
application starts. Retirement commits before storage cleanup. If deletion
fails, retry with the original item ID. A writer can reuse the released path
and receives its own item ID. Call `deleteVersionedItem` outside an app-owned
SQL transaction.

## Visibility And Public Delivery

Files default to private. Public writes request public-read permissions from
the disk. For public delivery, resolve the file by ID and check its library,
source and stored visibility before streaming. Require scoped access for
private downloads.

## Responsive Image Variants

The `media/image` module translates an allowlisted URL query into a framework
image command, renders cache misses through an `ImageProcessor`, and stores the
result on a configured disposable storage disk.

```ts
import { imageVariantOptionsFromSearchParams } from '@db3.ai/app/media';

const widthOptions = imageVariantOptionsFromSearchParams(requestUrl.searchParams);
const options = requestUrl.pathname.endsWith('.webp')
	? widthOptions ?? {}
	: widthOptions;

if (options) {
	const image = await app.media.renderImage(file, options);

	reply
		.header('content-type', image.mimeType)
		.send(image.stream);
}
```

The request contract supports width while preserving aspect ratio:

```text
/api/media/images/<media-file-ulid>.webp?w=640
```

To compress an image at its original dimensions, request WebP without a width:

```text
/api/media/images/<media-file-ulid>.webp
```

An article can use that full-size compressed image as its fallback while
letting the browser select a smaller cached width:

```html
<img
	src="/api/media/images/<media-file-ulid>.webp"
	srcset="
		/api/media/images/<media-file-ulid>.webp?w=480 480w,
		/api/media/images/<media-file-ulid>.webp?w=960 960w,
		/api/media/images/<media-file-ulid>.webp?w=1440 1440w
	"
	sizes="(max-width: 48rem) 100vw, 48rem"
	width="1536"
	height="1024"
	loading="lazy"
	decoding="async"
	alt="Useful description of the image"
/>
```

JPEG, PNG, WebP, and AVIF sources produce quality-controlled WebP variants,
apply EXIF orientation, and never enlarge the original. The source URL without
any transform query remains untouched. SVG and GIF files pass through unchanged
because SVG is already responsive and GIF animation must be preserved.

Generated variants are streamed from durable source storage through the
processor and into disposable cache storage without buffering the complete
source or result in JavaScript memory. Cache paths are versioned and keyed by
the immutable managed-file ULID:

```text
image-cache/v1/<file-ulid>/w-640.webp
image-cache/v1/<file-ulid>/original.webp
```

Configure the cache disk and prefix under `config.media`. Omitting `cacheDisk`
keeps the cache on the source disk, while applications with a disposable disk
can isolate every generated variant:

```ts
const media = {
	images: {
		cacheDisk: 'tmp',
		cachePrefix: 'image-cache',
	},
};
```

Deleting the cache directory never removes originals. A later request
regenerates the missing variant using the managed source file.
Failed renders stop both streams and finish pending storage writes before
removing partial cache files and returning the error.

The default `SharpImageProcessor` uses Sharp/libvips. It is isolated behind the
`ImageProcessor` contract so another engine, such as an ImageMagick adapter, can
replace it without changing request parsing, cache identity, media ownership, or
storage.

Safety bounds currently include:

- widths from 1 through 4096 pixels
- a 40-megapixel decoded input limit
- a 20-second processing timeout
- at most two active cache-generating renders per application process
- coalescing concurrent requests for the same variant into one render

Canonical upload reconstruction uses the same 40-megapixel and 20-second
processor bounds. Animated GIF and WebP inputs decode and reconstruct every
frame within the total pixel limit.

Unknown query parameters never become processor commands. Apps remain
responsible for resolving the media ULID and applying authorization before
calling the framework renderer.

## Installation

For an application, add the three models through committed migrations. The
`install` call below is appropriate only for a disposable lab or explicit local
schema setup, not request handling or production server startup.

Install the models alongside your app models:

```ts
import { MediaFile, MediaItem, MediaLibrary } from '@db3.ai/app/media';

await app.db.install(
	MediaLibrary,
	MediaFile,
	MediaItem,
);
```

When using `App`, the media manager is available as:

```ts
await app.media.storeFile(...);
```

## Runnable example and testing

For an authenticated route, copy the Media examples and install `fastify@5`.
Run `npx tsx examples/runPrivateFiles.ts` with the same disposable SQL settings.
It exercises a 64 KiB bounded text upload, owner-scoped streamed download,
private response headers, cross-user rejection, invalid input without writes,
deletion and retry. The exact consumer test is
`tests/examples/runPrivateFiles.test.ts`. Bearer tokens stay inside the lab;
deployment needs HTTPS and the application's session/issuance policy. This is
not a resumable upload, arbitrary-file validator or public publishing endpoint.

The [project media lab](./examples/runProjectMedia.ts) streams a private project
file, creates browser placements, handles duplicate names, scopes a read to the
authorized library and checks byte/placement cleanup on deletion. Copy it into
`examples` and run `npx tsx examples/runProjectMedia.ts` with a dedicated SQL
test account allowed to create/drop `db3_app_test_*` databases.

The lab removes its database and temporary local disk in `finally`. The website
includes the exact consumer-copyable test. Image reconstruction and variant
caching have separate service tests; this text-file workflow does not exercise
them. Framework contributors run
`npm run test:service --workspace packages/app -- media`.
