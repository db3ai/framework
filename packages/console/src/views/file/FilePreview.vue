<script setup lang="ts">
import { computed } from 'vue';
import type { ViewRef } from '@db3.ai/app/views';
import './builtInViewers';
import FileNotice from './FileNotice.vue';
import { fileViewer, type PreviewFile } from './fileViewers';

/**
 * Shows one file with the viewer that matches it (see `fileViewers.ts`), or offers it as a
 * download. It knows nothing about where the file lives, so Studio's view links and the
 * storage browser share it.
 */
const props = defineProps<{ file: PreviewFile; downloadUrl: string; viewIcon?: (kind: string) => string | undefined }>();
const emit = defineEmits<{ 'open-view': [view: ViewRef] }>();
const viewer = computed(() => fileViewer(props.file));
</script>

<template>
	<div class="file-preview flex min-h-0 flex-1 flex-col" :data-viewer="viewer?.name ?? 'download'">
		<component :is="viewer.component" v-if="viewer" :key="`${viewer.name}|${file.url}`" :file="file" :download-url="downloadUrl" :view-icon="viewIcon" @open-view="emit('open-view', $event)" />
		<FileNotice v-else state="download" :name="file.name" :download-url="downloadUrl" />
	</div>
</template>
