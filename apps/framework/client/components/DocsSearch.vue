<script setup lang="ts">
import { DomCommandPalette } from '@getdom/studio/vue';
import { computed } from 'vue';
import type { DocArticle, DocumentationCommand } from '../docs';

const props = defineProps<{
	open: boolean;
	reader?: typeof import('../articleReader');
	failed: boolean;
}>();

const emit = defineEmits<{
	'update:open': [open: boolean];
	select: [article: DocArticle];
}>();

const commands = computed(() => props.open ? props.reader?.documentationCommands() ?? [] : []);
const placeholder = computed(() => {
	if (props.failed) return 'Search unavailable. Reload to try again.';
	return props.reader ? 'Search services, guides, packages…' : 'Loading documentation…';
});

/**
 * Selection payload emitted by DOM Studio's command palette.
 */
interface CommandSelection {
	command: DocumentationCommand;
	value: string;
}

/**
 * Resolves and emits the article selected through the command palette.
 *
 * @param selection - DOM Studio command selection payload.
 */
function selectCommand(selection: CommandSelection): void {
	const article = props.reader?.findArticle(selection.value);

	if (article) emit('select', article);
}
</script>

<template>
	<DomCommandPalette
		:model-value="open"
		:commands="commands"
		:placeholder="placeholder"
		shortcut="mod+k"
		@update:model-value="$emit('update:open', $event)"
		@select="selectCommand"
	/>
</template>
