import type { Readable } from 'node:stream';
import type { MediaRows, MediaRowsInput } from './MediaRows';

/**
 * Reads rows of a CSV or TSV stream, quoted fields and line breaks inside quotes included.
 * Reading stops, and the stream is closed, once the requested rows are found, so a large file
 * is never read further than needed or held in memory.
 *
 * @param stream - The file's bytes.
 * @param delimiter - `,` or a tab.
 * @param input - Rows wanted.
 */
export async function delimitedRows(stream: Readable, delimiter: string, input: MediaRowsInput): Promise<MediaRows> {
	const from = Math.max(1, input.from ?? 1);
	const rows: MediaRows['rows'] = [];
	const decoder = new TextDecoder('utf-8');
	let row = 1;
	let cells: string[] = [];
	let cell = '';
	let quoted = false;
	let quoteSeen = false;
	/** Whether the current record has begun, so a last record of one empty quoted field is kept. */
	let started = false;
	let more = false;
	/** Ends the current row; false once enough rows are kept and one more was found. */
	const endRow = (): boolean => {
		cells.push(cell);
		cell = '';
		if (row >= from) {
			if (rows.length === input.count) { more = true; return false; }
			rows.push({ row, cells });
		}
		cells = [];
		started = false;
		row++;
		return true;
	};
	let pendingReturn = false;
	let first = true;
	try {
		reading: for await (const chunk of stream) {
			let text = decoder.decode(chunk as Buffer, { stream: true });
			if (first && text) { text = text.replace(/^\uFEFF/, ''); first = false; }
			for (const character of text) {
				if (pendingReturn) {
					pendingReturn = false;
					if (character === '\n') continue;
				}
				if (quoted) {
					if (quoteSeen) {
						quoteSeen = false;
						if (character === '"') { cell += '"'; continue; }
						quoted = false;
					} else if (character === '"') { quoteSeen = true; continue; }
					else { cell += character; continue; }
				}
				if (character === '\n' || character === '\r') {
					pendingReturn = character === '\r';
					if (!endRow()) break reading;
					continue;
				}
				started = true;
				if (character === '"' && cell === '') quoted = true;
				else if (character === delimiter) { cells.push(cell); cell = ''; }
				else cell += character;
			}
		}
		if (!more && started) endRow();
	} finally {
		stream.destroy();
	}
	return { sheets: [], sheet: null, rows, more };
}
