import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { firstOnPage, spreadStart, swipeDirection } from './bookPages';

/**
 * Navigate the browser's CSS columns. Store a text position within the chapter,
 * since one page can become several after a font change or phone rotation.
 */
export function useBookReader(labels: string[]) {
	const flow = ref<HTMLElement>();
	const ready = ref(false);
	const page = ref(0);
	const total = ref(1);
	const columns = ref(1);
	const starts = ref<number[]>([]);
	const chapter = computed(() => starts.value.findLastIndex(start => start <= page.value));
	const last = computed(() => Math.min(page.value + columns.value, total.value));
	const title = computed(() => {
		const left = labels[chapter.value] ?? 'Contents';
		const right = labels[starts.value.findLastIndex(start => start < last.value)];
		return right && right !== left ? left + ' / ' + right : left;
	});
	const folio = computed(() => (last.value === page.value + 1 ? 'Page ' + last.value : 'Pages ' + (page.value + 1) + '–' + last.value) + ' of ' + total.value);
	let stride = 1;
	let frame = 0;
	let observer: ResizeObserver | undefined;
	let touch: Touch | undefined;
	let sections: HTMLElement[] = [];
	let position = '';
	const texts = new WeakMap<HTMLElement, Text[]>();

	/** Cache the immutable manuscript separately from the changing page numbers. */
	function manuscript(section: HTMLElement): Text[] {
		const existing = texts.get(section);
		if (existing) return existing;
		const result: Text[] = [];
		const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT);
		while (walker.nextNode()) {
			const text = walker.currentNode as Text;
			if (text.data.trim() && !text.parentElement?.closest('.book-folio')) result.push(text);
		}
		texts.set(section, result);
		return result;
	}

	/** Convert a fragment's viewport position back to an absolute column number. */
	function column(rect: DOMRect): number {
		const el = flow.value!;
		return Math.max(0, Math.floor((rect.left - el.getBoundingClientRect().left + el.scrollLeft + 1) / stride));
	}

	/** Measure a single character, including inside examples that span many pages. */
	function character(text: Text, offset: number): number {
		const range = document.createRange();
		range.setStart(text, offset);
		range.setEnd(text, offset + 1);
		return column(range.getBoundingClientRect());
	}

	/** Bookmark the first visible line rather than a screen-dependent page number. */
	function bookmark(): string {
		const section = sections[chapter.value + 1]!;
		if (!page.value || page.value === starts.value[chapter.value]) return section.id;
		const nodes = manuscript(section);
		const index = firstOnPage(nodes.length, page.value, i => character(nodes[i]!, nodes[i]!.length - 1));
		const node = nodes[index];
		if (!node) return section.id;
		const offset = firstOnPage(node.length, page.value, i => character(node, i));
		return section.id + ':' + index + ':' + offset;
	}

	/** Resolve existing contents, topic and heading fragments as well as saved text positions. */
	function locate(fragment: string): number {
		const [id, index, offset] = fragment.split(':');
		const target = document.getElementById(id || 'contents');
		if (!target || !flow.value?.contains(target)) return 0;
		if (index && offset && sections.includes(target)) {
			const node = manuscript(target)[Number(index)];
			const at = Number(offset);
			if (node && Number.isInteger(at) && at >= 0 && at < node.length) return character(node, at);
		}
		return column(target.getBoundingClientRect());
	}

	/** Snap to a whole spread without animating a long trip across intervening chapters. */
	function show(target: number): void {
		page.value = spreadStart(target, total.value, columns.value);
		flow.value!.scrollLeft = Math.round(page.value * stride);
	}

	/** Page turns replace the current reading position. Explicit chapter links retain Back history. */
	function turn(target: number): void {
		show(target);
		position = bookmark();
		history.replaceState(history.state, '', '#' + position);
	}

	/** Restore the requested link after a direct visit, contents selection or browser history change. */
	function followLink(): void {
		position = location.hash.slice(1) || 'cover';
		show(locate(position));
	}

	/** Measure the real fragment geometry, including the final partially filled spread. */
	function layout(): void {
		const el = flow.value;
		if (!el || !el.clientWidth || matchMedia('print').matches) return;
		const style = getComputedStyle(el);
		columns.value = Number(style.columnCount) || 1;
		stride = (el.getBoundingClientRect().width + parseFloat(style.columnGap)) / columns.value;
		// The browser rounds each column to a subpixel. Over a thousand pages that
		// error can move a heading onto the previous page. Calibrate against the last leaf.
		const end = el.querySelector('.book-end')!.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft;
		const finalColumn = Math.round(end / stride);
		if (finalColumn > 0) stride = end / finalColumn;
		total.value = finalColumn + 1;
		starts.value = sections.slice(1).map(section => column(section.getBoundingClientRect()));
		show(locate(position));
	}

	/** Coalesce font, image and viewport changes into one layout pass. */
	function reflow(): void {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(layout);
	}

	/** Preserve browser shortcuts and native keyboard handling in controls and code examples. */
	function onKey(event: KeyboardEvent): void {
		if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		if (event.target instanceof Element && event.target.closest('input, select, textarea, [contenteditable]')) return;
		switch (event.key) {
			case 'ArrowRight': case 'PageDown': turn(page.value + columns.value); break;
			case 'ArrowLeft': case 'PageUp': turn(page.value - columns.value); break;
			case 'Home': turn(0); break;
			case 'End': turn(total.value - 1); break;
			default: return;
		}
		event.preventDefault();
	}

	/** Keep tabbing and internal links aligned with the same spread as the page controls. */
	function onFocus(event: FocusEvent): void {
		if (event.target instanceof HTMLElement && event.target !== flow.value) {
			const next = column(event.target.getBoundingClientRect());
			if (next < page.value || next >= last.value) turn(next);
		}
	}

	/** Leave text selection, zooming and horizontally scrollable tables to the browser. */
	function beginSwipe(event: TouchEvent): void {
		touch = event.touches.length === 1 && !(event.target as Element).closest('table') ? event.touches[0] : undefined;
	}

	/** Ignore vertical or interrupted gestures and turn at most one spread. */
	function endSwipe(event: TouchEvent): void {
		const start = touch;
		touch = undefined;
		const end = event.changedTouches[0];
		if (!start || !end || !window.getSelection()?.isCollapsed) return;
		const direction = swipeDirection(end.clientX - start.clientX, end.clientY - start.clientY);
		if (direction) turn(page.value + direction * columns.value);
	}

	onMounted(() => {
		const el = flow.value!;
		sections = Array.from(el.querySelectorAll<HTMLElement>(':scope > header, :scope > .book-chapter'));
		position = location.hash.slice(1) || 'cover';
		ready.value = true;
		observer = new ResizeObserver(reflow);
		observer.observe(el);
		document.fonts.addEventListener('loadingdone', reflow);
		window.addEventListener('afterprint', reflow);
		window.addEventListener('keydown', onKey);
		window.addEventListener('hashchange', followLink);
		reflow();
	});

	onBeforeUnmount(() => {
		observer?.disconnect();
		cancelAnimationFrame(frame);
		document.fonts.removeEventListener('loadingdone', reflow);
		window.removeEventListener('afterprint', reflow);
		window.removeEventListener('keydown', onKey);
		window.removeEventListener('hashchange', followLink);
	});

	return { flow, ready, page, columns, starts, title, last, total, folio, turn, onFocus, beginSwipe, endSwipe, reflow };
}
