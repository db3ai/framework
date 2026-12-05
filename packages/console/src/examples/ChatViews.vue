<script setup lang="ts">
/** Docs example: a chat reply whose view links open the files an agent wrote. */
import { ref } from 'vue';
import { MarkdownView, ViewPanel, fileViewKind, type ViewRef } from '@db3.ai/console';

const props = defineProps<{ projectId: string; reply: string; chatTitles: Map<string, string> }>();
const emit = defineEmits<{ 'open-chat': [conversationId: string] }>();

const kinds = [fileViewKind({
	url: id => `/api/projects/${props.projectId}/files/${id}`,
	// Words beside each version in the picker: the chat that wrote it.
	describeVersion: version => props.chatTitles.get(version.conversation ?? ''),
	// Follow the version on screen to its chat.
	shown: (_file, version) => { if (version.conversation) emit('open-chat', version.conversation); },
})];
const open = ref<ViewRef | null>(null);
</script>

<template>
	<MarkdownView :text="reply" @open-view="open = $event" />
	<ViewPanel v-if="open" :view="open" :kinds="kinds" @close="open = null" @open-view="open = $event" />
</template>
