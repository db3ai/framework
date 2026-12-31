<script setup lang="ts">
import GuideContents from './GuideContents.vue';
import DocsSearch from './DocsSearch.vue';
import { computed, onMounted, ref } from 'vue';
import type { FrameworkLanguage } from '../editionGuideTypes';
import { editionLinks, guideVersions } from '../generated/edition-links';
import { serviceGuides } from '../generated/service-guides';
import { guideIndex, versions } from '../generated/guide-index';
import { guidePath, type GuideNavigation } from '../guideNavigation';

const props = defineProps<{
	id: string;
	language: FrameworkLanguage;
	version: string;
	sourcePath?: string;
	navigation: GuideNavigation;
	choices?: { language: FrameworkLanguage; href: string; sectionOverview: boolean }[];
}>();

const hasArticle = computed(() => Object.hasOwn(guideIndex, props.id));
const returnVersion = ref('');

// Static pages use their canonical URL during SSR. Only accept a known return release after hydration.
onMounted(() => {
	const target = new URLSearchParams(window.location.search).get('ts');
	if (!target || props.sourcePath) return;
	const known = target === 'main' ? hasArticle.value : versions.some(tag => tag.version === target && tag.ids.includes(props.id));
	if (known) returnVersion.value = target;
});

const source = computed(() => {
	const base = 'https://github.com/db3ai/framework';
	const shared = serviceGuides.find(guide => guide.id === props.id);
	if (shared && !(props.language === 'python' && ['ai-server', 'cloud'].includes(props.id))) {
		return base + '/blob/main/' + shared.sourcePath;
	}
	if (props.language !== 'typescript') {
		const file = props.language === 'go' ? 'README.md' : 'docs/EDITION.md';
		return base + '-' + props.language + '/blob/v' + props.version + '/' + file;
	}
	if (!props.sourcePath) return props.version === '0.1.0'
		? base + '/blob/main/apps/framework/content/editions/typescript.md'
		: base + '/blob/framework-v' + props.version + '/apps/starter/README.md';
	const revision = props.version === 'main' ? 'main' : 'framework-' + props.version;
	return base + (props.sourcePath.endsWith('/examples') ? '/tree/' : '/blob/') + revision + '/' + props.sourcePath;
});

/** Keep a guide in the same edition and round-trip explicit TypeScript reference links. */
function languagePath(language: FrameworkLanguage, version: string): string {
	if (language === 'typescript' && returnVersion.value) return guidePath(language, returnVersion.value, props.id);
	const choice = props.choices?.find(item => item.language === language);
	if (language === props.language) return choice?.href ?? guidePath(language, props.version, props.id);
	const matching = language === 'python' ? undefined : guideVersions.find(candidate => 'v' + candidate === props.version);
	const path = choice?.href ?? guidePath(language, matching ?? version, props.id);
	const tag = props.sourcePath ? props.version : returnVersion.value;
	return tag ? path.replace(/(?=#|$)/, '?ts=' + tag) : path;
}

/** Full navigation keeps the correct reader and snapshot on reload and browser back. */
function openSelection(event: Event): void {
	const path = (event.currentTarget as HTMLSelectElement).value;
	if (path) window.location.assign(path);
}
</script>

<template>
	<div class="mb-6 flex min-w-0 flex-wrap items-center gap-2 border-b border-border pb-4 text-sm">
		<nav aria-label="Framework language" class="flex flex-wrap gap-1">
			<a v-for="choice in editionLinks" :key="choice.language" :href="languagePath(choice.language, choice.version)"
				class="docs-header-link border border-border" :class="{ 'bg-accent text-primary': choice.language === language }"
				:aria-current="choice.language === language ? 'page' : undefined">{{ choice.label }}</a>
		</nav>
		<select aria-label="Documentation version" class="docs-select max-w-full"
			:value="guidePath(language, version, id)" @change="openSelection">
			<template v-if="language === 'typescript'">
			<option :selected="version === 'main'" :value="hasArticle ? guidePath(language, 'main', id) : 'unavailable-main'" :disabled="!hasArticle">main · development</option>
			<option v-for="tag in versions" :key="tag.version" :selected="version === tag.version" :disabled="!tag.ids.includes(id)"
				:value="tag.ids.includes(id) ? guidePath(language, tag.version, id) : 'unavailable-' + tag.version">
				{{ tag.version }} · {{ tag.ids.includes(id) ? 'release' : 'page unavailable' }}
			</option>
			</template>
			<option v-if="language === 'python'" :value="guidePath(language, version, id)">{{ version }} · Developer preview</option>
			<option v-for="release in language === 'python' ? [] : guideVersions" :key="release" :selected="version === release" :value="guidePath(language, release, id)">
				{{ release }} · {{ language === 'typescript' ? 'Notes' : 'guide' }}
			</option>
		</select>
		<a class="text-primary underline underline-offset-4" :href="source">Source</a>
		<a class="ml-auto text-primary hover:underline" :href="guidePath(language, version, 'book')">Read as a book</a>
	</div>
	<nav class="mb-5 flex flex-wrap items-center gap-x-4 gap-y-2" aria-label="Breadcrumb">
		<a :href="navigation.chapter.first.href" data-docs-navigation class="text-sm font-semibold text-primary hover:underline">
			Chapter {{ navigation.current.number }} · {{ navigation.chapter.label }}
		</a>
		<span class="text-sm text-muted-fg" aria-current="page">{{ navigation.current.position }} · {{ navigation.current.label }}</span>
		<DocsSearch v-if="version !== 'main'" :language="language" :version="version" trigger />
	</nav>
	<details v-if="version !== 'main'" class="mb-5 border-b border-border pb-3 lg:hidden">
		<summary class="cursor-pointer text-sm font-semibold">Table of contents</summary>
		<div class="mt-3"><GuideContents :navigation="navigation" /></div>
	</details>
</template>
