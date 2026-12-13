<script setup lang="ts">
/** Docs example: the AI prompt box; sent messages show as the Markdown people typed. */
import { ref } from 'vue';
import { AiPrompt, MarkdownView } from '@db3.ai/console';

const emit = defineEmits<{ send: [text: string] }>();
const draft = ref('');
const sent = ref<string[]>([]);

function send() {
	const text = draft.value.trim();
	if (!text) return;
	sent.value.push(text);
	emit('send', text);
	draft.value = '';
}
</script>

<template>
	<MarkdownView v-for="(text, index) in sent" :key="index" :text="text" />
	<AiPrompt v-model="draft" placeholder="Ask AI…" :can-send="Boolean(draft.trim())" @submit="send" />
</template>
