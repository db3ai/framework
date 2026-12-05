<script setup lang="ts">
/** Docs example: preview one stored file from the app's own download route. */
import { computed } from 'vue';
import { FilePreview, type ViewRef } from '@db3.ai/console';

const props = defineProps<{ projectId: string; fileId: string; name: string; mimeType: string }>();
const emit = defineEmits<{ 'open-view': [view: ViewRef] }>();
const url = computed(() => `/api/projects/${props.projectId}/files/${props.fileId}`);
</script>

<template>
	<FilePreview :file="{ name, mimeType, url }" :download-url="`${url}?download`" @open-view="emit('open-view', $event)" />
</template>
