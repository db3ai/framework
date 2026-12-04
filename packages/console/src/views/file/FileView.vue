<script setup lang="ts">
import { computed, toRef, watch } from 'vue';
import type { ViewRef } from '@db3.ai/app/views';
import FilePreview from './FilePreview.vue';
import { useFileView, versionLabel, type FileAbout, type FileVersion } from './useFileView';
import { useViewPanelTools } from '../viewPanelTools';

/** One file from a view link: its versions, Download, Open in new tab, and its preview. */
const props = defineProps<{ view: ViewRef; url: (id: string) => string; viewIcon?: (kind: string) => string | undefined; describeVersion?: (version: FileVersion) => string | undefined }>();
const emit = defineEmits<{ title: [title: string]; 'open-view': [view: ViewRef]; shown: [file: FileAbout, version: FileVersion] }>();

const tools = useViewPanelTools();
const { about, version, error, source, shown } = useFileView(toRef(props, 'view'), id => props.url(id), name => { emit('title', name); });
const file = computed(() => about.value ? { name: about.value.name, mimeType: about.value.mimeType, url: source.value } : null);
watch(shown, current => { if (about.value && current) emit('shown', about.value, current); });
</script>

<template>
	<div class="file-view flex min-h-0 flex-1 flex-col">
		<Teleport v-if="about && tools" :to="tools">
			<select v-if="about.versions.length > 1" v-model="version" aria-label="Version" class="min-h-8 max-w-64 rounded-lg border border-border bg-canvas px-2 text-sm">
				<option value="">{{ versionLabel(about.versions, 0, describeVersion) }}</option>
				<option v-for="(item, index) in about.versions.slice(1)" :key="item.id" :value="item.id">{{ versionLabel(about.versions, index + 1, describeVersion) }}</option>
			</select>
			<a class="inline-flex min-h-8 items-center rounded-lg border border-border bg-canvas px-3 text-sm font-medium hover:bg-muted" :href="`${source}?download`">Download</a>
			<a class="grid size-8 place-items-center rounded-lg border border-border bg-canvas text-sm hover:bg-muted" :href="source" target="_blank" rel="noopener" aria-label="Open in new tab" title="Open in new tab">↗</a>
		</Teleport>
		<p v-if="error" role="alert" class="m-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{{ error }}</p>
		<FilePreview v-else-if="file" :file="file" :download-url="`${source}?download`" :view-icon="viewIcon" @open-view="emit('open-view', $event)" />
		<p v-else class="m-4 text-sm text-muted-fg" role="status">Loading…</p>
	</div>
</template>
