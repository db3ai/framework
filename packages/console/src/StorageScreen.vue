<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ConsoleDisk } from '@db3.ai/app/console';
import StorageBrowser from './StorageBrowser.vue';
import { consoleStorageFiles, type StorageDisk } from './storageView';
import type { ConsoleSource } from './source';

/**
 * An app's own storage disks in the shared storage browser: drives first, then the files inside
 * one, which open in a preview. Uploads, folders, renames, moves and deletes go through the app's
 * console.
 */
const props = defineProps<{ source: ConsoleSource; readOnly?: string | null }>();

const found = ref<ConsoleDisk[]>([]);
const error = ref('');
const browser = ref<InstanceType<typeof StorageBrowser>>();
const disks = computed<StorageDisk[]>(() => found.value.map(item => ({ key: item.name, name: item.name, files: consoleStorageFiles(props.source, item.name) })));
const about = (key: string) => found.value.find(item => item.name === key);

watch(() => props.source, async source => {
	found.value = [];
	try { found.value = (await source.get<{ disks: ConsoleDisk[] }>('storage/disks')).disks; error.value = ''; } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Could not read storage.'; }
}, { immediate: true });
defineExpose({ reload: () => browser.value?.reload() });
</script>

<template>
	<div class="flex h-full min-h-0 flex-col" data-console-storage>
		<p v-if="error" role="alert" class="m-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive" data-storage-error>{{ error }}</p>
		<StorageBrowser ref="browser" class="min-h-0 flex-1" flush :disks="disks" :read-only="readOnly">
			<template #drive="{ disk }">
				<svg viewBox="0 0 96 64" class="h-14 w-20 text-muted-fg" fill="none" aria-hidden="true">
					<rect x="8" y="14" width="80" height="38" rx="8" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-width="2.4" />
					<path d="M20 33h34" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" opacity="0.45" />
					<circle cx="74" cy="33" r="3.5" style="fill: var(--success)" />
				</svg>
				<span class="text-[11px] text-muted-fg">{{ about(disk.key)?.driver ?? 'disk' }}{{ about(disk.key)?.default ? ' · default' : '' }}</span>
			</template>
		</StorageBrowser>
	</div>
</template>
