<script lang="ts">
import type { FileViewerMatch } from '../fileViewers';
/** Word documents (.docx) as pages, read and drawn by `wordFrame.ts` inside a sandbox frame. */
export const viewer = { name: 'word', extensions: ['docx'], types: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'] } satisfies FileViewerMatch;
</script>

<script setup lang="ts">
import { ref, toRef } from 'vue';
import FileNotice from '../FileNotice.vue';
import type { PreviewFile } from '../fileViewers';
import { readBytes } from '../readBytes';
import SandboxFrame from '../sandbox/SandboxFrame.vue';
import { useFileRead } from '../useFileRead';

/** Largest Word document read into the page. */
const MAX_BYTES = 25 * 1024 * 1024;
/** Pages fit narrow screens instead of keeping Word's paper width. */
const STYLE = 'html,body{margin:0}.docx-wrapper{min-height:100vh;box-sizing:border-box;background:#e9ebef!important}@media (max-width:760px){.docx-wrapper{padding:12px!important}.docx-wrapper>section.docx{width:auto!important;min-height:0!important;padding:20px!important}}';

const props = defineProps<{ file: PreviewFile; downloadUrl: string; viewIcon?: (kind: string) => string | undefined }>();
const { value, error, tooLarge } = useFileRead(toRef(props, 'file'), (url, signal) => readBytes(url, MAX_BYTES, signal));
const state = ref<'drawing' | 'drawn' | 'failed'>('drawing');
/** The bundled frame script (`npm run build:frames` makes it from `wordFrame.ts`). */
const wordFrame = new URL('../../../../frames/wordFrame.js', import.meta.url).href;
</script>

<template>
	<FileNotice v-if="error" state="error" :name="file.name" :download-url="downloadUrl" :message="error" />
	<FileNotice v-else-if="tooLarge" state="download" :name="file.name" :download-url="downloadUrl" message="This document is over 25 MB, too big to show here." />
	<FileNotice v-else-if="state === 'failed'" state="download" :name="file.name" :download-url="downloadUrl" message="This Word document could not be read here. Download it to open it in Word." />
	<div v-else-if="value" class="relative flex min-h-0 flex-1 flex-col">
		<SandboxFrame :key="file.url" :script="wordFrame" :bytes="value" :title="file.name" :frame-style="STYLE" @done="state = 'drawn'" @failed="state = 'failed'" />
		<FileNotice v-if="state === 'drawing'" class="absolute inset-x-0 top-0" state="loading" :name="file.name" :download-url="downloadUrl" />
	</div>
	<FileNotice v-else state="loading" :name="file.name" :download-url="downloadUrl" />
</template>
