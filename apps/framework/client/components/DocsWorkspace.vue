<script setup lang="ts">
import { computed } from 'vue';
import { docArticles, findArticle, type DocArticle } from '../docs';
import DocsArticle from './DocsArticle.vue';
import DocsOnThisPage from './DocsOnThisPage.vue';
import DocsSidebar from './DocsSidebar.vue';
import { guideNavigation } from '../guideNavigation';

const props = defineProps<{
	article: DocArticle;
	navigationOpen: boolean;
}>();
const emit = defineEmits<{
	close: [];
	select: [article: DocArticle];
}>();

const navigation = computed(() => guideNavigation('typescript', 'main', props.article.id));
const relatedArticles = computed(() => (props.article.relatedIds ?? [])
	.map(id => findArticle(id))
	.filter((article): article is DocArticle => Boolean(article)));

/** Opens the first registered article belonging to the selected package. */
function selectPackage(packageName: string): void {
	const article = docArticles.find(candidate => candidate.packageName === packageName);

	if (article) emit('select', article);
}
</script>

<template>
	<div class="docs-workspace">
		<DocsSidebar
			:navigation="navigation"
			:active-package="article.packageName"
			:open="navigationOpen"
			@close="emit('close')"
			@select-package="selectPackage"
		/>
		<main id="main" tabindex="-1" class="min-w-0 border-border xl:border-r">
			<DocsArticle :article="article" :navigation="navigation" />
		</main>
		<DocsOnThisPage :article="article" :related-articles="relatedArticles" />
	</div>
</template>
