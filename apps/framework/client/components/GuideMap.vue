<script setup lang="ts">
import type { FrameworkLanguage } from '../editionGuideTypes';
import { guideIndex } from '../generated/guide-index';
import { availableGroups, firstSteps, guidePath, orientation } from '../guideNavigation';

defineProps<{ language: FrameworkLanguage; version: string }>();
</script>

<template>
	<section class="my-6 rounded-xl border border-border p-5 text-sm leading-6" aria-labelledby="framework-orientation">
		<h2 id="framework-orientation" class="text-lg font-semibold">Follow a request through the app</h2>
		<p class="mt-2 text-muted-fg">{{ orientation }}</p>
		<ol class="my-4 grid list-decimal gap-x-6 gap-y-1 pl-5 sm:grid-cols-2">
			<li v-for="[id, label] in firstSteps" :key="id">
				<a class="text-primary hover:underline" :href="guidePath(language, version, id)">{{ label }}</a>
			</li>
		</ol>
		<a class="text-primary underline underline-offset-4" :href="version === 'main' ? '/framework/llms.txt' : guidePath(language, version, 'llms.txt')">Markdown index for coding agents</a>
		<details class="mt-4 border-t border-border pt-3">
			<summary class="cursor-pointer font-semibold">Browse by service</summary>
			<div v-for="group in availableGroups(version)" :key="group.label" class="mt-4">
				<h3 class="font-semibold">{{ group.label }}</h3>
				<div class="flex flex-wrap gap-x-4 gap-y-1">
					<a v-for="id in group.ids" :key="id" class="text-primary hover:underline" :href="guidePath(language, version, id)">{{ guideIndex[id] }}</a>
				</div>
			</div>
		</details>
	</section>
</template>
