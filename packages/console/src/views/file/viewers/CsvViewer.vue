<script lang="ts">
import type { FileViewerMatch } from '../fileViewers';
/** CSV and TSV as a table, the first 1,000 rows. */
export const viewer = { name: 'table', extensions: ['csv', 'tsv'], types: ['text/csv', 'text/tab-separated-values'] } satisfies FileViewerMatch;
</script>

<script setup lang="ts">
import { toRef } from 'vue';
import DataTable from '../DataTable.vue';
import FileNotice from '../FileNotice.vue';
import { csvRows } from '../csvRows';
import type { PreviewFile } from '../fileViewers';
import { readText } from '../readText';
import { useFileRead } from '../useFileRead';

const props = defineProps<{ file: PreviewFile; downloadUrl: string; viewIcon?: (kind: string) => string | undefined }>();
const { value, error } = useFileRead(toRef(props, 'file'), async (url, signal) => {
	const tabs = props.file.mimeType === 'text/tab-separated-values' || props.file.name.toLowerCase().endsWith('.tsv');
	return csvRows((await readText(url, signal)).text, 1000, tabs ? '\t' : ',');
});
</script>

<template>
	<FileNotice v-if="error" state="error" :name="file.name" :download-url="downloadUrl" :message="error" />
	<DataTable v-else-if="value" :rows="value" />
	<FileNotice v-else state="loading" :name="file.name" :download-url="downloadUrl" />
</template>
