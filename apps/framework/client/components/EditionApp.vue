<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import type { EditionPage } from '../editionGuideTypes';
import { parseDocumentationRoute } from '../siteRoutes';
import SiteHeader from '../site-header/SiteHeader.vue';
import EditionGuide from './EditionGuide.vue';

defineProps<{ page: EditionPage }>();
const topic = ref('');

/** Uses the current fragment to keep language links on the matching topic. */
function syncTopic(): void {
	topic.value = parseDocumentationRoute(window.location.href).sectionId;
}

onMounted(() => {
	syncTopic();
	window.addEventListener('hashchange', syncTopic);
});

onBeforeUnmount(() => window.removeEventListener('hashchange', syncTopic));
</script>

<template>
	<div class="min-h-screen bg-canvas text-canvas-fg">
		<a class="sr-only focus:not-sr-only" href="#main">Skip to content</a>
		<SiteHeader section="framework" />
		<EditionGuide :page="page" :topic="topic" />
	</div>
</template>
