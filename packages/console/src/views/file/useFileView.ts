import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import type { ViewRef } from '@db3.ai/app/views';
import { csvRows } from './csvRows';
import { fileRenderer } from './fileRenderer';
import { mermaidSvg } from './mermaidSvg';
import { readText } from './readText';

/** What a download route answers for `?about`. */
export interface FileAbout { id: string; name: string; mimeType: string; size: number; version: string; versions: { id: string; createdAt: string | null }[] }

/**
 * One file in a viewer: its details and versions, the version shown, and the text or diagram
 * its renderer needs. A link to an older version opens on that version; choosing Latest (an
 * empty `version`) shows the newest. A newer view or version cancels the read in flight.
 *
 * @param view - The open view, `file/<item>[@<version>]`.
 * @param url - The download route address of a file item or version id.
 * @param named - Told the file's name once its details load.
 */
export function useFileView(view: Ref<ViewRef>, url: (id: string) => string, named?: (name: string) => void) {
	const about = ref<FileAbout | null>(null);
	/** The version picked; empty is Latest. */
	const version = ref('');
	const text = ref('');
	const truncated = ref(false);
	const svg = ref('');
	const error = ref('');
	let loading: AbortController | null = null;

	const renderer = computed(() => about.value ? fileRenderer(about.value.mimeType) : null);
	/** The id whose bytes are shown: the picked version, or the item itself for Latest. */
	const source = computed(() => url(version.value || view.value.id));
	const rows = computed(() => renderer.value === 'table' ? csvRows(text.value, 1000, about.value?.mimeType === 'text/tab-separated-values' ? '\t' : ',') : []);

	/** Loads the file's details, then the text its renderer needs. */
	async function load(): Promise<void> {
		loading?.abort();
		const controller = loading = new AbortController();
		error.value = ''; text.value = ''; svg.value = ''; truncated.value = false;
		try {
			if (!about.value) {
				const response = await fetch(`${url(view.value.version ?? view.value.id)}?about`, { credentials: 'same-origin', signal: controller.signal });
				if (!response.ok) throw new Error(response.status === 404 ? 'This file is no longer available.' : 'The file could not be loaded.');
				about.value = await response.json() as FileAbout;
				named?.(about.value.name);
			}
			if (!['markdown', 'diagram', 'table', 'text'].includes(renderer.value!)) return;
			const read = await readText(source.value, controller.signal);
			if (controller.signal.aborted) return;
			text.value = read.text;
			truncated.value = read.truncated;
			if (renderer.value === 'diagram') svg.value = about.value!.mimeType === 'image/svg+xml' ? read.text : await mermaidSvg(read.text);
		} catch (problem) {
			if (!controller.signal.aborted) error.value = problem instanceof Error ? problem.message : 'The file could not be loaded.';
		}
	}

	watch(() => `${view.value.id}@${view.value.version ?? ''}`, () => {
		about.value = null;
		const pinned = view.value.version ?? '';
		// Setting the version first lets one load read both the details and that version.
		if (version.value !== pinned) version.value = pinned;
		void load();
	}, { immediate: true, flush: 'sync' });
	watch(version, () => { if (about.value) void load(); }, { flush: 'sync' });
	onScopeDispose(() => loading?.abort());

	return { about, version, text, truncated, svg, error, renderer, source, rows };
}
