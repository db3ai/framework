<script lang="ts">
import type { FileViewerMatch } from '../fileViewers';
/** Excel workbooks (.xlsx): `excelFrame.ts` reads them in a sandbox frame; each sheet is a table with a tab. */
export const viewer = { name: 'spreadsheet', extensions: ['xlsx'], types: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'] } satisfies FileViewerMatch;
</script>

<script setup lang="ts">
import { computed, ref, toRef } from 'vue';
import DataTable from '../DataTable.vue';
import FileNotice from '../FileNotice.vue';
import type { PreviewFile } from '../fileViewers';
import { readBytes } from '../readBytes';
import SandboxFrame from '../sandbox/SandboxFrame.vue';
import { useFileRead } from '../useFileRead';
import { sheetsFrom, type Sheet } from './excelSheets';

/** Largest workbook read into the page. */
const MAX_BYTES = 25 * 1024 * 1024;

const props = defineProps<{ file: PreviewFile; downloadUrl: string; viewIcon?: (kind: string) => string | undefined }>();
const { value, error, tooLarge } = useFileRead(toRef(props, 'file'), (url, signal) => readBytes(url, MAX_BYTES, signal));
const sheets = ref<Sheet[] | null>(null);
const failed = ref(false);
const chosen = ref(0);
const sheet = computed(() => sheets.value?.[chosen.value] ?? null);

/** The frame's answer is untrusted: only names and text cells are kept. */
function read(result: unknown): void {
	sheets.value = sheetsFrom(result);
	chosen.value = 0;
}
/** The bundled frame script (`npm run build:frames` makes it from `excelFrame.ts`). */
const excelFrame = new URL('../../../../frames/excelFrame.js', import.meta.url).href;
</script>

<template>
	<FileNotice v-if="error" state="error" :name="file.name" :download-url="downloadUrl" :message="error" />
	<FileNotice v-else-if="tooLarge" state="download" :name="file.name" :download-url="downloadUrl" message="This workbook is over 25 MB, too big to show here." />
	<FileNotice v-else-if="failed" state="download" :name="file.name" :download-url="downloadUrl" message="This workbook could not be read here. Download it to open it in Excel." />
	<div v-else-if="sheet" class="flex min-h-0 flex-1 flex-col">
		<DataTable :rows="sheet.rows" />
		<p v-if="sheet.truncated" class="border-t border-border px-4 py-2 text-xs text-muted-fg">Showing the first {{ sheet.rows.length }} rows. Download the workbook to see all of it.</p>
		<div v-if="sheets && sheets.length > 1" class="flex shrink-0 gap-1 overflow-x-auto border-t border-border px-2 py-1.5" role="tablist" aria-label="Sheets">
			<button v-for="(item, index) in sheets" :key="index" type="button" role="tab" :aria-selected="index === chosen" class="min-h-8 shrink-0 rounded-lg px-3 text-sm" :class="index === chosen ? 'bg-muted font-medium' : 'text-muted-fg hover:bg-muted'" @click="chosen = index">{{ item.name }}</button>
		</div>
	</div>
	<template v-else>
		<SandboxFrame v-if="value" :key="file.url" hidden :script="excelFrame" :bytes="value" :title="file.name" @done="read" @failed="failed = true" />
		<FileNotice state="loading" :name="file.name" :download-url="downloadUrl" />
	</template>
</template>
