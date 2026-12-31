import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Entry, ZipFile } from 'yauzl';

/** An Office file (.docx, .xlsx) opened for reading its parts one at a time. */
export interface OfficeZip {
	/** A part by its path in the zip, such as `word/document.xml`, or null. */
	entry(name: string): Entry | null;
	/** Streams one part's bytes. */
	open(entry: Entry | null): Promise<Readable>;
	/** Reads a small part, such as a relationships list, as text. */
	text(entry: Entry | null): Promise<string>;
}

/**
 * Copies an Office file to a temporary file, because a zip is read from its end, opens it and
 * hands it to `read`. The copy is removed when `read` finishes; parts are streamed, never loaded whole.
 *
 * @param stream - The file's bytes.
 * @param kind - What the file should be, for the error when it is not a zip.
 * @param read - Reads the parts it needs.
 */
export async function readOfficeZip<T>(stream: Readable, kind: string, read: (zip: OfficeZip) => Promise<T>): Promise<T> {
	const directory = await mkdtemp(join(tmpdir(), 'db3-office-'));
	const path = join(directory, 'file.zip');
	let zip: ZipFile | undefined;
	try {
		await pipeline(stream, createWriteStream(path));
		zip = await openZip(path);
		const opened = zip;
		const entries = await zipEntries(opened);
		const open = (entry: Entry | null): Promise<Readable> => {
			if (!entry) return Promise.reject(new Error(`The file is not ${kind}.`));
			return new Promise((resolve, reject) => opened.openReadStream(entry, (error, part) => error ? reject(error) : resolve(part!)));
		};
		return await read({
			entry: name => entries.get(name) ?? null,
			open,
			async text(entry) {
				let result = '';
				const decoder = new TextDecoder('utf-8');
				for await (const chunk of await open(entry)) result += decoder.decode(chunk as Buffer, { stream: true });
				return result + decoder.decode();
			},
		});
	} finally {
		zip?.close();
		await rm(directory, { recursive: true, force: true });
	}
}

/** Opens a zip for reading entries by name. */
async function openZip(path: string): Promise<ZipFile> {
	const { default: yauzl } = await import('yauzl');
	return new Promise((resolve, reject) => yauzl.open(path, { lazyEntries: true, autoClose: false }, (error, zip) => error ? reject(error) : resolve(zip!)));
}

/** Lists a zip's entries by name. */
function zipEntries(zip: ZipFile): Promise<Map<string, Entry>> {
	return new Promise((resolve, reject) => {
		const entries = new Map<string, Entry>();
		zip.on('entry', (entry: Entry) => { entries.set(entry.fileName, entry); zip.readEntry(); });
		zip.once('end', () => resolve(entries));
		zip.once('error', reject);
		zip.readEntry();
	});
}

/**
 * The targets of a relationships part (`*.rels`) by relationship id, leaving out external links.
 *
 * @param relations - The part's XML.
 */
export function officeRelationships(relations: string): Map<string, string> {
	return new Map([...relations.matchAll(/<Relationship\b([^>]*)\/?>/g)]
		.filter(match => xmlAttribute(match[1]!, 'TargetMode') !== 'External')
		.map(match => [xmlAttribute(match[1]!, 'Id'), xmlAttribute(match[1]!, 'Target')]));
}

/** One attribute's raw value from a tag's attribute text. */
export function xmlAttribute(attributes: string, name: string): string {
	for (const match of attributes.matchAll(/(?:^|\s)([\w:]+)="([^"]*)"/g)) if (match[1] === name) return match[2]!;
	return '';
}

/** Turns XML character references back into text. */
export function decodeXml(value: string): string {
	return value.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_entity, name: string) => {
		if (name === 'lt') return '<';
		if (name === 'gt') return '>';
		if (name === 'amp') return '&';
		if (name === 'quot') return '"';
		if (name === 'apos') return "'";
		return String.fromCodePoint(name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
	});
}
