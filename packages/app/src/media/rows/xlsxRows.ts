import { posix } from 'node:path';
import type { Readable } from 'node:stream';
import { decodeXml as decode, officeRelationships, readOfficeZip, xmlAttribute as attribute } from '../officeZip';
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
export function xlsxRows(stream: Readable, input: MediaRowsInput): Promise<MediaRows> {
	return readOfficeZip(stream, 'an Excel workbook', async zip => {
		const workbook = await zip.text(zip.entry('xl/workbook.xml'));
		const targets = officeRelationships(await zip.text(zip.entry('xl/_rels/workbook.xml.rels')));
		const sheets = [...workbook.matchAll(/<sheet\b([^>]*)\/?>/g)].map(match => ({ name: decode(attribute(match[1]!, 'name')), target: targets.get(attribute(match[1]!, 'r:id')) ?? '' }));
		if (!sheets.length) throw new Error('The workbook has no sheets.');
		const sheet = input.sheet === undefined ? sheets[0]! : sheets.find(item => item.name === input.sheet);
		if (!sheet) throw new Error(`There is no sheet named ${input.sheet}. Sheets: ${sheets.map(item => item.name).join(', ')}.`);
		const sheetPath = sheet.target.startsWith('/') ? sheet.target.slice(1) : posix.normalize(posix.join('xl', sheet.target));
		const from = Math.max(1, input.from ?? 1);
		const rows: Array<{ row: number; cells: Array<string | { shared: number }> }> = [];
		let more = false;
		let next = 1;
		for await (const element of elements(await zip.open(zip.entry(sheetPath)), 'row')) {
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
			for await (const element of elements(await zip.open(zip.entry('xl/sharedStrings.xml')), 'si')) {
				if (wanted.has(index)) shared.set(index, texts(element));
				if (shared.size === wanted.size) break;
				index++;
			}
		}
		return { sheets: sheets.map(item => item.name), sheet: sheet.name, rows: rows.map(row => ({ row: row.row, cells: row.cells.map(cell => typeof cell === 'string' ? cell : shared.get(cell.shared) ?? '') })), more };
	});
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
