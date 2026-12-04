import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import { csvRows } from './csvRows';
import { fileRenderer } from './fileRenderer';
import { mermaidSvg } from './mermaidSvg';
import { readText } from './readText';
import { readWordBytes, wordHtml, WordTooLargeError } from './wordDocument';

/** A file to preview: what it is called, its media type, and where its bytes are read. */
export interface PreviewFile {
	name: string;
	mimeType: string;
	/** Read with `fetch` for text, and shown directly as an image's `src`. */
	url: string;
}

/**
 * The text, diagram, table or drawn Word document a preview needs for one file. It reads the bytes itself, so the
 * route only has to send them: how the route labels or frames the file never decides what runs.
 * A newer file cancels the read in flight.
 *
 * @param file - The file shown, or null while none is.
 */
export function useFilePreview(file: Ref<PreviewFile | null>) {
	const text = ref('');
	const truncated = ref(false);
	const svg = ref('');
	/** A Word document drawn as HTML, for a frame with no scripts. */
	const html = ref('');
	/** Set when a file is too big to draw in the page, so it is offered as a download. */
	const tooLarge = ref(false);
	const error = ref('');
	let loading: AbortController | null = null;

	const renderer = computed(() => file.value ? tooLarge.value ? 'download' : fileRenderer(file.value.mimeType) : null);
	const rows = computed(() => renderer.value === 'table' ? csvRows(text.value, 1000, file.value?.mimeType === 'text/tab-separated-values' ? '\t' : ',') : []);

	/** Reads the text the renderer needs; images and downloads need none. */
	async function load(): Promise<void> {
		loading?.abort();
		const controller = loading = new AbortController();
		error.value = ''; text.value = ''; svg.value = ''; html.value = ''; tooLarge.value = false; truncated.value = false;
		const shown = file.value;
		if (!shown || !['markdown', 'page', 'diagram', 'table', 'text', 'word'].includes(renderer.value ?? '')) return;
		try {
			if (renderer.value === 'word') {
				const drawn = await wordHtml(await readWordBytes(shown.url, controller.signal));
				if (!controller.signal.aborted) html.value = drawn;
				return;
			}
			const read = await readText(shown.url, controller.signal);
			if (controller.signal.aborted) return;
			text.value = read.text;
			truncated.value = read.truncated;
			if (renderer.value === 'diagram') svg.value = shown.mimeType === 'image/svg+xml' ? read.text : await mermaidSvg(read.text);
		} catch (problem) {
			if (controller.signal.aborted) return;
			if (problem instanceof WordTooLargeError) tooLarge.value = true;
			else error.value = problem instanceof Error ? problem.message : 'The file could not be loaded.';
		}
	}

	watch(() => file.value ? `${file.value.url}|${file.value.mimeType}` : '', () => { void load(); }, { immediate: true, flush: 'sync' });
	onScopeDispose(() => loading?.abort());

	return { text, truncated, svg, html, error, renderer, rows };
}
