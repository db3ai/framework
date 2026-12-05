<script lang="ts">
import type { FileViewerMatch } from '../fileViewers';
/** Markdown, with view links that open other views. */
export const viewer = { name: 'markdown', extensions: ['md', 'markdown'], types: ['text/markdown'] } satisfies FileViewerMatch;
</script>

<script setup lang="ts">
import { toRef } from 'vue';
import type { ViewRef } from '@db3.ai/app/views';
import MarkdownView from '../../MarkdownView.vue';
import FileNotice from '../FileNotice.vue';
import type { PreviewFile } from '../fileViewers';
import { readText } from '../readText';
import { useFileRead } from '../useFileRead';

const props = defineProps<{ file: PreviewFile; downloadUrl: string; viewIcon?: (kind: string) => string | undefined }>();
const emit = defineEmits<{ 'open-view': [view: ViewRef] }>();
const { value, error } = useFileRead(toRef(props, 'file'), readText);
</script>

<template>
	<FileNotice v-if="error" state="error" :name="file.name" :download-url="downloadUrl" :message="error" />
	<div v-else-if="value" class="min-h-0 flex-1 overflow-auto px-6 py-5 sm:px-10"><MarkdownView class="mx-auto max-w-3xl" :text="value.text" :view-icon="viewIcon" @open-view="emit('open-view', $event)" /></div>
	<FileNotice v-else state="loading" :name="file.name" :download-url="downloadUrl" />
</template>
