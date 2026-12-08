<script setup lang="ts">
import { Code2, Menu, Search } from '@lucide/vue';
import { frameworkPackageMetadata } from '../generated/framework-metadata';

defineEmits<{
	openNavigation: [];
	openSearch: [];
}>();

const versionLabel = `v${frameworkPackageMetadata.version}`;
</script>

<template>
	<div class="docs-header" role="region" aria-label="Documentation tools">
		<div class="flex min-w-0 items-center gap-3">
			<button
				class="docs-icon-button docs-mobile-menu"
				type="button"
				aria-label="Open documentation navigation"
				@click="$emit('openNavigation')"
			>
				<Menu :size="18" aria-hidden="true" />
			</button>
			<div class="hidden sm:block">
				<span class="docs-select inline-flex min-w-24 items-center" aria-label="Framework package version">
					{{ versionLabel }}
				</span>
			</div>
		</div>

		<button
			class="docs-search-trigger"
			type="button"
			aria-label="Search documentation"
			@click="$emit('openSearch')"
		>
			<Search :size="17" aria-hidden="true" />
			<span>Search the docs…</span>
			<kbd>⌘K</kbd>
		</button>

		<div class="flex items-center justify-end gap-2">
			<a class="docs-header-link" href="/framework/learn" data-docs-navigation>Learn</a>
			<button
				class="docs-icon-button docs-mobile-search"
				type="button"
				aria-label="Search documentation"
				@click="$emit('openSearch')"
			>
				<Search :size="17" aria-hidden="true" />
			</button>
			<a
				class="docs-header-link"
				href="/framework/llms.txt"
				aria-label="AI docs"
			>
				<Code2 :size="17" aria-hidden="true" />
				<span class="hidden md:inline">AI docs</span>
			</a>
		</div>
	</div>
</template>
