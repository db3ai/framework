<script setup lang="ts">
/** Docs example: the shared storage browser over the app's own storage routes. */
import { StorageBrowser, type StorageDisk, type StorageFiles } from '@db3.ai/console';

const props = defineProps<{ projectId: string }>();
const base = `/api/projects/${props.projectId}/storage`;

/** Throws on a refused request, so the browser shows the error instead of a silent success. */
async function send(url: string, init?: RequestInit): Promise<Response> {
	const response = await fetch(url, init);
	if (!response.ok) throw new Error((await response.text()) || `Request failed (${response.status}).`);
	return response;
}

const files: StorageFiles = {
	list: async path => (await send(`${base}?path=${encodeURIComponent(path)}`)).json(),
	change: change => send(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change) }),
	upload: (path, file) => send(`${base}/upload?path=${encodeURIComponent(path)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-file-name': file.name }, body: file }),
	url: (path, options) => `${base}/file?path=${encodeURIComponent(path)}${options?.download ? '&download' : ''}`,
};
const disks: StorageDisk[] = [{ key: 'uploads', name: 'Uploads', files }];
</script>

<template>
	<StorageBrowser :disks="disks" />
</template>
