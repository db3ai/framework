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
const page = computed(() => sandboxDocument(new URL(props.script, location.href).href, location.origin, props.frameStyle));

/** Answers only the frame this component made. */
async function heard(event: MessageEvent<SandboxMessage | null>): Promise<void> {
	const target = frame.value?.contentWindow;
	if (!target || event.source !== target || !event.data) return;
	const message = event.data;
	if (message.db3Sandbox === 'ready') {
		const buffer = await props.bytes.arrayBuffer();
		// The frame has no origin, so '*' is the only target that reaches it; it is the window this component made.
		target.postMessage(buffer, '*', [buffer]);
	} else if (message.db3Sandbox === 'done') emit('done', message.result);
	else emit('failed');
}
const listener = (event: MessageEvent<SandboxMessage | null>) => { void heard(event); };

onMounted(() => { addEventListener('message', listener); });
onBeforeUnmount(() => { removeEventListener('message', listener); });
</script>

<template>
	<iframe ref="frame" :class="hidden ? 'hidden' : 'min-h-0 w-full flex-1 border-0 bg-muted'" :srcdoc="page" :title="title" :sandbox="SANDBOX_FRAME" referrerpolicy="no-referrer" />
</template>
