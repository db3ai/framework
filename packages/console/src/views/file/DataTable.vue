<script setup lang="ts">
/** Rows of text cells as a table, the first row as a sticky header. Cells are shown as text, never HTML. */
defineProps<{ rows: string[][] }>();
</script>

<template>
	<div class="min-h-0 flex-1 overflow-auto"><table class="w-full border-collapse text-sm"><tbody><tr v-for="(row, index) in rows" :key="index" class="border-b border-border"><component :is="index === 0 ? 'th' : 'td'" v-for="(cell, column) in row" :key="column" class="px-3 py-1.5 text-left align-top whitespace-pre-wrap" :class="index === 0 ? 'sticky top-0 bg-muted font-semibold' : ''">{{ cell }}</component></tr></tbody></table></div>
</template>
