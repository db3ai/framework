<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { SANDBOX_FRAME, sandboxDocument, type SandboxMessage } from './sandboxFrame';

/**
 * Hands a file's bytes to a sandbox frame running `script`, which reads (and may draw) them.
 * Emits `done` with the frame's answer, which is untrusted data, or `failed`. With `hidden`
 * the frame only reads, and the viewer shows the answer itself.
 */
const props = defineProps<{ script: string; bytes: Blob; title: string; frameStyle?: string; hidden?: boolean }>();
const emit = defineEmits<{ done: [result: unknown]; failed: [] }>();
const frame = ref<HTMLIFrameElement | null>(null);
const page = computed(() => sandboxDocument(new URL(props.script, location.href).href, props.frameStyle));

/** Answers only the frame this component made. */
async function heard(event: MessageEvent<SandboxMessage>): Promise<void> {
	if (!frame.value || event.source !== frame.value.contentWindow) return;
	const message = event.data;
	if (message?.db3Sandbox === 'ready') {
		const buffer = await props.bytes.arrayBuffer();
		frame.value?.contentWindow?.postMessage(buffer, '*', [buffer]);
	} else if (message?.db3Sandbox === 'done') emit('done', message.result);
	else if (message?.db3Sandbox === 'failed') emit('failed');
}

onMounted(() => { addEventListener('message', heard); });
onBeforeUnmount(() => { removeEventListener('message', heard); });
</script>

<template>
	<iframe ref="frame" :class="hidden ? 'hidden' : 'min-h-0 w-full flex-1 border-0 bg-muted'" :srcdoc="page" :title="title" :sandbox="SANDBOX_FRAME" referrerpolicy="no-referrer" />
</template>
