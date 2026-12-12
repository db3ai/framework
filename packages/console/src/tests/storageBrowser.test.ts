import { describe, expect, it } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import type { ConsoleStorageListing } from '@db3.ai/app/console';
import type { StorageChange, StorageDisk, StorageFiles } from '../storageView';
import { useStorageBrowser } from '../useStorageBrowser';

/** A disk held in memory that records what was asked of it. */
function memoryFiles(calls: string[]): StorageFiles {
	return {
		list: async path => { calls.push(`list ${path}`); return { disk: 'uploads', path, truncated: false, entries: path === '/' ? [{ name: 'notes.txt', type: 'file', size: 4, modifiedAt: 't1' }, { name: 'images', type: 'dir', size: null, modifiedAt: null }] : [] } satisfies ConsoleStorageListing; },
		change: async (change: StorageChange) => { calls.push(`${change.action} ${change.path}${'to' in change ? ` ${change.to}` : ''}`); },
		upload: async (path, file) => { calls.push(`upload ${path} ${file.size}`); },
		url: (path, options) => `/files${path}${options?.download ? '?download' : ''}${options?.version ? `?v=${options.version}` : ''}`,
	};
}
const settle = async () => { for (let index = 0; index < 3; index++) { await new Promise(resolve => setTimeout(resolve)); await nextTick(); } };

describe('useStorageBrowser', () => {
	it('opens a disk, previews a file, and changes files through that disk', async () => {
		const calls: string[] = [];
		const events: string[] = [];
		const disks = ref<StorageDisk[]>([{ key: 'uploads', name: 'uploads', files: memoryFiles(calls) }]);
		const scope = effectScope();
		const browser = scope.run(() => useStorageBrowser({ disks, readOnly: ref(null), canAdd: ref(false), onListed: disk => events.push(`listed ${disk.key}`), onOpened: disk => events.push(`opened ${disk?.key ?? 'root'}`) }))!;
		expect(browser.items.value.map(item => item.path)).toEqual(['/uploads']);

		browser.openDisk('uploads');
		await settle();
		expect(browser.items.value.map(item => item.path)).toEqual(['/uploads/notes.txt', '/uploads/images']);
		expect(browser.breadcrumbs.value.map(item => item.label)).toEqual(['Disks', 'uploads']);
		expect(events).toEqual(['opened uploads', 'listed uploads']);

		browser.open({ item: browser.items.value[0]! });
		expect(browser.preview.value).toEqual({ name: 'notes.txt', mimeType: 'text/plain', url: '/files/notes.txt?v=t1' });
		expect(browser.downloadUrl(browser.items.value[0]!)).toBe('/files/notes.txt?download');

		await browser.rename({ item: browser.items.value[0]!, name: 'todo.txt' });
		await browser.move({ items: [browser.items.value[0]!], target: { path: '/uploads/images' } });
		await browser.upload({ files: [{ file: new File(['hello'], 'a.txt'), relativePath: 'q3/a.txt' }], target: { path: '/uploads/images' } });
		await browser.upload({ files: [{ file: { name: 'big.bin', size: 60 * 1024 * 1024 } as File }] });
		expect(calls.filter(call => !call.startsWith('list'))).toEqual(['move /notes.txt /todo.txt', 'move /notes.txt /images/notes.txt', 'upload /images/q3/a.txt 5']);
		expect(browser.error.value).toBe('big.bin is over 50 MB and was not uploaded.');
		scope.stop();
	});

	it('takes files up to the size the disk allows and counts progress in bytes', async () => {
		const calls: string[] = [];
		const seen: Array<number | null> = [];
		const big = { name: 'hero.mov', size: 600 * 1024 * 1024 } as File;
		const files: StorageFiles = { ...memoryFiles(calls), maxBytes: 1024 ** 3, upload: async (path, file, onProgress) => { onProgress?.(file.size / 2); seen.push(browser.progress.value); calls.push(`upload ${path}`); } };
		const scope = effectScope();
		const browser = scope.run(() => useStorageBrowser({ disks: ref([{ key: 'media', name: 'media', files }]), readOnly: ref(null), canAdd: ref(false) }))!;
		browser.openDisk('media');
		await settle();
		await browser.upload({ files: [{ file: big }, { file: { name: 'huge.mov', size: 2 * 1024 ** 3 } as File }] });
		expect(calls.filter(call => call.startsWith('upload'))).toEqual(['upload /hero.mov']);
		expect(seen).toEqual([50]);
		expect(browser.error.value).toBe('huge.mov is over 1 GB and was not uploaded.');
		scope.stop();
	});

	it('selects a disk that cannot be opened instead of opening it, and turns the + Disk tile into a request', async () => {
		let added = 0;
		const disks = ref<StorageDisk[]>([{ key: 'media', name: 'media', files: null }]);
		const scope = effectScope();
		const browser = scope.run(() => useStorageBrowser({ disks, readOnly: ref('Read only'), canAdd: ref(true), onAdd: () => { added++; } }))!;
		browser.navigate({ path: '/media' });
		expect(browser.atRoot.value).toBe(true);
		expect(browser.selected.value).toEqual(['/media']);
		browser.navigate({ path: '/+disk' });
		browser.selected.value = ['/+disk'];
		await nextTick();
		expect(added).toBe(2);
		expect(browser.selected.value).toEqual([]);
		expect(browser.changeable.value).toBe(false);
		scope.stop();
	});
});
