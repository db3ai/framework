import { onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import type { PreviewFile } from './fileViewers';
import { FileTooLargeError } from './readBytes';

/**
 * Reads what a viewer needs from a file, again whenever the file changes, cancelling the read
 * in flight. `tooLarge` is set instead of `error` when `read` refuses a file for its size.
 *
 * @param file - The file shown.
 * @param read - Reads the value from the file's URL.
 */
export function useFileRead<T>(file: Ref<PreviewFile>, read: (url: string, signal: AbortSignal) => Promise<T>) {
	const value = shallowRef<T | null>(null);
	const error = ref('');
	const tooLarge = ref(false);
	let loading: AbortController | null = null;

	async function load(): Promise<void> {
		loading?.abort();
		const controller = loading = new AbortController();
		value.value = null; error.value = ''; tooLarge.value = false;
		try {
			const result = await read(file.value.url, controller.signal);
			if (!controller.signal.aborted) value.value = result;
		} catch (problem) {
			if (controller.signal.aborted) return;
			if (problem instanceof FileTooLargeError) tooLarge.value = true;
			else error.value = problem instanceof Error ? problem.message : 'The file could not be loaded.';
		}
	}

	watch(() => `${file.value.url}|${file.value.mimeType}`, () => { void load(); }, { immediate: true, flush: 'sync' });
	onScopeDispose(() => loading?.abort());
	return { value, error, tooLarge };
}
