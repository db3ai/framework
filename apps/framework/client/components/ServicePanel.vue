<script setup lang="ts">
import { computed } from 'vue';
import type { FrameworkLanguage } from '../editionGuideTypes';
import { guidePath } from '../guideNavigation';
import { serviceDirectory, serviceFor } from '../serviceDirectory';

const props = defineProps<{
	id: string;
	language: FrameworkLanguage;
	version: string;
	example?: string;
	testPath?: string;
	gap?: boolean;
}>();
const directory = computed(() => serviceDirectory(props.language, props.version));
const service = computed(() => {
	const profile = serviceFor(props.id);
	return profile && directory.value.find(item => item.guide === profile.guide);
});
const reference = computed(() => props.version === 'main' || props.version.startsWith('v'));
const directoryId = computed(() => props.version.startsWith('v') ? 'api-reference' : 'public-contracts');
</script>

<template>
	<section v-if="id === directoryId" class="my-7" aria-label="Service directory">
		<a v-if="!version.startsWith('v')" :href="guidePath(language, version, 'add-a-service')" data-docs-navigation
			class="mb-5 inline-block font-semibold text-primary hover:underline">Build your own service →</a>
		<p v-if="!reference" class="mb-4 text-sm text-muted-fg">These are framework responsibilities. Each guide explains what this edition supports. Reference links open related examples where a full API is unavailable.</p>
		<template v-for="(item, i) in directory" :key="item.guide">
			<h2 v-if="item.chapter !== directory[i - 1]?.chapter" class="docs-sidebar-heading mt-6 mb-2">{{ item.chapter }}</h2>
			<div class="flex break-inside-avoid items-baseline gap-4 border-t border-border py-3 text-sm">
				<a :href="item.href" data-docs-navigation class="flex-1 hover:underline">
					<strong class="text-primary">{{ item.name }}</strong>
					<span class="mt-1 block leading-5 text-muted-fg">{{ item.action }}</span>
				</a>
				<a v-if="item.reference" :href="item.reference" data-docs-navigation class="text-primary hover:underline">{{ reference ? 'Contract' : 'Reference' }} →</a>
			</div>
		</template>
	</section>
	<section v-else-if="service && !gap" class="my-6 rounded-xl border border-border p-5 text-sm leading-6" aria-label="Service contract">
		<div class="mb-3 flex flex-wrap items-center justify-between gap-2">
			<strong class="text-base">{{ service.name }} · {{ reference ? 'Service contract' : 'Service overview' }}</strong>
			<a :href="guidePath(language, version, directoryId)" data-docs-navigation class="text-primary hover:underline">All services</a>
		</div>
		<dl class="grid gap-x-5 gap-y-1 sm:grid-cols-[auto_1fr]">
			<dt class="font-semibold">You provide</dt><dd>{{ service.input }}</dd>
			<dt class="font-semibold">What it does</dt><dd>{{ service.action }}</dd>
			<dt class="font-semibold">Your role</dt><dd>{{ service.policy }}</dd>
		</dl>
		<nav v-if="id !== service.guide || service.reference || example || testPath" class="mt-4 flex flex-wrap gap-x-5 gap-y-2 border-t border-border pt-3 text-primary" aria-label="Service resources">
			<a v-if="id !== service.guide" :href="service.href" data-docs-navigation class="hover:underline">Guide</a>
			<a v-if="service.reference && id !== service.api" :href="service.reference" data-docs-navigation class="hover:underline">{{ reference ? 'API contract' : 'Related reference' }}</a>
			<a v-if="example && id !== service.api" :href="guidePath(language, version, id, example)" data-docs-navigation class="hover:underline">Example</a>
			<a v-if="id === service.api && reference && example" :href="guidePath(language, version, id, example)" data-docs-navigation class="hover:underline">Declarations</a>
			<a v-if="testPath && version === 'main'" :href="'https://github.com/db3ai/framework/blob/main/' + testPath" class="hover:underline">Behaviour test</a>
		</nav>
	</section>
</template>
