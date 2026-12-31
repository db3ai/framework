import { computed, ref, watch, type Ref } from 'vue';
import type { ConsoleStorageListing } from '@db3.ai/app/console';
import { joinPath, MAX_FILE_BYTES, mimeType, newFolderName, parentPath, storageItems, type StorageChange, type StorageDisk, type StorageItem } from './storageView';

/** What the storage browser is shown and who hears what it does. */
export interface StorageBrowserOptions {
	disks: Ref<StorageDisk[]>;
	/** Why files can't be changed, or nothing when they can. */
	readOnly: Ref<string | null | undefined>;
	/** Adds a "+ Disk" tile after the drives. */
	canAdd: Ref<boolean | undefined>;
	/** The "+ Disk" tile was chosen. */
	onAdd?: () => void;
	/** A folder was read, so a caller can keep a disk's usage up to date. */
	onListed?: (disk: StorageDisk, listing: ConsoleStorageListing) => void;
	/** The browser moved to a disk, or back to the disk list (null). */
	onOpened?: (disk: StorageDisk | null) => void;
}

/**
 * The storage browser's state and workflows, without the UI: where it is, the rows and
 * breadcrumbs getdom.studio's media browser shows, selection, the file being previewed, and
 * reading, uploading, moving, renaming and deleting through each disk's own `StorageFiles`.
 * Paths start with the disk's key, such as `/uploads/reports/q3.pdf`.
 *
 * @param options - The disks, and what to tell the caller.
 */
export function useStorageBrowser({ disks, readOnly, canAdd, onAdd, onListed, onOpened }: StorageBrowserOptions) {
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
	const disk = computed(() => disks.value.find(item => item.key === split(path.value).key) ?? null);
	const files = computed(() => disk.value?.files ?? null);
	const inner = computed(() => split(path.value).inner);
	const changeable = computed(() => !atRoot.value && !readOnly.value);
	const diskOf = (item: StorageItem) => disks.value.find(entry => `/${entry.key}` === item.path) ?? null;
	const items = computed<StorageItem[]>(() => {
		if (atRoot.value) return [
			...disks.value.map(item => ({ ulid: `/${item.key}`, type: 'dir' as const, path: `/${item.key}`, name: item.name, file: null })),
			...canAdd.value ? [{ ulid: ADD_KEY, type: 'dir' as const, path: ADD_KEY, name: 'Add storage', file: null }] : [],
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
			onListed?.(shown, listing.value);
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
		let problem = '';
		try { await work(); } catch (cause) { problem = message(cause, 'That did not work.'); }
		await load();
		// Reading the folder again clears old errors; this change's own problem stays shown.
		if (problem) error.value = problem;
	}
	
	/** Changes files on the open disk; only called inside one. */
	function changeStorage(input: StorageChange) {
		if (!files.value) throw new Error('Open a disk first.');
		return files.value.change(input);
	}
	
	/** Opens a folder, a disk, or the disk list. A disk that can't be opened is selected instead, so its inspector says why. */
	function navigate(event: { path: string }) {
		const next = event.path || '/';
		if (next === ADD_KEY) { selected.value = []; onAdd?.(); return; }
		const target = disks.value.find(item => item.key === split(next).key);
		if (next !== '/' && target && !target.files) { selected.value = [`/${target.key}`]; return; }
		path.value = next;
		selected.value = [];
		confirming.value = false;
		previewing.value = null;
		error.value = '';
		onOpened?.(atRoot.value ? null : disk.value);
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
	
	/** A size limit as people read it, such as 50 MB or 5 GB. */
	function sizeText(bytes: number) {
		return bytes >= 1024 ** 3 ? `${Math.round(bytes / 1024 ** 3)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
	}

	/** Uploads files one at a time into the folder they were dropped on, keeping dropped folders' structure; progress counts bytes. */
	async function upload(event: { files: Array<{ file: File; relativePath?: string; name?: string }>; target?: { path: string } | null; path?: string }) {
		const source = files.value;
		if (!source) return;
		const limit = source.maxBytes ?? MAX_FILE_BYTES;
		const large = event.files.filter(item => item.file.size > limit);
		const accepted = event.files.filter(item => !large.includes(item));
		const folder = split(event.target?.path ?? event.path ?? path.value).inner;
		const total = accepted.reduce((sum, item) => sum + item.file.size, 0) || 1;
		let done = 0;
		progress.value = 0;
		await change(async () => {
			for (const item of accepted) {
				await source.upload(joinPath(folder, item.relativePath || item.name || item.file.name), item.file, sent => progress.value = Math.round((done + sent) / total * 100));
				done += item.file.size;
				progress.value = Math.round(done / total * 100);
			}
			if (large.length) throw new Error(`${large.map(item => item.file.name).join(', ')} ${large.length === 1 ? 'is' : 'are'} over ${sizeText(limit)} and ${large.length === 1 ? 'was' : 'were'} not uploaded.`);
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
	watch(selected, keys => { if (keys.includes(ADD_KEY)) { selected.value = keys.filter(key => key !== ADD_KEY); onAdd?.(); } });

	/** Opens one disk directly, as a card does when there is only one. */
	function openDisk(key: string) { navigate({ path: `/${key}` }); }

	// A disk leaving the list, or one that can no longer be opened, returns to the disk list.
	watch(() => disks.value.map(item => `${item.key}:${Boolean(item.files)}`).join(','), () => {
		if (!atRoot.value && !files.value) { path.value = '/'; previewing.value = null; onOpened?.(null); }
		void load();
	}, { immediate: true });

	return {
		path, loading, error, selected, mode, progress, confirming, previewing, atRoot, disk, changeable, items, breadcrumbs, chosen, chosenFiles, preview,
		diskOf, downloadUrl, load, navigate, openDisk, createFolder, rename, move, upload, download, remove, open,
	};
}
