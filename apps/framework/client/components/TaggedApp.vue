<script setup lang="ts">
import RunExample from './RunExample.vue';
import GuideContents from './GuideContents.vue';
import { guideNavigation } from '../guideNavigation';
import { computed } from 'vue';
import type { DocArticle } from '../docs';
import SiteHeader from '../site-header/SiteHeader.vue';
import DocsArticle from './DocsArticle.vue';
import DocsSectionLinks from './DocsSectionLinks.vue';

const props = defineProps<{ id: string; articles: DocArticle[]; version: string }>();
const index = computed(() => props.articles.findIndex(article => article.id === props.id));
const article = computed(() => props.articles[index.value]!);
const navigation = computed(() => guideNavigation('typescript', props.version, props.id));
</script>

<template>
	<div class="min-h-screen bg-canvas text-canvas-fg">
		<a class="sr-only focus:not-sr-only" href="#main">Skip to content</a>
		<SiteHeader section="framework" />
		<main id="main" tabindex="-1" class="mx-auto grid max-w-[1480px] items-start lg:grid-cols-[270px_minmax(0,1fr)] xl:grid-cols-[270px_minmax(0,1fr)_235px]">
			<aside class="guide-sidebar"><GuideContents :navigation="navigation" /></aside>
			<DocsArticle :article="article" :version="version" :navigation="navigation" />
			<aside class="sticky top-16 hidden max-h-[calc(100vh-4rem)] overflow-auto px-4 py-8 xl:block">
				<RunExample v-if="['validation', 'package-pure'].includes(article.id)" :id="article.id" />
				<h2 class="docs-sidebar-heading">On this page</h2>
				<DocsSectionLinks :article="article" :version="version" />
			</aside>
		</main>
	</div>
</template>
