<script lang="ts">
import type { FileViewerMatch } from '../fileViewers';
/** Plain text and code; also any `text/*` type no other viewer takes. */
export const viewer = {
	name: 'text',
	extensions: ['txt', 'log', 'json', 'yaml', 'yml', 'toml', 'ini', 'xml', 'css', 'js', 'mjs', 'ts', 'tsx', 'vue', 'sh', 'sql', 'env'],
	types: ['application/json'],
	test: file => file.mimeType.startsWith('text/'),
} satisfies FileViewerMatch;
</script>

<script setup lang="ts">
import { toRef } from 'vue';
import FileNotice from '../FileNotice.vue';
import type { PreviewFile } from '../fileViewers';
import { readText } from '../readText';
import { useFileRead } from '../useFileRead';

const props = defineProps<{ file: PreviewFile; downloadUrl: string; viewIcon?: (kind: string) => string | undefined }>();
const { value, error } = useFileRead(toRef(props, 'file'), readText);
</script>

<template>
	<FileNotice v-if="error" state="error" :name="file.name" :download-url="downloadUrl" :message="error" />
	<template v-else-if="value">
		<pre class="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs whitespace-pre-wrap">{{ value.text }}</pre>
		<p v-if="value.truncated" class="border-t border-border px-4 py-2 text-xs text-muted-fg">Showing the start of this file. Download it to see all of it.</p>
	</template>
	<FileNotice v-else state="loading" :name="file.name" :download-url="downloadUrl" />
</template>
