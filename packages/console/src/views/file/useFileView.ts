import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import type { ViewRef } from '@db3.ai/app/views';

/** One version of a file: when it was stored, and the chat and run that wrote it when an agent did. */
export interface FileVersion { id: string; createdAt: string | null; conversation?: string | null; run?: string | null }

/** What a download route answers for `?about`. */
export interface FileAbout { id: string; name: string; mimeType: string; size: number; version: string; versions: FileVersion[] }

/**
 * How a version reads in the picker: its number, when it was stored, and what `describe` adds,
 * such as the chat that wrote it. The newest is also called Latest.
 *
 * @param versions - All versions, newest first.
 * @param index - The version's place in `versions`.
 * @param describe - Extra words for a version, or nothing.
 */
export function versionLabel(versions: FileVersion[], index: number, describe?: (version: FileVersion) => string | undefined): string {
	const version = versions.at(index);
	if (!version) return '';
	const number = `v${versions.length - index}`;
	const when = version.createdAt ? new Date(version.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';
	return [index === 0 ? `Latest (${number})` : number, when, describe?.(version)].filter(Boolean).join(' · ');
}

/**
 * One file in a viewer: its details and versions, and the version shown. A link to an older
 * version opens on that version; choosing Latest (an empty `version`) shows the newest.
 * {@link useFilePreview} reads what the chosen version holds.
 *
 * @param view - The open view, `file/<item>[@<version>]`.
 * @param url - The download route address of a file item or version id.
 * @param named - Told the file's name once its details load.
 */
export function useFileView(view: Ref<ViewRef>, url: (id: string) => string, named?: (name: string) => void) {
	const about = ref<FileAbout | null>(null);
	/** The version picked; empty is Latest. */
	const version = ref('');
	const error = ref('');
	let loading: AbortController | null = null;

	/** The id whose bytes are shown: the picked version, or the item itself for Latest. */
	const source = computed(() => url(version.value || view.value.id));
	/** The version shown, once the details have loaded. */
	const shown = computed(() => about.value ? about.value.versions.find(entry => entry.id === version.value) ?? about.value.versions.at(0) ?? null : null);

	/** Loads the file's details and versions. */
	async function load(): Promise<void> {
		loading?.abort();
		const controller = loading = new AbortController();
		error.value = '';
		try {
			const response = await fetch(`${url(view.value.version ?? view.value.id)}?about`, { credentials: 'same-origin', signal: controller.signal });
			if (!response.ok) throw new Error(response.status === 404 ? 'This file is no longer available.' : 'The file could not be loaded.');
			const loaded = await response.json() as FileAbout;
			if (controller.signal.aborted) return;
			about.value = loaded;
			named?.(loaded.name);
		} catch (problem) {
			if (!controller.signal.aborted) error.value = problem instanceof Error ? problem.message : 'The file could not be loaded.';
		}
	}

	watch(() => `${view.value.id}@${view.value.version ?? ''}`, () => {
		about.value = null;
		version.value = view.value.version ?? '';
		void load();
	}, { immediate: true, flush: 'sync' });
	onScopeDispose(() => loading?.abort());

	return { about, version, error, source, shown };
}
