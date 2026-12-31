<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type { FrameworkLanguage } from '../editionGuideTypes';
import { editionLinks, guideVersions } from '../generated/edition-links';
import { guideIndex, versions } from '../generated/guide-index';
import { availableGroups, guidePath, pythonGuideSection } from '../guideNavigation';

const props = defineProps<{
	id: string;
	language: FrameworkLanguage;
	version: string;
	sourcePath?: string;
	sections?: { id: string; title: string }[];
	choices?: { language: FrameworkLanguage; href: string; sectionOverview: boolean }[];
}>();

const catalogue = computed(() => props.language === 'python' ? [] : availableGroups(props.version));
const hasArticle = computed(() => Object.hasOwn(guideIndex, props.id));
const returnVersion = ref(versions.find(tag => tag.version === 'v' + props.version && tag.ids.includes(props.id))?.version ?? 'main');

// Static pages use their canonical URL during SSR. Only accept a known return release after hydration.
onMounted(() => {
	const target = new URLSearchParams(window.location.search).get('ts');
	if (target && versions.some(tag => tag.version === target && tag.ids.includes(props.id))) returnVersion.value = target;
});

const source = computed(() => {
	const base = 'https://github.com/db3ai/framework';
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

/** Direct service links return to the reference, while long guide sections retain their topics. */
function languagePath(language: FrameworkLanguage, version: string): string {
	if (language === props.language) return guidePath(language, props.version, props.id);
	if (language === 'python') return guidePath(language, version, pythonGuideSection(props.id));
	if (props.language === 'python') return guidePath(language, version, props.id);
	if (language === 'typescript' && hasArticle.value && (props.id !== 'ai' || returnVersion.value !== 'main')) {
		return guidePath(language, returnVersion.value, props.id);
	}
	const matching = guideVersions.find(candidate => 'v' + candidate === props.version);
	const path = props.choices?.find(choice => choice.language === language)?.href ?? guidePath(language, matching ?? version, props.id);
	const tag = props.language === 'typescript' ? props.version : returnVersion.value;
	if (language === 'typescript' || !tag.startsWith('v')) return path;
	return path.replace(/(?=#|$)/, '?ts=' + tag);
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
		<a class="text-primary underline underline-offset-4" :href="source">{{ language === 'typescript' ? 'Source' : 'v' + version + ' · source' }}</a>
		<select class="docs-select min-w-0 max-w-full flex-1 basis-40" aria-label="Find a topic" value="" @change="openSelection">
			<option value="">Find a topic…</option>
			<optgroup v-if="sections" label="Edition guides">
				<option v-for="section in sections" :key="section.id" :value="guidePath(language, version, section.id)">{{ section.title }}</option>
			</optgroup>
			<optgroup v-for="group in catalogue" :key="group.label" :label="group.label">
				<option v-for="target in group.ids" :key="target" :value="guidePath(language, version, target)">{{ guideIndex[target] }}</option>
			</optgroup>
		</select>
	</div>
</template>
