import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import type { MediaRows, MediaRowsInput } from './MediaRows';

/**
 * Reads rows of one sheet of an Excel workbook (.xlsx). The workbook is copied to a temporary
 * file, because a zip is read from its end, and each part is then streamed: the sheet only up to
 * the rows wanted, and the shared strings only to pick out the ones those rows use. Dates come
 * back as Excel's day numbers and formulas as their saved results.
 *
 * @param stream - The workbook's bytes.
 * @param input - Sheet and rows wanted.
 */
export async function xlsxRows(stream: Readable, input: MediaRowsInput): Promise<MediaRows> {
	const directory = await mkdtemp(join(tmpdir(), 'db3-rows-'));
	const path = join(directory, 'workbook.xlsx');
	let zip: ZipFile | undefined;
	try {
		await pipeline(stream, createWriteStream(path));
		zip = await openZip(path);
		const entries = await zipEntries(zip);
		const part = (name: string) => entries.get(name) ?? null;
		const workbook = await text(zip, part('xl/workbook.xml'));
		const relations = await text(zip, part('xl/_rels/workbook.xml.rels'));
		const targets = new Map([...relations.matchAll(/<Relationship\b([^>]*)\/?>/g)].map(match => [attribute(match[1]!, 'Id'), attribute(match[1]!, 'Target')]));
		const sheets = [...workbook.matchAll(/<sheet\b([^>]*)\/?>/g)].map(match => ({ name: decode(attribute(match[1]!, 'name')), target: targets.get(attribute(match[1]!, 'r:id')) ?? '' }));
		if (!sheets.length) throw new Error('The workbook has no sheets.');
		const sheet = input.sheet === undefined ? sheets[0]! : sheets.find(item => item.name === input.sheet);
		if (!sheet) throw new Error(`There is no sheet named ${input.sheet}. Sheets: ${sheets.map(item => item.name).join(', ')}.`);
		const sheetPath = sheet.target.startsWith('/') ? sheet.target.slice(1) : posix.normalize(posix.join('xl', sheet.target));
		const from = Math.max(1, input.from ?? 1);
		const rows: Array<{ row: number; cells: Array<string | { shared: number }> }> = [];
		let more = false;
		let next = 1;
		for await (const element of elements(await open(zip, part(sheetPath)), 'row')) {
			const number = Number(attribute(element.slice(0, element.indexOf('>')), 'r')) || next;
			next = number + 1;
			if (number < from) continue;
			if (rows.length === input.count) { more = true; break; }
			rows.push({ row: number, cells: cells(element) });
		}
		const wanted = new Set(rows.flatMap(row => row.cells.flatMap(cell => typeof cell === 'string' ? [] : [cell.shared])));
		const shared = new Map<number, string>();
		if (wanted.size) {
			let index = 0;
			for await (const element of elements(await open(zip, part('xl/sharedStrings.xml')), 'si')) {
				if (wanted.has(index)) shared.set(index, texts(element));
				if (shared.size === wanted.size) break;
				index++;
			}
		}
		return { sheets: sheets.map(item => item.name), sheet: sheet.name, rows: rows.map(row => ({ row: row.row, cells: row.cells.map(cell => typeof cell === 'string' ? cell : shared.get(cell.shared) ?? '') })), more };
	} finally {
		zip?.close();
		await rm(directory, { recursive: true, force: true });
	}
}

/** Opens a zip for reading entries by name. */
function openZip(path: string): Promise<ZipFile> {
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

/** Streams one entry's bytes. */
function open(zip: ZipFile, entry: Entry | null): Promise<Readable> {
	if (!entry) return Promise.reject(new Error('The file is not an Excel workbook.'));
	return new Promise((resolve, reject) => zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream!)));
}

/** Reads a small entry, such as the workbook's sheet list, as text. */
async function text(zip: ZipFile, entry: Entry | null): Promise<string> {
	let result = '';
	const decoder = new TextDecoder('utf-8');
	for await (const chunk of await open(zip, entry)) result += decoder.decode(chunk as Buffer, { stream: true });
	return result + decoder.decode();
}

/** Where the elements read from a stream start. */
const ROW_START = /<row[\s>/]/g;
const SHARED_STRING_START = /<si[\s>/]/g;

/**
 * Yields each `<tag …>…</tag>` or `<tag …/>` element of an XML stream in order, holding only
 * the element being read. Stops reading when the caller stops.
 */
async function* elements(stream: Readable, tag: 'row' | 'si'): AsyncGenerator<string> {
	const start = tag === 'row' ? ROW_START : SHARED_STRING_START;
	const close = `</${tag}>`;
	const decoder = new TextDecoder('utf-8');
	let buffer = '';
	try {
		for await (const chunk of stream) {
			buffer += decoder.decode(chunk as Buffer, { stream: true });
			for (;;) {
				start.lastIndex = 0;
				const opening = start.exec(buffer);
				if (!opening) { buffer = buffer.slice(Math.max(0, buffer.length - tag.length - 1)); break; }
				const tagEnd = buffer.indexOf('>', opening.index);
				if (tagEnd < 0) { buffer = buffer.slice(opening.index); break; }
				const end = buffer[tagEnd - 1] === '/' ? tagEnd + 1 : buffer.indexOf(close, tagEnd);
				if (end < 0) { buffer = buffer.slice(opening.index); break; }
				const finish = buffer[tagEnd - 1] === '/' ? end : end + close.length;
				yield buffer.slice(opening.index, finish);
				buffer = buffer.slice(finish);
			}
		}
	} finally {
		stream.destroy();
	}
}

/** The cells of a `<row>` element, by column, with shared strings left as indexes. */
function cells(row: string): Array<string | { shared: number }> {
	const result: Array<string | { shared: number }> = [];
	for (const match of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
		const attributes = match[1]!;
		const body = match[2] ?? '';
		const column = columnIndex(attribute(attributes, 'r')) ?? result.length;
		while (result.length < column) result.push('');
		const type = attribute(attributes, 't');
		const value = decode(body.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? '');
		if (type === 's' && value !== '') result[column] = { shared: Number(value) };
		else if (type === 'inlineStr') result[column] = texts(body);
		else if (type === 'b') result[column] = value === '1' ? 'TRUE' : 'FALSE';
		else result[column] = value;
	}
	return result;
}

/** The text of the `<t>` runs in an element, leaving out phonetic hints. */
function texts(element: string): string {
	return [...element.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(match => decode(match[1]!)).join('');
}

/** The zero-based column of a cell reference such as `C12`. */
function columnIndex(reference: string): number | undefined {
	const letters = reference.match(/^[A-Z]+/)?.[0];
	if (!letters) return;
	let index = 0;
	for (const letter of letters) index = index * 26 + letter.charCodeAt(0) - 64;
	return index - 1;
}

/** One attribute's raw value from a tag's attribute text. */
function attribute(attributes: string, name: string): string {
	for (const match of attributes.matchAll(/(?:^|\s)([\w:]+)="([^"]*)"/g)) if (match[1] === name) return match[2]!;
	return '';
}

/** Turns XML character references back into text. */
function decode(value: string): string {
	return value.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_entity, name: string) => {
		if (name === 'lt') return '<';
		if (name === 'gt') return '>';
		if (name === 'amp') return '&';
		if (name === 'quot') return '"';
		if (name === 'apos') return "'";
		return String.fromCodePoint(name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
	});
}
