<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import type { GuideNavigation } from '../guideNavigation';

const props = defineProps<{ navigation: GuideNavigation }>();
const directory = computed(() => {
	const topics = props.navigation.groups.flatMap(group => group.topics);
	return topics.find(topic => topic.id === 'public-contracts') ?? topics.find(topic => topic.id === 'api-reference');
});
const contents = ref<HTMLElement>();

/** Reveal a deep topic inside the sidebar without moving the article or stealing focus. */
async function revealTopic(): Promise<void> {
	await nextTick();
	const nav = contents.value;
	const current = nav?.querySelector<HTMLElement>('[aria-current="page"]');
	if (!nav || !current) return;
	const box = nav.getBoundingClientRect();
	const item = current.getBoundingClientRect();
	if (item.top < box.top || item.bottom > box.bottom) nav.scrollTop += item.top - box.top - box.height / 2;
}

onMounted(revealTopic);
watch(() => props.navigation.current.id, revealTopic);
</script>

<template>
	<nav ref="contents" aria-label="Table of contents" class="guide-contents">
		<a v-if="directory" class="mb-5 block rounded-lg border border-border px-3 py-2 text-sm font-semibold text-primary hover:bg-muted"
			:href="directory.href" data-docs-navigation>Services and contracts →</a>
		<h2 class="docs-sidebar-heading mb-3 px-2">Contents</h2>
		<ol>
			<li v-for="group in navigation.groups" :key="group.label" class="mb-1">
				<a :href="group.first.href" data-docs-navigation class="guide-chapter"
					:aria-current="group.number === navigation.current.number ? 'location' : undefined">
					<span class="font-mono text-xs tabular-nums">{{ String(group.number).padStart(2, '0') }}</span>
					{{ group.label }}
				</a>
				<ol v-if="group.number === navigation.current.number" class="mt-1 mb-3 ml-4 border-l border-border pl-2">
					<li v-for="topic in group.topics" :key="topic.id">
						<a class="docs-sidebar-link" :class="{ 'is-active': topic.id === navigation.current.id }"
							:href="topic.href" data-docs-navigation :aria-current="topic.id === navigation.current.id ? 'page' : undefined">
							{{ topic.label }}
						</a>
					</li>
				</ol>
			</li>
		</ol>
	</nav>
</template>
