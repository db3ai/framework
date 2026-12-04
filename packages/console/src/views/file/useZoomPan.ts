import { computed, onMounted, onScopeDispose, ref, type Ref } from 'vue';
import { fitZoom, zoomAt, type Size, type ZoomPan } from './zoomPan';

/** A point in the viewport, in pixels from its top-left corner. */
interface Point { x: number; y: number }

/** What pointer and wheel handlers need from an event. */
type PointerLike = Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>;

/**
 * Zoom and pan for content of a known size inside a viewport element: fit, buttons, drag,
 * pinch, wheel and keys. Until someone zooms or pans, the content keeps fitting as the
 * viewport resizes. The component binds the handlers and draws `view`.
 *
 * @param viewport - The element the content is drawn in.
 * @param size - The content's own width and height.
 */
export function useZoomPan(viewport: Ref<HTMLElement | undefined>, size: Ref<Size>) {
	const view = ref<ZoomPan>({ scale: 1, x: 0, y: 0 });
	/** True while the content fits by itself; any zoom or pan turns it off until Fit. */
	const fitted = ref(true);
	const percent = computed(() => `${Math.round(view.value.scale * 100)}%`);

	const box = () => viewport.value?.getBoundingClientRect() ?? { left: 0, top: 0, width: 0, height: 0 };
	const point = (event: Pick<PointerEvent, 'clientX' | 'clientY'>): Point => { const rect = box(); return { x: event.clientX - rect.left, y: event.clientY - rect.top }; };
	const set = (next: ZoomPan) => { view.value = next; fitted.value = false; };

	function fit(): void { const rect = box(); view.value = fitZoom(size.value, { width: rect.width, height: rect.height }); fitted.value = true; }
	/** Zooms by `factor` around `at`, or the viewport's centre. */
	function zoom(factor: number, at?: Point): void {
		const rect = box();
		const centre = at ?? { x: rect.width / 2, y: rect.height / 2 };
		set(zoomAt(view.value, factor, centre.x, centre.y));
	}
	function actualSize(): void { zoom(1 / view.value.scale); }

	const pointers = new Map<number, Point>();
	/** The two fingers' distance and middle at the last pinch step. */
	let pinch: { distance: number; middle: Point } | null = null;
	const fingers = () => { const [a, b] = [...pointers.values()] as [Point, Point]; return { distance: Math.hypot(a.x - b.x, a.y - b.y), middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }; };

	function down(event: PointerLike): void {
		viewport.value?.setPointerCapture?.(event.pointerId);
		pointers.set(event.pointerId, point(event));
		pinch = pointers.size === 2 ? fingers() : null;
	}
	function move(event: PointerLike): void {
		const last = pointers.get(event.pointerId);
		if (!last) return;
		const next = point(event);
		pointers.set(event.pointerId, next);
		if (pointers.size === 2 && pinch) {
			// The content under the fingers' old middle follows the new middle, scaled by their spread.
			const now = fingers();
			const moved = { ...view.value, x: view.value.x + now.middle.x - pinch.middle.x, y: view.value.y + now.middle.y - pinch.middle.y };
			set(pinch.distance ? zoomAt(moved, now.distance / pinch.distance, now.middle.x, now.middle.y) : moved);
			pinch = now;
			return;
		}
		if (pointers.size === 1) set({ ...view.value, x: view.value.x + next.x - last.x, y: view.value.y + next.y - last.y });
	}
	function up(event: Pick<PointerEvent, 'pointerId'>): void {
		pointers.delete(event.pointerId);
		pinch = pointers.size === 2 ? fingers() : null;
	}
	/** Ctrl or ⌘ with the wheel (and trackpad pinches) zoom; the wheel alone pans. */
	function wheel(event: Pick<WheelEvent, 'ctrlKey' | 'metaKey' | 'deltaX' | 'deltaY' | 'clientX' | 'clientY'>): void {
		if (event.ctrlKey || event.metaKey) zoom(Math.exp(-event.deltaY / 200), point(event));
		else set({ ...view.value, x: view.value.x - event.deltaX, y: view.value.y - event.deltaY });
	}
	/** `+` and `-` zoom, `0` fits; returns whether the key was used. */
	function key(name: string): boolean {
		if (name === '+' || name === '=') zoom(1.25);
		else if (name === '-') zoom(0.8);
		else if (name === '0') fit();
		else return false;
		return true;
	}
	function doubleClick(event: Pick<MouseEvent, 'clientX' | 'clientY'>): void { zoom(2, point(event)); }

	let resize: ResizeObserver | undefined;
	onMounted(() => {
		fit();
		if (!viewport.value || typeof ResizeObserver === 'undefined') return;
		resize = new ResizeObserver(() => { if (fitted.value) fit(); });
		resize.observe(viewport.value);
	});
	onScopeDispose(() => resize?.disconnect());

	return { view, fitted, percent, fit, zoom, actualSize, down, move, up, wheel, key, doubleClick };
}
