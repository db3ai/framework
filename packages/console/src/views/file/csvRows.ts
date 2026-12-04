/**
 * Splits CSV text into rows of cells, honouring quoted cells with commas, quotes and line
 * breaks. Stops after `limit` rows so a large file stays cheap to show.
 *
 * @param text - CSV text.
 * @param limit - Most rows returned.
 * @param delimiter - Cell separator; a comma unless the file is tab separated.
 */
export function csvRows(text: string, limit = 1000, delimiter = ','): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = '';
	let quoted = false;
	for (let index = 0; index < text.length && rows.length < limit; index++) {
		const char = text[index];
		if (quoted) {
			if (char === '"' && text[index + 1] === '"') { cell += '"'; index++; }
			else if (char === '"') quoted = false;
			else cell += char;
		} else if (char === '"' && cell === '') quoted = true;
		else if (char === delimiter) { row.push(cell); cell = ''; }
		else if (char === '\n' || char === '\r') {
			if (char === '\r' && text[index + 1] === '\n') index++;
			row.push(cell); rows.push(row); row = []; cell = '';
		} else cell += char;
	}
	if ((cell || row.length) && rows.length < limit) { row.push(cell); rows.push(row); }
	return rows;
}
