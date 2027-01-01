<script setup lang="ts">
import RunExample from './RunExample.vue';
import { ExternalLink, FileCode2, Package } from '@lucide/vue';
import type { DocArticle } from '../docs';
import { guidePath } from '../guideNavigation';
import DocsSectionLinks from './DocsSectionLinks.vue';

const props = defineProps<{
	version?: string;
	article: DocArticle;
	relatedArticles: DocArticle[];
}>();

/** Keep sidebar links and Markdown downloads on the selected reference snapshot. */
function documentationPath(id: string): string {
	return guidePath('typescript', props.version ?? 'main', id);
}

/**
 * Presents repository paths relative to their owning package when possible.
 *
 * @param sourcePath - Full repository-relative source path.
 * @returns Compact source label for the context rail.
 */
function displaySourcePath(sourcePath: string): string {
	return sourcePath.replace(/^packages\/[^/]+\//, '');
}
</script>

<template>
	<RunExample v-if="['validation', 'package-pure', 'add-a-service'].includes(article.id)" :key="article.id" :id="article.id" />
	<section>
		<h2>On this page</h2>
		<DocsSectionLinks :article="article" :version="version" />
	</section>

	<section>
		<h2>Package</h2>
		<a class="context-link is-primary" :href="documentationPath(article.id)" data-docs-navigation>
			<Package :size="16" aria-hidden="true" />
			{{ article.packageName }}
		</a>
	</section>

	<section>
		<h2>Page formats</h2>
		<a
			class="context-link is-primary"
			:href="`${documentationPath(article.id)}.md`"
			target="_blank"
			rel="noreferrer"
		>
			<FileCode2 :size="16" aria-hidden="true" />
			<span>Read as Markdown</span>
			<ExternalLink :size="13" aria-hidden="true" />
		</a>
		<p class="mt-3 break-words text-xs text-muted-fg">{{ displaySourcePath(article.sourcePath) }}</p>
	</section>

	<section v-if="relatedArticles.length">
		<h2>Related guides</h2>
		<ul class="mt-4 space-y-2.5">
			<li v-for="related in relatedArticles" :key="related.id">
				<a :href="documentationPath(related.id)" data-docs-navigation>{{ related.label }}</a>
			</li>
		</ul>
	</section>
</template>
