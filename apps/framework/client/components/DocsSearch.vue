<script setup lang="ts">
import { DomDialog } from '@getdom/studio/vue';
import { Search } from '@lucide/vue';
import type { FrameworkLanguage } from '../editionGuideTypes';
import { useGuideSearch } from '../useGuideSearch';

const props = defineProps<{ language: FrameworkLanguage; version: string; trigger?: boolean }>();
const open = defineModel<boolean>('open', { default: false });
const { input, query, active, list, results, state, move, choose } = useGuideSearch(props.language, props.version, open);
</script>

<template>
	<button v-if="trigger" class="docs-search-trigger guide-search" type="button" aria-label="Search documentation" aria-haspopup="dialog" @click="open = true">
		<Search :size="16" aria-hidden="true" /><span>Search the docs…</span><kbd>⌘ K</kbd>
	</button>
	<DomDialog v-model="open" title="Search documentation" size="lg" :footer="false">
		<input ref="input" v-model="query" autofocus type="search" role="combobox" aria-label="Search documentation"
			aria-autocomplete="list" aria-controls="guide-results" :aria-expanded="!!results.length"
			:aria-activedescendant="results.length ? 'guide-hit-' + active : undefined"
			placeholder="Search a task, service or API…" class="docs-select w-full" maxlength="160"
			@keydown.down.prevent="move(1)" @keydown.up.prevent="move(-1)" @keydown.enter.prevent="choose" />
		<p class="my-3 text-sm text-muted-fg" role="status">
			<template v-if="state === 'failed'">Full search unavailable. Searching page titles.</template>
			<template v-else-if="state === 'loading'">Loading this edition…</template>
			<template v-else-if="!query.trim()">Try “add a service”, “background jobs” or “sign in”.</template>
			<template v-else-if="!results.length">No matches. Try a different task or method name.</template>
			<template v-else>{{ results.length }} {{ results.length === 1 ? 'result' : 'results' }} · {{ language }} {{ version }}</template>
		</p>
		<div id="guide-results" ref="list" role="listbox" aria-label="Matching sections" class="max-h-[48dvh] overflow-y-auto">
			<a v-for="(hit, i) in results" :id="'guide-hit-' + i" :key="hit.href" :href="hit.href" data-docs-navigation
				role="option" :aria-selected="active === i" tabindex="-1" class="block rounded-lg px-3 py-2 text-sm [overflow-wrap:anywhere]"
				:class="{ 'bg-accent text-accent-fg': active === i }" @mousemove="active = i" @click="open = false">
				<span class="block text-xs text-muted-fg">{{ hit.chapter }} · {{ hit.label }}</span>
				<strong>{{ hit.title }}</strong>
			</a>
		</div>
	</DomDialog>
</template>
