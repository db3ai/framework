<script setup lang="ts">
import { computed } from 'vue';
import { articleNavigation, docArticles, findArticle, navigationGroups, type DocArticle } from '../docs';
import DocsArticle from './DocsArticle.vue';
import DocsOnThisPage from './DocsOnThisPage.vue';
import DocsSidebar from './DocsSidebar.vue';
import GlobalDocsRail from './GlobalDocsRail.vue';

const props = defineProps<{
	article: DocArticle;
	navigationOpen: boolean;
}>();
const emit = defineEmits<{
	close: [];
	select: [article: DocArticle];
}>();

const groups = computed(() => navigationGroups(
	props.article.area,
	props.article.area === 'api' ? props.article.packageName : undefined,
));
const adjacentArticles = computed(() => articleNavigation(props.article));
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
		<GlobalDocsRail :active-area="article.area" />
		<DocsSidebar
			:active-article-id="article.id"
			:active-package="article.packageName"
			:groups="groups"
			:open="navigationOpen"
			@close="emit('close')"
			@select-package="selectPackage"
		/>
		<main id="main" tabindex="-1" class="min-w-0 border-border xl:border-r">
			<DocsArticle :article="article" :navigation="adjacentArticles" />
		</main>
		<DocsOnThisPage :article="article" :related-articles="relatedArticles" />
	</div>
</template>
