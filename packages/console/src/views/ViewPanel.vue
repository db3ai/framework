<script setup lang="ts">
import { computed, provide, ref, watch } from 'vue';
import type { ViewRef } from '@db3.ai/app/views';
import { viewKindFor, type ViewKind } from './ViewKind';
import { VIEW_PANEL_TOOLS } from './viewPanelTools';

/**
 * Shows one view: a single header row with its title, the kind's buttons, the app's actions and
 * a close button, and the kind's own component below. It knows nothing about any kind or where
 * views come from.
 */
const props = defineProps<{ view: ViewRef; kinds: readonly ViewKind[] }>();
const emit = defineEmits<{ close: []; 'open-view': [view: ViewRef] }>();
const kind = computed(() => viewKindFor(props.kinds, props.view));
const title = ref('');
const tools = ref<HTMLElement>();
provide(VIEW_PANEL_TOOLS, tools);
watch(() => `${props.view.kind}/${props.view.id}`, () => { title.value = ''; });
</script>

<template>
	<section class="view-panel flex h-full min-h-0 flex-col bg-canvas text-canvas-fg" :data-kind="view.kind" :aria-label="title || kind?.label || 'View'">
		<header class="view-panel-header flex min-h-11 items-center gap-2 border-b border-border px-3 py-1.5">
			<span class="text-muted-fg" aria-hidden="true">{{ kind?.icon ?? '◇' }}</span>
			<strong class="min-w-0 truncate text-sm font-semibold">{{ title || kind?.label || view.kind }}</strong>
			<div ref="tools" class="view-panel-tools ml-auto flex items-center gap-1.5" />
			<slot name="actions" :view="view" />
			<button type="button" class="grid size-8 shrink-0 place-items-center rounded-lg text-muted-fg hover:bg-muted" aria-label="Close" title="Close" @click="emit('close')">✕</button>
		</header>
		<div class="view-panel-body flex min-h-0 flex-1 flex-col overflow-hidden">
			<component :is="kind.component" v-if="kind" :key="`${view.kind}/${view.id}`" :view="view" @title="(value: string) => title = value" @open-view="(next: ViewRef) => emit('open-view', next)" />
			<p v-else class="m-4 text-sm text-muted-fg">This can't be shown here.</p>
		</div>
	</section>
</template>
