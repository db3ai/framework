import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import { csvRows } from './csvRows';
import { fileRenderer } from './fileRenderer';
import { mermaidSvg } from './mermaidSvg';
import { readText } from './readText';

/** A file to preview: what it is called, its media type, and where its bytes are read. */
export interface PreviewFile {
	name: string;
	mimeType: string;
	/** Read with `fetch` for text, and shown directly as an image's `src`. */
	url: string;
}

/**
 * The text, diagram or table a preview needs for one file. It reads the bytes itself, so the
 * route only has to send them: how the route labels or frames the file never decides what runs.
 * A newer file cancels the read in flight.
 *
 * @param file - The file shown, or null while none is.
 */
export function useFilePreview(file: Ref<PreviewFile | null>) {
	const text = ref('');
	const truncated = ref(false);
	const svg = ref('');
	const error = ref('');
	let loading: AbortController | null = null;

	const renderer = computed(() => file.value ? fileRenderer(file.value.mimeType) : null);
	const rows = computed(() => renderer.value === 'table' ? csvRows(text.value, 1000, file.value?.mimeType === 'text/tab-separated-values' ? '\t' : ',') : []);

	/** Reads the text the renderer needs; images and downloads need none. */
	async function load(): Promise<void> {
		loading?.abort();
		const controller = loading = new AbortController();
		error.value = ''; text.value = ''; svg.value = ''; truncated.value = false;
		const shown = file.value;
		if (!shown || !['markdown', 'page', 'diagram', 'table', 'text'].includes(renderer.value ?? '')) return;
		try {
			const read = await readText(shown.url, controller.signal);
			if (controller.signal.aborted) return;
			text.value = read.text;
			truncated.value = read.truncated;
			if (renderer.value === 'diagram') svg.value = shown.mimeType === 'image/svg+xml' ? read.text : await mermaidSvg(read.text);
		} catch (problem) {
			if (!controller.signal.aborted) error.value = problem instanceof Error ? problem.message : 'The file could not be loaded.';
		}
	}

	watch(() => file.value ? `${file.value.url}|${file.value.mimeType}` : '', () => { void load(); }, { immediate: true, flush: 'sync' });
	onScopeDispose(() => loading?.abort());

	return { text, truncated, svg, error, renderer, rows };
}
