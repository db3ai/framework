<script setup lang="ts">
import DocsLayout from './DocsLayout.vue';
import { guideNavigation } from '../guideNavigation';
import { computed } from 'vue';
import type { DocArticle } from '../docs';
import SiteHeader from '../site-header/SiteHeader.vue';
import DocsArticle from './DocsArticle.vue';
import DocsOnThisPage from './DocsOnThisPage.vue';

const props = defineProps<{ id: string; articles: DocArticle[]; version: string }>();
const index = computed(() => props.articles.findIndex(article => article.id === props.id));
const article = computed(() => props.articles[index.value]!);
const navigation = computed(() => guideNavigation('typescript', props.version, props.id));
</script>

<template>
	<div class="min-h-screen bg-canvas text-canvas-fg">
		<a class="sr-only focus:not-sr-only" href="#main">Skip to content</a>
		<SiteHeader section="framework" />
		<DocsLayout language="typescript" :version="version" :navigation="navigation">
			<DocsArticle :article="article" :version="version" :navigation="navigation" />
			<template #context>
				<DocsOnThisPage :article="article" :version="version" :related-articles="[]" />
			</template>
		</DocsLayout>
	</div>
</template>
