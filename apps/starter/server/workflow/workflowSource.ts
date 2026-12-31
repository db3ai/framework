import { createReadStream } from 'node:fs';
import { lstat, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { FlowFileSource } from '@db3.ai/app/flows';

const maxSourceBytes = 256 * 1024;
const workflowFile = 'notes.flow.json';

/** Opens a read-only Notes catalogue from the configured file or directory. */
export function workflowSource(configured: string): FlowFileSource {
	let selection: Promise<{ files: Map<string, string>; directory: boolean }> | undefined;
	/** Keeps catalogue membership consistent for this host's lifetime. */
	const selected = () => selection ??= selectFiles(resolve(configured));
	return {
		/** Lists the host's configured workflow sources. */
		async list() { return [...(await selected()).files.keys()]; },
		/** Reads up to the shared demo limit before decoding source. */
		async read(name) {
			const { files, directory } = await selected();
			const file = files.get(name);
			if (!file || (directory && !(await lstat(file)).isFile())) throw new Error('This workflow is unavailable.');
			const chunks: Buffer[] = [];
			for await (const chunk of createReadStream(file, { start: 0, end: maxSourceBytes })) chunks.push(chunk);
			const data = Buffer.concat(chunks);
			if (data.byteLength > maxSourceBytes) throw new Error('Notes workflow source exceeds 256 KiB.');
			return new TextDecoder('utf-8', { fatal: true }).decode(data);
		},
		/** Requires edits to be made through the app's source workflow. */
		async write() { throw new Error('Edit the workflow in the application source.'); },
	};
}

/** Includes regular top-level graph files when the configured path is a directory. */
async function selectFiles(path: string): Promise<{ files: Map<string, string>; directory: boolean }> {
	const info = await stat(path);
	if (info.isFile()) return { files: new Map([[workflowFile, path]]), directory: false };
	if (!info.isDirectory()) throw new Error('Select a Notes workflow file or directory.');
	const files = new Map<string, string>();
	for (const entry of await readdir(path, { withFileTypes: true })) {
		if (entry.isFile() && entry.name.endsWith('.flow.json')) files.set(entry.name, join(path, entry.name));
	}
	if (!files.size) throw new Error('The Notes workflow directory needs at least one .flow.json file.');
	return { files, directory: true };
}
