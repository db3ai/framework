<script setup lang="ts">
import { toRef } from 'vue';
import type { ViewRef } from '@db3.ai/app/views';
import MarkdownView from '../MarkdownView.vue';
import DiagramView from './DiagramView.vue';
import { PAGE_SANDBOX, pageDocument } from './pageFrame';
import { useFilePreview, type PreviewFile } from './useFilePreview';
import { WORD_SANDBOX, wordDocument } from './wordDocument';

/**
 * Shows one file the way its type needs: Markdown, a page in a sandbox, an image, a diagram with
 * zoom and pan, a table, a Word document drawn as pages, or text; anything else is offered as a download. It knows nothing about
 * where the file lives, so Studio's view links and the storage browser share it.
 */
const props = defineProps<{ file: PreviewFile; downloadUrl: string; viewIcon?: (kind: string) => string | undefined }>();
const emit = defineEmits<{ 'open-view': [view: ViewRef] }>();
const { text, truncated, svg, html, error, renderer, rows } = useFilePreview(toRef(props, 'file'));
</script>

<template>
	<div class="file-preview flex min-h-0 flex-1 flex-col" :data-renderer="renderer ?? 'loading'">
		<p v-if="error" role="alert" class="m-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{{ error }}</p>
		<template v-else>
			<div v-if="renderer === 'markdown'" class="min-h-0 flex-1 overflow-auto px-6 py-5 sm:px-10"><MarkdownView class="mx-auto max-w-3xl" :text="text" :view-icon="viewIcon" @open-view="emit('open-view', $event)" /></div>
			<iframe v-else-if="renderer === 'page' && text" class="min-h-0 w-full flex-1 border-0 bg-white" :srcdoc="pageDocument(text)" :title="file.name" :sandbox="PAGE_SANDBOX" referrerpolicy="no-referrer" />
			<div v-else-if="renderer === 'image'" class="grid min-h-0 flex-1 place-items-center overflow-auto bg-muted/40 p-4"><img class="max-h-full max-w-full" :src="file.url" :alt="file.name"></div>
			<DiagramView v-else-if="renderer === 'diagram' && svg" :svg="svg" :title="file.name" />
			<div v-else-if="renderer === 'table'" class="min-h-0 flex-1 overflow-auto"><table class="w-full border-collapse text-sm"><tbody><tr v-for="(row, index) in rows" :key="index" class="border-b border-border"><component :is="index === 0 ? 'th' : 'td'" v-for="(cell, column) in row" :key="column" class="px-3 py-1.5 text-left align-top whitespace-pre-wrap" :class="index === 0 ? 'sticky top-0 bg-muted font-semibold' : ''">{{ cell }}</component></tr></tbody></table></div>
			<iframe v-else-if="renderer === 'word' && html" class="min-h-0 w-full flex-1 border-0 bg-muted" :srcdoc="wordDocument(html)" :title="file.name" :sandbox="WORD_SANDBOX" referrerpolicy="no-referrer" />
			<pre v-else-if="renderer === 'text'" class="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs whitespace-pre-wrap">{{ text }}</pre>
			<div v-else-if="renderer === 'download'" class="m-6 flex flex-col items-center gap-3 rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-fg"><p>{{ file.name }} can't be shown here.</p><a class="inline-flex min-h-8 items-center rounded-lg border border-border bg-canvas px-3 font-medium text-canvas-fg hover:bg-muted" :href="downloadUrl" :download="file.name">Download</a></div>
			<p v-else class="m-4 text-sm text-muted-fg" role="status">Loading…</p>
			<p v-if="truncated" class="border-t border-border px-4 py-2 text-xs text-muted-fg">Showing the start of this file. Download it to see all of it.</p>
		</template>
	</div>
</template>
