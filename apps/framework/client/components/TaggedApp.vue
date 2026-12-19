<script setup lang="ts">
import { computed } from 'vue';
import type { DocArticle } from '../docs';
import SiteHeader from '../site-header/SiteHeader.vue';
import DocsArticle from './DocsArticle.vue';
import DocsSectionLinks from './DocsSectionLinks.vue';

const props = defineProps<{ id: string; articles: DocArticle[]; version: string }>();
const index = computed(() => props.articles.findIndex(article => article.id === props.id));
const article = computed(() => props.articles[index.value]!);
const navigation = computed(() => ({
	previous: props.articles[index.value - 1] ?? null,
	next: props.articles[index.value + 1] ?? null,
}));
</script>

<template>
	<div class="min-h-screen bg-canvas text-canvas-fg">
		<a class="sr-only focus:not-sr-only" href="#main">Skip to content</a>
		<SiteHeader section="framework" />
		<main id="main" tabindex="-1" class="mx-auto grid max-w-6xl items-start xl:grid-cols-[minmax(0,1fr)_235px]">
			<DocsArticle :article="article" :version="version" :navigation="navigation" />
			<aside class="sticky top-16 hidden max-h-[calc(100vh-4rem)] overflow-auto px-4 py-8 xl:block">
				<h2 class="docs-sidebar-heading">On this page</h2>
				<DocsSectionLinks :article="article" :version="version" />
			</aside>
		</main>
	</div>
</template>
