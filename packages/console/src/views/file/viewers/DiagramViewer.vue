<script lang="ts">
import type { FileViewerMatch } from '../fileViewers';
/** SVG and Mermaid, drawn with no scripts and shown with zoom and pan. */
export const viewer = { name: 'diagram', extensions: ['svg', 'mmd', 'mermaid'], types: ['image/svg+xml', 'text/vnd.mermaid'] } satisfies FileViewerMatch;
</script>

<script setup lang="ts">
import { toRef } from 'vue';
import DiagramView from '../DiagramView.vue';
import FileNotice from '../FileNotice.vue';
import type { PreviewFile } from '../fileViewers';
import { mermaidSvg } from '../mermaidSvg';
import { readText } from '../readText';
import { useFileRead } from '../useFileRead';

const props = defineProps<{ file: PreviewFile; downloadUrl: string; viewIcon?: (kind: string) => string | undefined }>();
const { value, error } = useFileRead(toRef(props, 'file'), async (url, signal) => {
	const { text } = await readText(url, signal);
	return props.file.mimeType === 'image/svg+xml' || props.file.name.toLowerCase().endsWith('.svg') ? text : await mermaidSvg(text);
});
</script>

<template>
	<FileNotice v-if="error" state="error" :name="file.name" :download-url="downloadUrl" :message="error" />
	<DiagramView v-else-if="value" :svg="value" :title="file.name" />
	<FileNotice v-else state="loading" :name="file.name" :download-url="downloadUrl" />
</template>
