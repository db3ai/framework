<script lang="ts">
import type { FileViewerMatch } from '../fileViewers';
/** An HTML page, run in a frame with no origin and no network (see `pageFrame.ts`). */
export const viewer = { name: 'page', extensions: ['html', 'htm'], types: ['text/html'] } satisfies FileViewerMatch;
</script>

<script setup lang="ts">
import { toRef } from 'vue';
import FileNotice from '../FileNotice.vue';
import type { PreviewFile } from '../fileViewers';
import { PAGE_SANDBOX, pageDocument } from '../pageFrame';
import { readText } from '../readText';
import { useFileRead } from '../useFileRead';

const props = defineProps<{ file: PreviewFile; downloadUrl: string; viewIcon?: (kind: string) => string | undefined }>();
const { value, error } = useFileRead(toRef(props, 'file'), readText);
</script>

<template>
	<FileNotice v-if="error" state="error" :name="file.name" :download-url="downloadUrl" :message="error" />
	<iframe v-else-if="value" class="min-h-0 w-full flex-1 border-0 bg-white" :srcdoc="pageDocument(value.text)" :title="file.name" :sandbox="PAGE_SANDBOX" referrerpolicy="no-referrer" />
	<FileNotice v-else state="loading" :name="file.name" :download-url="downloadUrl" />
</template>
