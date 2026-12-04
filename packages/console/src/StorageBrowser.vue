<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { DomMediaBrowser } from '@getdom/studio/vue';
import type { ConsoleStorageListing } from '@db3.ai/app/console';
import FilePreview from './views/file/FilePreview.vue';
import { joinPath, MAX_FILE_BYTES, mimeType, newFolderName, parentPath, storageItems, type StorageChange, type StorageDisk, type StorageItem } from './storageView';

/**
 * Storage the way Finder shows it: the disks first, drawn as drives, then the files inside one
 * disk in getdom.studio's media browser. Opening a file previews it; Download saves it. Each
 * disk's root path segment is its key, such as `/uploads/reports`. Where the files live is the
 * caller's: every disk brings its own {@link StorageFiles}, so the console and db3 Cloud share
 * this one browser.
 *
 * Slots: `drive` draws a disk at the root, `inspector` describes a selected disk, `toolbar`
 * adds to the toolbar inside a disk, and `empty` says why there are no disks.
 */
const props = defineProps<{
	disks: StorageDisk[];
	/** Why files can't be changed, or nothing when they can. */
	readOnly?: string | null;
	/** Shows a "+ Disk" tile after the drives that asks to add storage. */
	canAdd?: boolean;
	/** Fills its container edge to edge with no frame. */
	flush?: boolean;
}>();
const emit = defineEmits<{
	add: [];
	/** A folder was read, so a caller can keep a disk's usage up to date. */
	listed: [disk: StorageDisk, listing: ConsoleStorageListing];
	/** The browser moved to a disk, or back to the disk list (null). */
	opened: [disk: StorageDisk | null];
}>();
defineSlots<{
	drive?(props: { disk: StorageDisk }): unknown;
	inspector?(props: { disk: StorageDisk }): unknown;
	toolbar?(props: { disk: StorageDisk }): unknown;
	empty?(): unknown;
}>();

/** The dotted "+ Disk" tile after the drives; choosing it asks to add storage. */
const ADD_KEY = '/+disk';

const path = ref('/');
const listing = ref<ConsoleStorageListing | null>(null);
const loading = ref(false);
const error = ref('');
const selected = ref<string[]>([]);
const mode = ref<'grid' | 'list'>('grid');
const progress = ref<number | null>(null);
const confirming = ref(false);
/** The file being previewed. */
const previewing = ref<StorageItem | null>(null);

/** Splits `/<disk key>/inner/path` into the disk key and the path inside it. */
function split(value: string) {
	const [key = '', ...rest] = value.split('/').filter(Boolean);
	return { key, inner: `/${rest.join('/')}` };
}

const atRoot = computed(() => path.value === '/');
const disk = computed(() => props.disks.find(item => item.key === split(path.value).key) ?? null);
const files = computed(() => disk.value?.files ?? null);
const inner = computed(() => split(path.value).inner);
const changeable = computed(() => !atRoot.value && !props.readOnly);
const diskOf = (item: StorageItem) => props.disks.find(entry => `/${entry.key}` === item.path) ?? null;
const items = computed<StorageItem[]>(() => {
	if (atRoot.value) return [
		...props.disks.map(item => ({ ulid: `/${item.key}`, type: 'dir' as const, path: `/${item.key}`, name: item.name, file: null })),
		...props.canAdd ? [{ ulid: ADD_KEY, type: 'dir' as const, path: ADD_KEY, name: 'Add storage', file: null }] : [],
	];
	const source = files.value;
	if (!listing.value || !source || !disk.value) return [];
	const prefix = `/${disk.value.key}`;
	return storageItems(listing.value, (at, version) => source.url(at, { version })).map(item => ({ ...item, ulid: `${prefix}${item.path}`, path: `${prefix}${item.path}` }));
});
const breadcrumbs = computed(() => {
	const trail = [{ label: 'Disks', path: '/' }];
	if (!disk.value) return trail;
	let at = `/${disk.value.key}`;
	trail.push({ label: disk.value.name, path: at });
	for (const part of inner.value.split('/').filter(Boolean)) { at = `${at}/${part}`; trail.push({ label: part, path: at }); }
	return trail;
});
const chosen = computed(() => items.value.filter(item => selected.value.includes(item.ulid)));
const chosenFiles = computed(() => chosen.value.filter(item => item.type === 'file'));
const preview = computed(() => previewing.value && files.value ? { name: previewing.value.name, mimeType: mimeType(previewing.value.name), url: files.value.url(split(previewing.value.path).inner, { version: previewing.value.file?.updatedAt }) } : null);
const message = (cause: unknown, fallback: string) => cause instanceof Error ? cause.message : fallback;
const downloadUrl = (item: StorageItem) => files.value?.url(split(item.path).inner, { download: true }) ?? '';

/** Reads the open folder. */
async function load() {
	const shown = disk.value;
	if (atRoot.value || !shown?.files) { listing.value = null; return; }
	loading.value = true;
	try {
		listing.value = await shown.files.list(inner.value);
		emit('listed', shown, listing.value);
		error.value = '';
		selected.value = selected.value.filter(key => items.value.some(item => item.ulid === key));
	} catch (cause) {
		error.value = message(cause, 'Could not read storage.');
	} finally {
		loading.value = false;
	}
}

/** Runs a change, then shows the folder again; a failure is shown above the browser. */
async function change(work: () => Promise<unknown>) {
	try { await work(); error.value = ''; } catch (cause) { error.value = message(cause, 'That did not work.'); }
	await load();
}

/** Changes files on the open disk; only called inside one. */
function changeStorage(input: StorageChange) {
	if (!files.value) throw new Error('Open a disk first.');
	return files.value.change(input);
}

/** Opens a folder, a disk, or the disk list. A disk that can't be opened is selected instead, so its inspector says why. */
function navigate(event: { path: string }) {
	const next = event.path || '/';
	if (next === ADD_KEY) { selected.value = []; emit('add'); return; }
	const target = props.disks.find(item => item.key === split(next).key);
	if (next !== '/' && target && !target.files) { selected.value = [`/${target.key}`]; return; }
	path.value = next;
	selected.value = [];
	confirming.value = false;
	previewing.value = null;
	error.value = '';
	emit('opened', atRoot.value ? null : disk.value);
	void load();
}

async function createFolder() {
	const name = newFolderName(listing.value?.entries.map(entry => entry.name) ?? []);
	await change(() => changeStorage({ action: 'mkdir', path: joinPath(inner.value, name) }));
	selected.value = [`/${split(path.value).key}${joinPath(inner.value, name)}`];
}

async function rename(event: { item: StorageItem; name: string }) {
	const name = event.name.trim();
	if (!name || name === event.item.name) return;
	if (name.includes('/')) { error.value = 'Names cannot contain a slash.'; return; }
	const from = split(event.item.path).inner;
	await change(() => changeStorage({ action: 'move', path: from, to: joinPath(parentPath(from), name) }));
}

async function move(event: { items: StorageItem[]; target: { path: string } }) {
	const into = split(event.target.path).inner;
	await change(async () => {
		for (const item of event.items) {
			const from = split(item.path).inner;
			const to = joinPath(into, item.name);
			if (to !== from) await changeStorage({ action: 'move', path: from, to });
		}
	});
}

/** Uploads files one at a time into the folder they were dropped on, keeping dropped folders' structure. */
async function upload(event: { files: Array<{ file: File; relativePath?: string; name?: string }>; target?: { path: string } | null; path?: string }) {
	const large = event.files.filter(item => item.file.size > MAX_FILE_BYTES);
	const accepted = event.files.filter(item => !large.includes(item));
	const folder = split(event.target?.path ?? event.path ?? path.value).inner;
	const source = files.value;
	if (!source) return;
	progress.value = 0;
	await change(async () => {
		for (const [index, item] of accepted.entries()) {
			await source.upload(joinPath(folder, item.relativePath || item.name || item.file.name), item.file);
			progress.value = Math.round((index + 1) / accepted.length * 100);
		}
		if (large.length) throw new Error(`${large.map(item => item.file.name).join(', ')} ${large.length === 1 ? 'is' : 'are'} over 50 MB and ${large.length === 1 ? 'was' : 'were'} not uploaded.`);
	});
	progress.value = null;
}

/** Downloads the selected files through the browser's own download. */
function download() {
	for (const item of chosenFiles.value) {
		const link = document.createElement('a');
		link.href = downloadUrl(item);
		link.download = item.name;
		link.click();
	}
}

async function remove() {
	confirming.value = false;
	const paths = chosen.value.map(item => split(item.path).inner);
	await change(async () => { for (const item of paths) await changeStorage({ action: 'delete', path: item }); });
	selected.value = [];
}

/** Opening a file previews it; folders are handled by navigate. */
function open(event: { item: StorageItem }) {
	if (event.item.type !== 'file') return;
	selected.value = [event.item.ulid];
	previewing.value = event.item;
}

// Choosing the "+ Disk" tile is a request to add storage, never a selection.
watch(selected, keys => { if (keys.includes(ADD_KEY)) { selected.value = keys.filter(key => key !== ADD_KEY); emit('add'); } });

/** Opens one disk directly, as a card does when there is only one. */
function openDisk(key: string) { navigate({ path: `/${key}` }); }
defineExpose({ openDisk, reload: load });

// A disk leaving the list, or one that can no longer be opened, returns to the disk list.
watch(() => props.disks.map(item => `${item.key}:${Boolean(item.files)}`).join(','), () => {
	if (!atRoot.value && !files.value) { path.value = '/'; previewing.value = null; emit('opened', null); }
	void load();
}, { immediate: true });
</script>

<template>
	<section class="relative bg-canvas text-canvas-fg" :class="flush ? 'flex h-full min-h-0 flex-col' : 'space-y-3'" data-storage-browser>
		<p v-if="readOnly" class="rounded-lg bg-muted p-3 text-sm text-muted-fg" :class="flush && 'mx-4 mt-4'" data-storage-read-only>{{ readOnly }}</p>
		<p v-if="error" role="alert" class="rounded-lg bg-destructive/10 p-3 text-sm text-destructive" :class="flush && 'm-4'" data-storage-error>{{ error }}</p>
		<div v-if="!disks.length && canAdd" :class="flush ? 'p-4 lg:p-6' : ''" data-storage-empty>
			<button type="button" class="flex h-48 w-52 flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-input text-muted-fg hover:border-ring hover:bg-muted/60 hover:text-canvas-fg" data-storage-add-tile @click="emit('add')">
				<span class="text-3xl leading-none" aria-hidden="true">+</span>
				<span class="text-sm font-semibold">Disk</span>
				<span class="px-4 text-center text-xs text-muted-fg"><slot name="empty">No storage yet. Add a disk for uploads.</slot></span>
			</button>
		</div>
		<p v-else-if="!disks.length" class="rounded-xl border border-dashed border-input p-6 text-center text-sm text-muted-fg" :class="flush && 'm-4'" data-storage-empty><slot name="empty">This app has no storage disks.</slot></p>
		<div v-else class="overflow-hidden bg-canvas" :class="flush ? 'min-h-0 flex-1' : 'rounded-xl border border-border'">
			<DomMediaBrowser
				:class="[flush && 'flex h-full flex-col !rounded-none !border-0 !shadow-none [&>div.grid]:flex-1 [&_header_h3]:sr-only', atRoot && '[&_article_div.mt-3>div.mt-1]:hidden']"
				v-model:selected-keys="selected"
				v-model:mode="mode"
				title="Files"
				:items="items"
				:breadcrumbs="breadcrumbs"
				:current-path="path"
				:loading="loading"
				:inspector="atRoot && Boolean($slots.inspector)"
				:can-upload="changeable"
				:can-create-folder="changeable"
				:can-rename="changeable"
				:can-move="changeable"
				:upload-progress="progress"
				:empty-text="atRoot ? 'No disks yet.' : 'This folder is empty. Drop files here or use Upload files.'"
				@navigate="navigate"
				@create-folder="createFolder"
				@rename="rename"
				@move="move"
				@upload="upload"
				@open="open"
			>
				<template v-if="atRoot" #item="{ item }">
					<div v-if="!diskOf(item)" class="flex min-h-32 flex-1 flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed border-input text-muted-fg hover:border-ring hover:text-canvas-fg" data-storage-add-tile>
						<span class="text-3xl leading-none" aria-hidden="true">+</span>
						<span class="text-sm font-semibold">Disk</span>
					</div>
					<div v-else class="flex min-h-32 flex-1 flex-col items-center justify-center gap-2 rounded-lg bg-muted/60 px-2" :class="{ 'opacity-60': !diskOf(item)!.files }" :data-storage-drive="diskOf(item)!.name" :data-storage-drive-key="diskOf(item)!.key">
						<slot name="drive" :disk="diskOf(item)!">
							<svg viewBox="0 0 96 64" class="h-14 w-20 text-muted-fg" fill="none" aria-hidden="true">
								<rect x="8" y="14" width="80" height="38" rx="8" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-width="2.4" />
								<path d="M20 33h34" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" opacity="0.45" />
								<circle cx="74" cy="33" r="3.5" style="fill: var(--success)" />
							</svg>
						</slot>
					</div>
				</template>
				<template v-if="atRoot && $slots.inspector" #inspector="{ item }">
					<slot v-if="diskOf(item)" name="inspector" :disk="diskOf(item)!" />
				</template>
				<template #toolbar>
					<template v-if="!atRoot">
						<button v-if="changeable" type="button" class="min-h-8 rounded-lg border border-border bg-canvas px-3 text-sm font-medium hover:bg-muted" @click="createFolder">New folder</button>
						<button type="button" class="min-h-8 rounded-lg border border-border bg-canvas px-3 text-sm font-medium hover:bg-muted disabled:opacity-40" :disabled="!chosenFiles.length" @click="download">Download</button>
						<template v-if="changeable && confirming">
							<button type="button" class="min-h-8 rounded-lg bg-destructive px-3 text-sm font-medium text-destructive-fg" data-storage-confirm @click="remove">Delete {{ chosen.length === 1 ? chosen[0]!.name : `${chosen.length} items` }}</button>
							<button type="button" class="min-h-8 rounded-lg border border-border bg-canvas px-3 text-sm font-medium hover:bg-muted" @click="confirming = false">Cancel</button>
						</template>
						<button v-else-if="changeable" type="button" class="min-h-8 rounded-lg border border-border bg-canvas px-3 text-sm font-medium hover:bg-muted disabled:opacity-40" :disabled="!chosen.length" @click="confirming = true">Delete</button>
						<slot v-if="disk" name="toolbar" :disk="disk" />
					</template>
					<div class="hidden rounded-lg bg-muted p-0.5 sm:flex" role="group" aria-label="Layout">
						<button type="button" class="min-h-7 rounded-md px-2 text-xs" :class="mode === 'grid' ? 'bg-canvas font-medium shadow-sm' : 'text-muted-fg'" :aria-pressed="mode === 'grid'" @click="mode = 'grid'">Grid</button>
						<button type="button" class="min-h-7 rounded-md px-2 text-xs" :class="mode === 'list' ? 'bg-canvas font-medium shadow-sm' : 'text-muted-fg'" :aria-pressed="mode === 'list'" @click="mode = 'list'">List</button>
					</div>
				</template>
			</DomMediaBrowser>
		</div>
		<section v-if="previewing && preview" class="absolute inset-0 z-10 flex min-h-0 flex-col bg-canvas" :aria-label="previewing.name" data-storage-preview @keydown.esc="previewing = null">
			<header class="flex min-h-11 items-center gap-2 border-b border-border px-3 py-1.5">
				<strong class="min-w-0 truncate text-sm font-semibold">{{ previewing.name }}</strong>
				<a class="ml-auto inline-flex min-h-8 items-center rounded-lg border border-border bg-canvas px-3 text-sm font-medium hover:bg-muted" :href="downloadUrl(previewing)" :download="previewing.name">Download</a>
				<button type="button" class="grid size-8 shrink-0 place-items-center rounded-lg text-muted-fg hover:bg-muted" aria-label="Close" title="Close" @click="previewing = null">✕</button>
			</header>
			<FilePreview :file="preview" :download-url="downloadUrl(previewing)" />
		</section>
	</section>
</template>
