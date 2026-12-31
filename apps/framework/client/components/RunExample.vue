<script setup lang="ts">
import { ExportService } from '../../../../packages/app/src/apps/examples/reporting/apps/reports/services/exports/ExportService';
import { ref } from 'vue';
import { validateNoteInput } from '../../../../packages/app/src/validation/examples/validateNoteInput';
import { selectNoteTags } from '../../../../packages/pure/examples/selectNoteTags';

const props = defineProps<{ id: string }>();
const rows = ref('501');
const title = ref('First note');
const priority = ref('2');
const tags = ref('client, CLIENT, internal');
const output = ref('');

/** Run only the imported, browser-safe service example against the reader's local inputs. */
function run(): void {
	try {
		if (props.id === 'add-a-service') {
			output.value = new ExportService(500).plan(rows.value.trim() ? Number(rows.value) : NaN);
			return;
		}
		const result = props.id === 'validation'
			? validateNoteInput({ title: title.value, priority: priority.value })
			: selectNoteTags(tags.value.split(',').filter(value => value.trim()));
		output.value = JSON.stringify(result, null, 2);
	} catch (error) {
		output.value = error instanceof Error ? error.message : 'Check the input and try again.';
	}
}
</script>

<template>
	<form class="mb-6 grid min-w-0 gap-3 rounded-xl border border-border bg-muted/40 p-4 text-sm" @submit.prevent="run" @input="output = ''">
		<h2 class="font-semibold">Try it in your browser</h2>
		<template v-if="id === 'validation'">
			<label>Note title<input v-model="title" class="docs-select mt-1 w-full" /></label>
			<label>Priority (1–5)<input v-model="priority" class="docs-select mt-1 w-full" inputmode="numeric" /></label>
		</template>
		<template v-else-if="id === 'add-a-service'">
			<label>Report rows<input v-model="rows" class="docs-select mt-1 w-full" inputmode="numeric" /></label>
			<p class="text-xs text-muted-fg">Try 500, 501 or −1. The service selects a delivery method without starting a job.</p>
		</template>
		<template v-else>
			<label>Note tags<input v-model="tags" class="docs-select mt-1 w-full" /></label>
			<p class="text-xs text-muted-fg">Separate Client and Internal with commas, or try an unknown tag.</p>
		</template>
		<button type="submit" class="rounded-lg bg-primary px-3 py-2 font-medium text-primary-fg">Run example</button>
		<pre aria-live="polite" class="max-h-64 overflow-auto text-xs whitespace-pre-wrap [overflow-wrap:anywhere] empty:hidden">{{ output }}</pre>
	</form>
</template>
