<script setup lang="ts">
import { computed } from 'vue';
import { docArticles, findArticle, type DocArticle } from '../docs';
import DocsArticle from './DocsArticle.vue';
import DocsOnThisPage from './DocsOnThisPage.vue';
import DocsLayout from './DocsLayout.vue';
import { guideNavigation } from '../guideNavigation';

const props = defineProps<{
	article: DocArticle;
}>();
const emit = defineEmits<{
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
	<DocsLayout language="typescript" version="main" :navigation="navigation" :active-package="article.packageName" @select-package="selectPackage">
		<DocsArticle :article="article" :navigation="navigation" />
		<template #context>
			<DocsOnThisPage :article="article" :related-articles="relatedArticles" />
		</template>
	</DocsLayout>
</template>
