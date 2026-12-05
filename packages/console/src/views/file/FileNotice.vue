<script setup lang="ts">
/**
 * What a viewer shows while it reads, when it fails, or when a file is too big to show:
 * Loading…, the problem, or the file offered as a download.
 */
defineProps<{ state: 'loading' | 'error' | 'download'; name: string; downloadUrl: string; message?: string }>();
</script>

<template>
	<p v-if="state === 'loading'" class="m-4 text-sm text-muted-fg" role="status">Loading…</p>
	<p v-else-if="state === 'error'" role="alert" class="m-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{{ message }}</p>
	<div v-else class="m-6 flex flex-col items-center gap-3 rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-fg"><p>{{ message ?? `${name} can't be shown here.` }}</p><a class="inline-flex min-h-8 items-center rounded-lg border border-border bg-canvas px-3 font-medium text-canvas-fg hover:bg-muted" :href="downloadUrl" :download="name">Download</a></div>
</template>
