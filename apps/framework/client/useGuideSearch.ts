import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref } from 'vue';
import type { FrameworkLanguage } from './editionGuideTypes';
import { createGuideSearch, pageTitles, type Passage } from './guideSearch';

const indexes = import.meta.glob<Passage[]>('./generated/search/*.json', { import: 'default' });

/** A reader owns one immutable edition. Load its full index only on first use. */
export function useGuideSearch(language: FrameworkLanguage, version: string, open: Ref<boolean>) {
	const query = ref('');
	const active = ref(0);
	const input = ref<HTMLInputElement>();
	const list = ref<HTMLElement>();
	const state = ref<'idle' | 'loading' | 'ready' | 'failed'>('idle');
	const search = shallowRef(createGuideSearch(language, version, pageTitles(version)));
	const results = computed(() => search.value(query.value));

	/** Avoid publishing stale results after a palette closes or its reader unmounts. */
	watch(open, async (visible, _, onCleanup) => {
		query.value = '';
		if (!visible) return;
		let cancelled = false;
		onCleanup(() => { cancelled = true; });
		await nextTick();
		if (cancelled) return;
		input.value?.focus();
		if (state.value === 'ready') return;
		state.value = 'loading';
		try {
			const passages = await indexes['./generated/search/' + language + '-' + version + '.json']!();
			if (cancelled) return;
			search.value = createGuideSearch(language, version, passages);
			state.value = 'ready';
		} catch {
			if (!cancelled) state.value = 'failed';
		}
	});

	watch(results, () => {
		active.value = 0;
		if (list.value) list.value.scrollTop = 0;
	});

	/** Keep focus on the query while moving through a bounded list of links. */
	function move(direction: number): void {
		const count = results.value.length;
		if (!count) return;
		active.value = (active.value + direction + count) % count;
		list.value?.children[active.value]?.scrollIntoView({ block: 'nearest' });
	}

	/** Activate the actual anchor so the main reader and immutable releases use their usual routing. */
	function choose(event: KeyboardEvent): void {
		if (!event.isComposing) (list.value?.children[active.value] as HTMLAnchorElement | undefined)?.click();
	}

	/** Share the same shortcut across the landing page, tagged references and language guides. */
	function shortcut(event: KeyboardEvent): void {
		if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
		event.preventDefault();
		open.value = true;
		input.value?.focus();
	}
	onMounted(() => window.addEventListener('keydown', shortcut));
	onBeforeUnmount(() => window.removeEventListener('keydown', shortcut));
	return { input, query, active, list, results, state, move, choose };
}
