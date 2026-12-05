<script lang="ts">
import type { FileViewerMatch } from '../fileViewers';
/** Raster images, loaded straight from the URL (so it must send them inline). SVG is a diagram, never an image here. */
export const viewer = { name: 'image', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'], types: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'] } satisfies FileViewerMatch;
</script>

<script setup lang="ts">
import type { PreviewFile } from '../fileViewers';

defineProps<{ file: PreviewFile; downloadUrl: string; viewIcon?: (kind: string) => string | undefined }>();
</script>

<template>
	<div class="grid min-h-0 flex-1 place-items-center overflow-auto bg-muted/40 p-4"><img class="max-h-full max-w-full" :src="file.url" :alt="file.name"></div>
</template>
