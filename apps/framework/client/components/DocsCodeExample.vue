<script setup lang="ts">
import { highlightCode } from '../codeHighlight';
import { CheckCircle2, Copy, ListChecks } from '@lucide/vue';
import { computed, ref } from 'vue';
import type { DocCodeSample } from '../docs';
import DocsInlineText from './DocsInlineText.vue';

const props = defineProps<{
	sample: DocCodeSample;
}>();

const copiedTarget = ref<'source' | 'output' | ''>('');

const sourceHtml = computed(() => highlightCode(props.sample.code, props.sample.language));
const outputHtml = computed(() => highlightCode(props.sample.output ?? '', props.sample.outputLanguage));

/**
 * Copies one example value and briefly confirms the successful action.
 *
 * @param value - Source or output text copied to the clipboard.
 * @param target - Example region whose copy state should be displayed.
 */
async function copyExample(value: string, target: 'source' | 'output'): Promise<void> {
	await navigator.clipboard.writeText(value);
	copiedTarget.value = target;
	window.setTimeout(() => {
		copiedTarget.value = '';
	}, 1600);
}
</script>

<template>
	<div class="docs-live-example">
		<div class="docs-code-wrap">
			<div class="docs-code-toolbar">
				<span>{{ sample.title }}</span>
				<button class="docs-copy-button" type="button" @click="copyExample(sample.code, 'source')">
					<Copy :size="14" aria-hidden="true" />
					{{ copiedTarget === 'source' ? 'Copied' : 'Copy code' }}
				</button>
			</div>
			<div v-html="sourceHtml" />
		</div>

		<div v-if="sample.output" class="docs-example-output">
			<div class="docs-example-output-toolbar">
				<span>
					<CheckCircle2 :size="15" aria-hidden="true" />
					Tested output
				</span>
				<button class="docs-example-output-copy" type="button" @click="copyExample(sample.output, 'output')">
					<Copy :size="13" aria-hidden="true" />
					{{ copiedTarget === 'output' ? 'Copied' : 'Copy output' }}
				</button>
			</div>
			<div v-html="outputHtml" />
		</div>

		<div v-if="sample.explanation?.length" class="docs-example-explanation">
			<h3>
				<ListChecks :size="16" aria-hidden="true" />
				How it works
			</h3>
			<ol>
				<li v-for="(item, index) in sample.explanation" :key="item">
					<span>{{ index + 1 }}</span>
					<p><DocsInlineText :text="item" /></p>
				</li>
			</ol>
		</div>
	</div>
</template>
