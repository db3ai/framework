<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { FrameworkLanguage } from '../editionGuideTypes';
import type { GuideNavigation } from '../guideNavigation';
import DocsHeader from './DocsHeader.vue';
import DocsSearch from './DocsSearch.vue';
import DocsSidebar from './DocsSidebar.vue';

const props = defineProps<{
	navigation: GuideNavigation;
	language: FrameworkLanguage;
	version: string;
	activePackage?: string;
}>();
defineEmits<{ selectPackage: [packageName: string] }>();
const navigationOpen = ref(false);
const searchOpen = ref(false);

/** Dismiss the mobile contents drawer even when focus remains on the opener. */
function dismissNavigation(event: KeyboardEvent): void {
	if (event.key === 'Escape') navigationOpen.value = false;
}

onMounted(() => window.addEventListener('keydown', dismissNavigation));
onBeforeUnmount(() => window.removeEventListener('keydown', dismissNavigation));
watch(() => props.navigation.current.id, () => {
	navigationOpen.value = false;
	searchOpen.value = false;
});
</script>

<template>
	<DocsHeader
		:start-href="navigation.groups[0]!.first.href"
		@open-navigation="navigationOpen = true"
		@open-search="searchOpen = true"
	/>
	<div class="docs-workspace">
		<DocsSidebar
			:navigation="navigation"
			:active-package="activePackage"
			:open="navigationOpen"
			@close="navigationOpen = false"
			@select-package="$emit('selectPackage', $event)"
		/>
		<main id="main" tabindex="-1" class="min-w-0 border-border xl:border-r">
			<slot />
		</main>
		<aside class="docs-context-rail">
			<slot name="context" />
		</aside>
	</div>
	<DocsSearch v-model:open="searchOpen" :language="language" :version="version" />
</template>
