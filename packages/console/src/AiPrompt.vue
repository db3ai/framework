<script setup lang="ts" generic="Speed extends string">
import { computed } from 'vue';
import { DomAiInput, type AiInputDraft, type AiInputModel } from '@getdom/studio/vue';
import { DOCUMENT_UPLOAD_TYPES, IMAGE_UPLOAD_TYPES, mediaUploadAccept } from '@db3.ai/app/media/upload-types';
import type { AiPromptModels } from './aiPrompt';

/**
 * The one box every db3 AI conversation is typed into: getdom's AI input with db3's rules.
 * Enter adds a line, Shift+Enter, Cmd/Ctrl+Enter or the round button sends, and the box grows
 * with its text. On a phone or tablet keyboard, Return always adds a line (those keyboards
 * report Shift while auto-capitals is on); send with the round button. People format as they type, with getdom's Markdown composer: `- ` starts a
 * bullet, `1. ` a numbered list, `[ ] ` a tick box, `> ` a quote, and `**bold**` and `` `code` ``
 * show as they will read. The bound text is Markdown, ready for the model and for
 * `MarkdownView` to show the sent message.
 * Pass `models` to show the model and speed picker; leave it out for a fixed agent.
 * Bind `v-model:files` to let people attach files: drop them on the box, paste a screenshot,
 * or pick them. Images show as thumbnails and other files as a named chip, each with a × to
 * remove it. `accept` defaults to every kind an agent reads: images, Word, PDF, Excel, CSV,
 * Markdown and text.
 */
const props = withDefaults(defineProps<{
	placeholder?: string;
	ariaLabel?: string;
	rows?: number;
	busy?: boolean;
	disabled?: boolean;
	canSend?: boolean;
	models?: AiPromptModels<Speed>;
	/** File types the picker, drop and paste take, such as `.png,.pdf`. */
	accept?: string;
}>(), { placeholder: 'Ask AI…', ariaLabel: 'AI prompt', rows: 2, canSend: true, accept: () => mediaUploadAccept([...IMAGE_UPLOAD_TYPES, ...DOCUMENT_UPLOAD_TYPES]) });
const text = defineModel<string>({ default: '' });
const model = defineModel<string>('model', { default: '' });
const speed = defineModel<Speed>('speed');
/** Files attached to the next message. Leave unbound for a text-only prompt. */
const files = defineModel<File[]>('files');
const emit = defineEmits<{ submit: [] }>();
defineSlots<{ tools?(): unknown; actions?(): unknown }>();

const speedsOf = (id: string) => props.models?.speeds?.[id];
const options = computed<AiInputModel[]>(() => (props.models?.options ?? []).filter(id => id !== props.models?.default).map(id => ({ id, label: id, provider: '', features: { speeds: speedsOf(id) } })));
const draft = computed<AiInputDraft>({
	get: () => ({ text: text.value, attachments: files.value, ...(props.models ? { model: model.value === props.models.default ? 'auto' : model.value, speed: speed.value } : {}) }),
	set: next => {
		text.value = next.text ?? '';
		if (files.value) files.value = next.attachments ?? [];
		if (!props.models) return;
		model.value = next.model && next.model !== 'auto' ? next.model : props.models.default;
		speed.value = next.speed as Speed;
	},
});
</script>

<template>
	<DomAiInput v-model="draft" :models="options" :auto-features="{ speeds: models && speedsOf(models.default) }" :resolved-model-label="models?.default" :aria-label="ariaLabel" :placeholder="placeholder" :rows="rows" :max-rows="12" :submit-on-enter="false" markdown :disabled="disabled" :submit-disabled="!canSend" :files="Boolean(files)" :accept="accept" :submitting="busy" @submit="emit('submit')">
		<template v-if="$slots.tools" #tools><slot name="tools" /></template>
		<template v-if="$slots.actions" #actions><slot name="actions" /></template>
	</DomAiInput>
</template>
