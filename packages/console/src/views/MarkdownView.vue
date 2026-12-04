<script setup lang="ts">
import type { ViewRef } from '@db3.ai/app/views';
import { markdownNodes } from './markdownNodes';

/** Safe Markdown, with `view:` links that emit `open-view`. */
const props = defineProps<{ text: string; viewIcon?: (kind: string) => string | undefined }>();
const emit = defineEmits<{ 'open-view': [view: ViewRef] }>();
const render = () => markdownNodes(props.text, { openView: view => emit('open-view', view), viewIcon: props.viewIcon });
</script>

<template>
	<div class="markdown-view text-sm leading-relaxed [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:font-semibold [&_h4]:mt-3 [&_h4]:font-semibold [&_li]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2 [&_pre]:overflow-auto [&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-3 [&_table]:my-2 [&_td]:border [&_td]:border-border [&_td]:px-2 [&_th]:border [&_th]:border-border [&_th]:px-2 [&_ul]:list-disc [&_ul]:pl-5"><render /></div>
</template>
