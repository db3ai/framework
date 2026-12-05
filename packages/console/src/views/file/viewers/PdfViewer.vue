<script lang="ts">
import type { FileViewerMatch } from '../fileViewers';
/** PDFs in the browser's own PDF viewer. */
export const viewer = { name: 'pdf', extensions: ['pdf'], types: ['application/pdf'] } satisfies FileViewerMatch;
</script>

<script setup lang="ts">
import { onBeforeUnmount, toRef, watch, ref } from 'vue';
import FileNotice from '../FileNotice.vue';
import type { PreviewFile } from '../fileViewers';
import { pdfBlob } from './pdfBlob';
import { readBytes } from '../readBytes';
import { useFileRead } from '../useFileRead';

/** Largest PDF read into the page. */
const MAX_BYTES = 100 * 1024 * 1024;

const props = defineProps<{ file: PreviewFile; downloadUrl: string; viewIcon?: (kind: string) => string | undefined }>();
const { value, error, tooLarge } = useFileRead(toRef(props, 'file'), async (url, signal) => pdfBlob(await readBytes(url, MAX_BYTES, signal)));
/** Phones without a built-in viewer (Android Chrome) open the PDF in a new tab instead. */
const inline = typeof navigator === 'undefined' || navigator.pdfViewerEnabled !== false;
const address = ref('');
watch(value, blob => {
	if (address.value) URL.revokeObjectURL(address.value);
	address.value = blob ? URL.createObjectURL(blob) : '';
});
onBeforeUnmount(() => { if (address.value) URL.revokeObjectURL(address.value); });
</script>

<template>
	<FileNotice v-if="error" state="error" :name="file.name" :download-url="downloadUrl" :message="error" />
	<FileNotice v-else-if="tooLarge" state="download" :name="file.name" :download-url="downloadUrl" message="This PDF is over 100 MB, too big to show here." />
	<iframe v-else-if="address && inline" class="min-h-0 w-full flex-1 border-0 bg-muted" :src="address" :title="file.name" />
	<div v-else-if="address" class="m-6 flex flex-col items-center gap-3 rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-fg"><p>This browser opens PDFs in their own tab.</p><a class="inline-flex min-h-8 items-center rounded-lg border border-border bg-canvas px-3 font-medium text-canvas-fg hover:bg-muted" :href="address" target="_blank" rel="noopener">Open {{ file.name }}</a></div>
	<FileNotice v-else state="loading" :name="file.name" :download-url="downloadUrl" />
</template>
