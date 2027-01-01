<script setup lang="ts">
import ServicePanel from './ServicePanel.vue';
import RunExample from './RunExample.vue';
import DocsLayout from './DocsLayout.vue';
import GuidePager from './GuidePager.vue';
import { guideNavigation } from '../guideNavigation';
import GuideSwitcher from './GuideSwitcher.vue';
import GuideMap from './GuideMap.vue';
import { computed } from 'vue';
import type { EditionPage } from '../editionGuideTypes';
import { editionMarkdownPath, editionSwitches } from '../editionGuides';
import { documentationPath, editionPath } from '../siteRoutes';

const props = defineProps<{ page: EditionPage; topic: string }>();
const choices = computed(() => editionSwitches(props.page, props.topic));
const release = computed(() => props.page.release);
const navigation = computed(() => guideNavigation(release.value.language, release.value.version, props.page.section.id));
const runnable = computed(() => release.value.language === 'typescript' && ['validation', 'package-pure', 'add-a-service'].includes(props.page.section.id));
const overview = computed(() => navigation.value.chapter.first.id === props.page.section.id
	&& ['getting-started', 'handle-requests', 'authentication-and-security', 'handle-data', 'realtime', 'workflows', 'ai', 'cloud'].includes(props.page.section.id));

/** Links within the current edition release. */
function guidePath(section: string, topic = ''): string {
	return editionPath(release.value.language, release.value.version, section, topic);
}
</script>

<template>
	<DocsLayout :navigation="navigation" :language="release.language" :version="release.version">
		<article class="docs-article">
			<GuideSwitcher :id="page.section.id" :language="release.language" :version="release.version" :choices="choices" :navigation="navigation" />
			<header class="docs-article-header">
				<h1>{{ page.section.title }}</h1>
				<p>{{ page.section.description }}</p>
				<p v-if="page.section.id === 'getting-started' && release.language === 'typescript' && release.version === '0.1.0'" class="mt-4 text-sm">
					The installation examples use the 0.1 preview kit or its source checkout.
				</p>
			</header>
			<ServicePanel :id="page.section.id" :language="release.language" :version="release.version"
				:gap="page.section.description.includes('no dedicated guide')" :example="page.section.topics[0]?.id" />

			<RunExample v-if="runnable" :id="page.section.id" class="mt-6 xl:hidden" />
			<nav v-if="overview" class="my-6" aria-label="In this chapter">
				<h2 class="docs-sidebar-heading">In this chapter</h2>
				<ol class="mt-3 grid gap-x-4 gap-y-2 sm:grid-cols-2">
					<li v-for="item in navigation.chapter.topics.slice(1)" :key="item.id">
						<a class="flex gap-2 text-sm text-primary hover:underline" :href="item.href">
							<span class="font-mono text-xs leading-5 text-muted-fg">{{ item.number }}.{{ item.position }}</span>{{ item.label }}
						</a>
					</li>
				</ol>
			</nav>
			<GuideMap v-if="release.language !== 'python' && ['welcome', 'app', 'getting-started'].includes(page.section.id)" :language="release.language" :version="release.version" />
			<details class="mb-8 border-y border-border py-4 xl:hidden">
				<summary class="cursor-pointer text-sm font-semibold">{{ page.section.topics.length ? 'On this page' : 'Page formats' }}</summary>
				<nav v-if="page.section.topics.length" aria-label="Guide topics" class="mt-4 space-y-3 text-xs leading-5">
					<a v-for="item in page.section.topics" :key="item.id" :href="guidePath(page.section.id, item.id)" class="block text-muted-fg hover:text-primary">{{ item.title }}</a>
				</nav>
				<div class="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
					<a class="text-primary underline underline-offset-4" :href="editionMarkdownPath(page)">Read as Markdown</a>
					<a v-if="release.language === 'typescript'" class="text-primary underline underline-offset-4" :href="documentationPath('api-reference')">TypeScript API reference</a>
				</div>
			</details>
			<details v-if="overview && page.section.topics.length > 10 && page.section.id !== 'cloud'" class="my-6 border-y border-border py-4"
				:open="page.section.topics.some(item => item.id === topic)">
				<summary class="cursor-pointer font-semibold">Read the full chapter on one page</summary>
				<div class="edition-markdown" v-html="page.section.html" />
			</details>
			<div v-else class="edition-markdown" v-html="page.section.html" />
			<GuidePager :navigation="navigation" />
		</article>
		<template #context>
			<RunExample v-if="runnable" :id="page.section.id" />
			<section v-if="page.section.topics.length">
				<h2>On this page</h2>
				<nav aria-label="Guide topics" class="mt-4 space-y-3">
					<a v-for="item in page.section.topics" :key="item.id" :href="guidePath(page.section.id, item.id)"
						:class="{ 'is-subsection': item.depth === 3, 'font-semibold text-primary': topic === item.id }">
						{{ item.title }}
					</a>
				</nav>
			</section>
			<section>
				<h2>Page formats</h2>
				<a class="context-link is-primary" :href="editionMarkdownPath(page)">Read as Markdown</a>
				<a v-if="release.language === 'typescript'" class="context-link is-primary" :href="documentationPath('api-reference')">TypeScript API reference</a>
			</section>
		</template>
	</DocsLayout>
</template>
