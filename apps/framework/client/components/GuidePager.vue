<script setup lang="ts">
import { ArrowLeft, ArrowRight } from '@lucide/vue';
import type { GuideNavigation } from '../guideNavigation';

defineProps<{ navigation: GuideNavigation }>();
</script>

<template>
	<nav class="docs-page-navigation" aria-label="Adjacent documentation pages">
		<a v-if="navigation.previous" class="docs-page-link" rel="prev" :href="navigation.previous.href" data-docs-navigation>
			<ArrowLeft :size="18" aria-hidden="true" />
			<span><small>Previous · {{ navigation.previous.chapter }}</small><strong>{{ navigation.previous.label }}</strong></span>
		</a>
		<span v-else />
		<a v-if="navigation.next" class="docs-page-link text-right" rel="next" :href="navigation.next.href" data-docs-navigation>
			<span><small>Next · {{ navigation.next.chapter }}</small><strong>{{ navigation.next.label }}</strong></span>
			<ArrowRight :size="18" aria-hidden="true" />
		</a>
	</nav>
</template>
