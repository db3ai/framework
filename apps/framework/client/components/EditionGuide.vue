<script setup lang="ts">
import GuideSwitcher from './GuideSwitcher.vue';
import GuideMap from './GuideMap.vue';
import { computed } from 'vue';
import type { EditionPage } from '../editionGuideTypes';
import { editionMarkdownPath, editionSwitches } from '../editionGuides';
import { documentationPath, editionPath } from '../siteRoutes';

const props = defineProps<{ page: EditionPage; topic: string }>();
const choices = computed(() => editionSwitches(props.page, props.topic));
const release = computed(() => props.page.release);

/** Links within the current edition release. */
function guidePath(section: string, topic = ''): string {
	return editionPath(release.value.language, release.value.version, section, topic);
}
</script>

<template>
	<div class="mx-auto grid min-w-0 max-w-[1480px] lg:grid-cols-[225px_minmax(0,1fr)] xl:grid-cols-[245px_minmax(0,1fr)_235px]">
		<nav aria-label="Edition sections" class="hidden border-border p-4 lg:sticky lg:block lg:top-16 lg:h-[calc(100vh-4rem)] lg:overflow-auto lg:border-r lg:px-5 lg:pt-8">
			<ul class="flex flex-wrap gap-1 lg:grid">
				<li v-if="release.language !== 'python'"><a :href="guidePath('app')" class="docs-sidebar-link" :class="{ 'is-active': page.section.id === 'app' }">App &amp; services</a></li>
				<li v-for="section in release.sections" :key="section.id">
					<a :href="guidePath(section.id)" class="docs-sidebar-link" :class="{ 'is-active': section.id === page.section.id }"
						:aria-current="section.id === page.section.id ? 'page' : undefined">
						{{ section.title }}
					</a>
				</li>
			</ul>
		</nav>
		<main id="main" tabindex="-1" class="docs-article min-w-0 pb-14">
			<header class="docs-article-header">
				<GuideSwitcher :id="page.section.id" :language="release.language" :version="release.version" :choices="choices" :sections="release.sections" />
				<div class="docs-breadcrumb">
					<span>{{ release.label }}</span>
					<span :title="release.version">{{ release.versionLabel }}</span>
				</div>
				<h1>{{ page.section.title }}</h1>
				<p>{{ page.section.description }}</p>
				<p v-if="page.section.id === 'getting-started' && release.language === 'typescript'" class="mt-4 text-sm">
					The installation examples use the 0.1 preview kit or its source checkout.
				</p>
				<div class="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
					<a class="text-primary underline underline-offset-4" :href="editionMarkdownPath(page)">Read as Markdown</a>
					<a v-if="release.language === 'typescript'" class="text-primary underline underline-offset-4" :href="documentationPath('api-reference')">TypeScript API reference</a>
				</div>
			</header>

			<GuideMap v-if="release.language !== 'python' && ['welcome', 'app', 'getting-started'].includes(page.section.id)" :language="release.language" :version="release.version" />
			<details v-if="page.section.topics.length" class="my-5 border-y border-border p-3 xl:hidden">
				<summary class="cursor-pointer font-medium">On this page</summary>
				<nav aria-label="Guide topics" class="grid gap-2 py-3 text-sm">
					<a v-for="item in page.section.topics" :key="item.id" :href="guidePath(page.section.id, item.id)" class="text-primary">{{ item.title }}</a>
				</nav>
			</details>
			<div class="edition-markdown" v-html="page.section.html" />
		</main>
		<aside v-if="page.section.topics.length" class="sticky top-16 hidden max-h-[calc(100vh-4rem)] overflow-auto border-l border-border px-5 py-8 xl:block">
			<h2 class="docs-sidebar-heading">On this page</h2>
			<nav aria-label="Guide topics" class="mt-4 grid gap-2 text-sm leading-5 text-muted-fg">
				<a v-for="item in page.section.topics" :key="item.id" :href="guidePath(page.section.id, item.id)"
					:class="{ 'pl-3': item.depth === 3, 'font-semibold text-primary': topic === item.id }">
					{{ item.title }}
				</a>
			</nav>
		</aside>
	</div>
</template>
