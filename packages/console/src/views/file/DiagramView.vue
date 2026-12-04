<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useViewPanelTools } from '../viewPanelTools';
import { fitZoom, svgSize, zoomAt, type ZoomPan } from './zoomPan';

/**
 * A diagram people can zoom and pan: drag to move, pinch, Ctrl or ⌘ with the wheel, or the
 * header buttons to zoom, double-click to zoom in. The SVG is drawn in a frame with no scripts
 * and takes no pointer events, so every gesture is handled here.
 */
const props = defineProps<{ svg: string; title: string }>();

const tools = useViewPanelTools();
const viewport = ref<HTMLElement>();
const view = ref<ZoomPan>({ scale: 1, x: 0, y: 0 });
/** Until someone zooms or pans, the diagram keeps fitting its space as it resizes. */
const fitted = ref(true);
const size = computed(() => svgSize(props.svg) ?? { width: 800, height: 600 });
const page = computed(() => `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block;width:${size.value.width}px!important;height:${size.value.height}px!important;max-width:none!important}</style>${props.svg}`);
const percent = computed(() => `${Math.round(view.value.scale * 100)}%`);

/** The viewport's size and the point in it under a pointer. */
function box() { return viewport.value?.getBoundingClientRect() ?? new DOMRect(); }
function point(event: { clientX: number; clientY: number }) { const rect = box(); return { x: event.clientX - rect.left, y: event.clientY - rect.top }; }

function fit() { const rect = box(); view.value = fitZoom(size.value, { width: rect.width, height: rect.height }); fitted.value = true; }
function zoom(factor: number, at?: { x: number; y: number }) {
	const rect = box();
	const centre = at ?? { x: rect.width / 2, y: rect.height / 2 };
	view.value = zoomAt(view.value, factor, centre.x, centre.y); fitted.value = false;
}
function actualSize() { zoom(1 / view.value.scale); }

const pointers = new Map<number, { x: number; y: number }>();
let pinch = 0;
function down(event: PointerEvent) {
	viewport.value?.setPointerCapture(event.pointerId);
	pointers.set(event.pointerId, point(event));
	if (pointers.size === 2) pinch = spread();
}
function move(event: PointerEvent) {
	const last = pointers.get(event.pointerId);
	if (!last) return;
	const next = point(event);
	pointers.set(event.pointerId, next);
	if (pointers.size === 2) {
		const distance = spread();
		if (pinch) zoom(distance / pinch, middle());
		pinch = distance;
		return;
	}
	view.value = { ...view.value, x: view.value.x + next.x - last.x, y: view.value.y + next.y - last.y }; fitted.value = false;
}
function up(event: PointerEvent) { pointers.delete(event.pointerId); pinch = 0; }
function spread() { const [a, b] = [...pointers.values()]; return Math.hypot(a!.x - b!.x, a!.y - b!.y); }
function middle() { const [a, b] = [...pointers.values()]; return { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 }; }
function wheel(event: WheelEvent) {
	if (event.ctrlKey || event.metaKey) zoom(Math.exp(-event.deltaY / 200), point(event));
	else { view.value = { ...view.value, x: view.value.x - event.deltaX, y: view.value.y - event.deltaY }; fitted.value = false; }
}
function key(event: KeyboardEvent) {
	if (event.key === '+' || event.key === '=') zoom(1.25);
	else if (event.key === '-') zoom(0.8);
	else if (event.key === '0') fit();
	else return;
	event.preventDefault();
}

let resize: ResizeObserver | undefined;
onMounted(() => {
	fit();
	resize = new ResizeObserver(() => { if (fitted.value) fit(); });
	if (viewport.value) resize.observe(viewport.value);
});
onBeforeUnmount(() => resize?.disconnect());
watch(() => props.svg, () => fit());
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
	<div ref="viewport" class="diagram-view relative min-h-0 flex-1 cursor-grab touch-none overflow-hidden bg-muted/30 select-none outline-none active:cursor-grabbing" tabindex="0" role="img" :aria-label="title" @pointerdown="down" @pointermove="move" @pointerup="up" @pointercancel="up" @wheel.prevent="wheel" @dblclick="zoom(2, point($event))" @keydown="key">
		<iframe class="pointer-events-none absolute top-0 left-0 origin-top-left border-0" :style="{ width: `${size.width}px`, height: `${size.height}px`, transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }" :srcdoc="page" :title="title" sandbox="" tabindex="-1" />
	</div>
</template>
