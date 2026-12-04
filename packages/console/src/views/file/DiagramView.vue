<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useViewPanelTools } from '../viewPanelTools';
import { useZoomPan } from './useZoomPan';
import { svgSize } from './zoomPan';

/**
 * A diagram people can zoom and pan: drag to move, pinch, Ctrl or ⌘ with the wheel, or the
 * header buttons to zoom, double-click to zoom in. The SVG is drawn in a frame with no scripts
 * and takes no pointer events, so every gesture is handled by {@link useZoomPan}.
 */
const props = defineProps<{ svg: string; title: string }>();

const tools = useViewPanelTools();
const viewport = ref<HTMLElement>();
const size = computed(() => svgSize(props.svg) ?? { width: 800, height: 600 });
const { view, fitted, percent, fit, zoom, actualSize, down, move, up, wheel, key, doubleClick } = useZoomPan(viewport, size);
/** Only the root SVG is sized; SVGs nested inside it keep their own sizes. */
const page = computed(() => `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent;overflow:hidden}body>svg{display:block;width:${size.value.width}px!important;height:${size.value.height}px!important;max-width:none!important}</style>${props.svg}`);
watch(() => props.svg, () => { fit(); });
</script>

<template>
	<Teleport v-if="tools" :to="tools">
		<div class="hidden min-h-8 items-center rounded-lg border border-border bg-canvas text-sm sm:inline-flex" role="group" aria-label="Zoom">
			<button type="button" class="grid size-8 place-items-center rounded-l-lg hover:bg-muted" aria-label="Zoom out" title="Zoom out" @click="zoom(0.8)">−</button>
			<button type="button" class="min-w-14 px-1 tabular-nums hover:bg-muted" title="Actual size" @click="actualSize">{{ percent }}</button>
			<button type="button" class="grid size-8 place-items-center rounded-r-lg hover:bg-muted" aria-label="Zoom in" title="Zoom in" @click="zoom(1.25)">+</button>
		</div>
		<button type="button" class="inline-flex min-h-8 items-center rounded-lg border border-border bg-canvas px-3 text-sm font-medium hover:bg-muted" :aria-pressed="fitted" title="Fit to the panel" @click="fit">Fit</button>
	</Teleport>
	<div ref="viewport" class="diagram-view relative min-h-0 flex-1 cursor-grab touch-none overflow-hidden bg-muted/30 select-none outline-none active:cursor-grabbing" tabindex="0" role="img" :aria-label="title" @pointerdown="down" @pointermove="move" @pointerup="up" @pointercancel="up" @wheel.prevent="wheel" @dblclick="doubleClick" @keydown="key($event.key) && $event.preventDefault()">
		<iframe class="pointer-events-none absolute top-0 left-0 origin-top-left border-0" :style="{ width: `${size.width}px`, height: `${size.height}px`, transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }" :srcdoc="page" :title="title" sandbox="" tabindex="-1" />
	</div>
</template>
