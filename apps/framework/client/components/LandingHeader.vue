<script setup lang="ts">
import { DomDropdown } from '@getdom/studio/vue';
import { Code2, Menu, Search } from '@lucide/vue';
import { frameworkNavigation, guideNavigation, mobileLandingNavigation, serviceNavigation } from '../landing';

const emit = defineEmits<{
	navigate: [target: string];
	openSearch: [];
}>();

/**
 * Opens the documentation destination selected from landing navigation.
 *
 * @param target - Stable documentation article identifier.
 */
function selectNavigation(target: string): void {
	emit('navigate', target);
}
</script>

<template>
	<div class="landing-header" role="region" aria-label="Framework tools">
		<div class="landing-header-row">
			<div class="landing-mobile-navigation">
				<DomDropdown
					:items="mobileLandingNavigation"
					:show-indicator="false"
					label="Browse framework"
					trigger-class="landing-icon-button"
					width="min-w-[17rem]"
					@select="selectNavigation"
				>
					<template #trigger>
						<Menu :size="19" aria-hidden="true" />
						<span>Browse framework</span>
					</template>
				</DomDropdown>
			</div>

			<nav class="landing-navigation" aria-label="Framework navigation">
				<a class="landing-navigation-link" href="/framework/learn" data-docs-navigation>Learn</a>
				<DomDropdown
					:items="frameworkNavigation"
					label="Overview"
					trigger-class="landing-navigation-trigger"
					width="min-w-[14rem]"
					@select="selectNavigation"
				/>
				<DomDropdown
					:items="guideNavigation"
					label="Guides"
					trigger-class="landing-navigation-trigger"
					width="min-w-[17rem]"
					@select="selectNavigation"
				/>
				<DomDropdown
					:items="serviceNavigation"
					label="Services"
					trigger-class="landing-navigation-trigger"
					width="min-w-[17rem]"
					@select="selectNavigation"
				/>
				<a class="landing-navigation-link" href="/framework/docs/dock" data-docs-navigation>Dock</a>
				<a class="landing-navigation-link" href="/framework/docs/api-reference" data-docs-navigation>API</a>
			</nav>

			<div class="landing-header-actions">
				<button class="landing-search-trigger" type="button" aria-label="Search documentation" @click="$emit('openSearch')">
					<Search :size="17" aria-hidden="true" />
					<span>Search the docs…</span>
					<kbd>⌘K</kbd>
				</button>
				<button class="landing-mobile-search" type="button" aria-label="Search documentation" @click="$emit('openSearch')">
					<Search :size="18" aria-hidden="true" />
				</button>
				<a class="landing-github-link" href="/framework/llms.txt" aria-label="AI docs">
					<Code2 :size="19" aria-hidden="true" />
					<span>AI docs</span>
				</a>
			</div>
		</div>
	</div>
</template>
