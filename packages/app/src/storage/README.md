# @db3.ai/app/storage

## Stream failure and recovery lab

Copy `src/storage/examples/` from the installed package into `examples/` and run
`npx tsx examples/runStreamExport.ts`. The lab streams 50,000 rows, interrupts a
staged write, preserves the last successful export and removes partial bytes.
It needs only temporary local storage and removes that directory afterwards.
`tests/examples/runStreamExport.test.ts` is the consumer-copyable behavioral
check. Remote moves and HTTP disconnects need separate adapter/driver tests.

`app.storage` uses the default disk. Use `app.storage.disk(name)` to select
another. Managed file records and ULID references belong in Media.

`diskNames()` lists known names without opening disks. `defaultDiskName`
identifies the default. Register custom factories with `registerDriver`, or
bind an instance with `setDisk` to replace future lookups.

## Configure disks

```ts
import { App } from '@db3.ai/app';

const app = new App({
	storage: {
		default: 'local',
		disks: {
			local: {
				driver: 'local',
				root: 'storage/app',
			},
			agent: {
				driver: 'local',
				root: 'storage/agent',
				url: 'https://example.test/storage/agent',
			},
			spaces: {
				driver: 's3',
				bucket: 'example-assets',
				region: 'nyc3',
				endpoint: 'https://nyc3.digitaloceanspaces.com',
				url: 'https://example-assets.nyc3.digitaloceanspaces.com',
				accessKeyId: process.env.SPACES_ACCESS_KEY_ID,
				secretAccessKey: process.env.SPACES_SECRET_ACCESS_KEY,
			},
		},
	},
});
```

If no storage config is supplied, `local` is available and writes under
`storage/app` relative to the process working directory. The local driver is
backed by Flystorage's `FileStorage` and `LocalStorageAdapter`.

## Day-To-Day Usage

### Write A Text File

```ts
await app().storage.write('my/test-file.txt', 'hello i am a test file');
```

`put(...)` is an alias for `write(...)`.

### Read A Text File

`readToString(path)` decodes UTF-8 and consumes one leading BOM.
`getText(path, encoding)` accepts a Node encoding and preserves the UTF-8 BOM.

### Read A Stream

Use `read(path)` to stream. Destroy partial reads. Use `readStorageBytes` to set a byte limit.

```ts
import { readStorageBytes } from '@db3.ai/app/storage';
const bytes = await readStorageBytes(app().storage, 'my/test-file.txt', 64_000);
```

`get`, `readToBuffer` and `readToUint8Array` buffer the full file.

### Write JSON

```ts
await app().storage.write('reports/latest.json', JSON.stringify({
	status: 'ready',
}, null, '\t'), {
	mimeType: 'application/json',
});
```

### Write Bytes

```ts
await app().storage.write('images/avatar.png', imageBytes, {
	mimeType: 'image/png',
	visibility: 'private',
});
```

### Check, Delete, And Inspect Files

```ts
await app().storage.exists('my/test-file.txt');
await app().storage.missing('my/missing-file.txt');
await app().storage.size('my/test-file.txt');
await app().storage.lastModified('my/test-file.txt');
await app().storage.mimeType('images/avatar.png');
await app().storage.delete('my/test-file.txt');
```

### List Directory Contents

`list(...)` streams disk entries. Set `deep` to include descendants.

```ts
const listing = app().storage.disk('local').list('reports', {
	deep: true,
});

for await (const entry of listing) {
	console.log(entry.type, entry.path, entry.lastModified);
}
```

Call `listing.toArray()` when the full result fits in memory.

Use an empty path to list the root. Local entries omit size and time. S3 files
expose size (zero if omitted) and any provider modification time.

For local disks, `path(...)` returns the absolute filesystem path:

```ts
app().storage.path('my/test-file.txt');
```

Remote disks such as S3 do not expose local paths, so use `url(...)` when a
public URL is configured:

```ts
await app().storage.url('images/avatar.png');
```

### Use A Named Disk

```ts
await app().storage.disk('agent').write('generated-images/example.txt', 'hello agent disk');

const text = await app().storage.disk('agent').getText('generated-images/example.txt');
```

`drive(name)` is also available as an alias for `disk(name)`:

```ts
await app().storage.drive('agent').write('notes/example.txt', 'stored on the agent disk');
```

## Try It In Tinker

From the repo root, start the CLI REPL:

```sh
npm run tinker
```

An application tinker context can expose both `app` and `app()` styles. Top-level
`await` is supported, so each command waits for the storage operation to finish
before the prompt returns:

```ts
await app().storage.write('my/test-file.txt', 'hello i am a test file')
await app().storage.read('my/test-file.txt')
await app().storage.readToString('my/test-file.txt')
await app().storage.readToBuffer('my/test-file.txt')
await app().storage.readToUint8Array('my/test-file.txt')
await app().storage.exists('my/test-file.txt')
await app().storage.delete('my/test-file.txt')
```

If you prefer property access, this works too:

```ts
await app.storage.write('my/test-file.txt', 'hello from app.storage')
```

## Use The Default Disk

```ts
await app.storage.put('reports/latest.json', JSON.stringify({
	status: 'ready',
}));

const text = await app.storage.getText('reports/latest.json');
```

## Use A Named Disk

```ts
const agent = app.storage.disk('agent');

await agent.write('generated-images/example.png', imageBytes, {
	mimeType: 'image/png',
	visibility: 'private',
});

const bytes = await agent.get('generated-images/example.png');
```

## Stream Large Files

Use explicit stream methods when files should not be buffered into memory:

```ts
await app.storage.disk('agent').writeStream('uploads/source-video.mp4', requestStream, {
	mimeType: 'video/mp4',
});

const stream = await app.storage.disk('agent').readStream('uploads/source-video.mp4');
```

`read(...)` is also available and matches Flystorage's stream-returning method:

```ts
const stream = await app.storage.disk('agent').read('uploads/source-video.mp4');
```

These methods are backed by Flystorage streams, so they are the preferred API
for large uploads, exports, and future remote disks such as S3. The framework
wrapper passes stream objects through to the driver and does not buffer them
before writing or reading.

### Read part of a file

`readStream(path, { start, end })` reads only those bytes (both included), such
as the part of a video a browser seeks to. Local disks read from that place in
the file and S3 disks ask the bucket for just that range, so a seek near the end
of a large video costs no more than one near the start:

```ts
const firstKilobyte = await app.storage.disk('media').readStream('videos/hero.mp4', { start: 0, end: 1023 });
```

## Serve files to visitors (videos that seek)

`serveStorage` publishes a disk, or one folder of it, at an address. Use it for
files every visitor may see that don't belong in git, such as a website's
videos. A `Range` request is answered with `206` and only those bytes, which
browsers need to play and seek a video (Safari asks for every video this way):

```ts
import { serveStorage } from '@db3.ai/app/storage/fastify';

serveStorage(server, app.storage, { path: '/media', disk: 'media', folder: 'public' });
// <video src="/media/videos/hero.mp4"> plays the disk's public/videos/hero.mp4
```

Files are sent with their type from the name, `accept-ranges: bytes` and
`cache-control: public, max-age=3600` (`maxAgeSeconds` changes it). They are sent
as data, never as the app's pages: an uploaded HTML or SVG file can't run on the
app's origin. Paths can't leave the folder. On db3 Cloud the disk can be db3
Storage (a bucket), so a large video never sits on the server's disk.

Files that only some people may see go through a [download route](../apps/README.md#download-routes-one-way-files-go-out)
instead, which also answers `Range` requests.

## S3-Compatible Disks

Use `driver: 's3'` for AWS S3 and services that support the S3 protocol:

```ts
const storage = new Storage({
	default: 'spaces',
	disks: {
		spaces: {
			driver: 's3',
			bucket: 'example-assets',
			region: 'nyc3',
			endpoint: 'https://nyc3.digitaloceanspaces.com',
			url: 'https://example-assets.nyc3.digitaloceanspaces.com',
			accessKeyId: env.required('SPACES_ACCESS_KEY_ID'),
			secretAccessKey: env.required('SPACES_SECRET_ACCESS_KEY'),
		},
	},
});
```

`endpoint` is optional for AWS S3 and useful for providers such as DigitalOcean
Spaces, MinIO, and other S3-compatible services. Use `forcePathStyle: true`
when the provider expects path-style bucket URLs.

A public URL template such as `https://files.example.test/{uri}` expands
the encoded, prefixed key. S3 packages load when the app opens a disk.
Moves wait for copy confirmation before retiring the source. `delete(path)`
reports presence at HEAD after DELETE succeeds, even for a missing key.
A refused request throws.
[Amazon S3 CopyObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_CopyObject.html)

## Path safety

Storage resolves slash and dot aliases inside the disk root. Keys that leave
the root, reserved device names, invalid characters and trailing dots or spaces
are refused. Use `list('')` for the root directory.

## Runnable example and testing

The [storage lab](./examples/runStorage.ts) writes and reads JSON and a streamed
CSV, lists the resulting paths, checks traversal rejection and deletes a file.
It uses a real temporary local disk, removes that directory afterwards and does
not need SQL or cloud credentials. Copy the shipped example into `examples`
and run `npx tsx examples/runStorage.ts` in the consuming app.

The Storage website page includes the exact Vitest test for that copied file.
Framework contributors run `npm run test:service --workspace packages/app -- storage`.
Local behaviour is not evidence that an S3 account, bucket policy or interrupted
upload works correctly. Verify those against dedicated provider test resources.

## Local disk URLs

The local driver can build URLs only when `url` is configured:

```ts
const url = await app.storage.disk('agent').url('generated-images/example.png');
```

This method only returns the URL. Routes remain responsible for authentication,
ownership checks, headers, and response shaping.
