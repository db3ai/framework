<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { ViewRef } from '@db3.ai/app/views';
import MarkdownView from '../MarkdownView.vue';
import { csvRows } from './csvRows';
import { fileRenderer } from './fileRenderer';
import { mermaidSvg } from './mermaidSvg';
import { readText } from './readText';
import { useViewPanelTools } from '../viewPanelTools';

/** What a download route answers for `?about`. */
interface FileAbout { id: string; name: string; mimeType: string; size: number; version: string; versions: { id: string; createdAt: string | null }[] }

/** One file: its versions, Download, Open in new tab, and the renderer its type needs. */
const props = defineProps<{ view: ViewRef; url: (id: string) => string; viewIcon?: (kind: string) => string | undefined }>();
const emit = defineEmits<{ title: [title: string]; 'open-view': [view: ViewRef] }>();

const tools = useViewPanelTools();
const about = ref<FileAbout | null>(null);
const version = ref('');
const text = ref('');
const truncated = ref(false);
const svg = ref('');
const error = ref('');
let loading: AbortController | null = null;

const renderer = computed(() => about.value ? fileRenderer(about.value.mimeType) : null);
const pinned = computed(() => version.value || props.view.version || props.view.id);
const source = computed(() => props.url(pinned.value));
const rows = computed(() => renderer.value === 'table' ? csvRows(text.value, 1000, about.value?.mimeType === 'text/tab-separated-values' ? '\t' : ',') : []);
const versionLabel = (index: number, count: number) => index === 0 ? `Latest (v${count})` : `v${count - index}`;

/** Loads the file's details, then the text its renderer needs; a newer view cancels it. */
async function load() {
	loading?.abort();
	const controller = loading = new AbortController();
	error.value = ''; text.value = ''; svg.value = ''; truncated.value = false;
	try {
		if (!about.value || about.value.id !== props.view.id) {
			const response = await fetch(`${props.url(props.view.version ?? props.view.id)}?about`, { credentials: 'same-origin', signal: controller.signal });
			if (!response.ok) throw new Error(response.status === 404 ? 'This file is no longer available.' : 'The file could not be loaded.');
			about.value = await response.json() as FileAbout;
			version.value = props.view.version ?? '';
			emit('title', about.value.name);
		}
		if (!['markdown', 'diagram', 'table', 'text'].includes(renderer.value!)) return;
		const read = await readText(source.value, controller.signal);
		if (controller.signal.aborted) return;
		text.value = read.text;
		truncated.value = read.truncated;
		if (renderer.value === 'diagram') svg.value = await mermaidSvg(read.text);
	} catch (problem) {
		if (!controller.signal.aborted) error.value = problem instanceof Error ? problem.message : 'The file could not be loaded.';
	}
}

watch(() => `${props.view.id}@${props.view.version ?? ''}`, () => { about.value = null; void load(); }, { immediate: true });
watch(version, (next, previous) => { if (previous !== undefined && about.value) void load(); });
onBeforeUnmount(() => loading?.abort());

/** A diagram's SVG in a page of its own, with no scripts. */
const diagramPage = computed(() => `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;display:grid;place-items:center;background:transparent}svg{max-width:100%;height:auto}</style>${svg.value}`);
</script>

<template>
	<div class="file-view flex min-h-0 flex-1 flex-col" :data-renderer="renderer ?? 'loading'">
		<Teleport v-if="about && tools" :to="tools">
			<select v-if="about.versions.length > 1" v-model="version" aria-label="Version" class="min-h-8 rounded-lg border border-border bg-canvas px-2 text-sm">
				<option value="">Latest (v{{ about.versions.length }})</option>
				<option v-for="(item, index) in about.versions.slice(1)" :key="item.id" :value="item.id">{{ versionLabel(index + 1, about.versions.length) }}</option>
			</select>
			<a class="inline-flex min-h-8 items-center rounded-lg border border-border bg-canvas px-3 text-sm font-medium hover:bg-muted" :href="`${source}?download`">Download</a>
			<a class="grid size-8 place-items-center rounded-lg border border-border bg-canvas text-sm hover:bg-muted" :href="source" target="_blank" rel="noopener" aria-label="Open in new tab" title="Open in new tab">↗</a>
		</Teleport>
		<p v-if="error" role="alert" class="m-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{{ error }}</p>
		<template v-else-if="about">
			<div v-if="renderer === 'markdown'" class="min-h-0 flex-1 overflow-auto px-6 py-5 sm:px-10"><MarkdownView class="mx-auto max-w-3xl" :text="text" :view-icon="viewIcon" @open-view="emit('open-view', $event)" /></div>
			<iframe v-else-if="renderer === 'page'" class="min-h-0 w-full flex-1 border-0 bg-white" :src="source" :title="about.name" sandbox="allow-scripts allow-forms allow-popups allow-modals" referrerpolicy="no-referrer" />
			<div v-else-if="renderer === 'image'" class="grid min-h-0 flex-1 place-items-center overflow-auto bg-muted/40 p-4"><img class="max-h-full max-w-full" :src="source" :alt="about.name"></div>
			<iframe v-else-if="renderer === 'diagram' && svg" class="min-h-0 w-full flex-1 border-0" :srcdoc="diagramPage" :title="about.name" sandbox="" />
			<div v-else-if="renderer === 'table'" class="min-h-0 flex-1 overflow-auto"><table class="w-full border-collapse text-sm"><tbody><tr v-for="(row, index) in rows" :key="index" class="border-b border-border"><component :is="index === 0 ? 'th' : 'td'" v-for="(cell, column) in row" :key="column" class="px-3 py-1.5 text-left align-top whitespace-pre-wrap" :class="index === 0 ? 'sticky top-0 bg-muted font-semibold' : ''">{{ cell }}</component></tr></tbody></table></div>
			<pre v-else-if="renderer === 'text'" class="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs whitespace-pre-wrap">{{ text }}</pre>
			<div v-else-if="renderer === 'download'" class="m-6 flex flex-col items-center gap-3 rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-fg"><p>{{ about.name }} can't be shown here.</p><a class="inline-flex min-h-8 items-center rounded-lg border border-border bg-canvas px-3 font-medium text-canvas-fg hover:bg-muted" :href="`${source}?download`">Download</a></div>
			<p v-if="truncated" class="border-t border-border px-4 py-2 text-xs text-muted-fg">Showing the start of this file. Download it to see all of it.</p>
		</template>
		<p v-else class="m-4 text-sm text-muted-fg" role="status">Loading…</p>
	</div>
</template>
