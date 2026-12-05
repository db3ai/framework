<script setup lang="ts">
/** Docs example: a viewer for the app's own config files, registered in registerAppViewers.ts. */
import { toRef } from 'vue';
import { DataTable, FileNotice, readText, useFileRead, type PreviewFile } from '@db3.ai/console';

const props = defineProps<{ file: PreviewFile; downloadUrl: string }>();
const { value, error } = useFileRead(toRef(props, 'file'), async (url, signal) => {
	const config = JSON.parse((await readText(url, signal)).text) as Record<string, unknown>;
	return Object.entries(config).map(([key, setting]) => [key, JSON.stringify(setting)]);
});
</script>

<template>
	<FileNotice v-if="error" state="error" :name="file.name" :download-url="downloadUrl" :message="error" />
	<DataTable v-else-if="value" :rows="[['Setting', 'Value'], ...value]" />
	<FileNotice v-else state="loading" :name="file.name" :download-url="downloadUrl" />
</template>
