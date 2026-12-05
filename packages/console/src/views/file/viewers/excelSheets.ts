/** One sheet of a workbook as text cells. */
export interface Sheet { name: string; rows: string[][]; truncated: boolean }

/** Most rows shown per sheet. */
export const MAX_SHEET_ROWS = 1000;
/** Most sheets and columns kept, and characters per cell. */
const MAX_SHEETS = 100;
const MAX_COLUMNS = 200;
const MAX_CELL = 10_000;

/**
 * Turns one cell into text: dates as dates (with the time when there is one), empty as blank.
 *
 * @param value - A cell as the reader gives it.
 */
export function cellText(value: unknown): string {
	if (value === null || value === undefined) return '';
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().replace(/T00:00:00\.000Z$/, '').replace(/\.000Z$/, 'Z').replace('T', ' ');
	return String(value);
}

/**
 * Keeps only what a table can show from the sandbox frame's answer, which is untrusted:
 * sheet names and text cells, within the limits above.
 *
 * @param result - What `excelFrame.ts` answered.
 */
export function sheetsFrom(result: unknown): Sheet[] {
	if (!Array.isArray(result)) return [];
	return result.slice(0, MAX_SHEETS).map((entry: unknown, index) => {
		const sheet = (typeof entry === 'object' && entry !== null ? entry : {}) as { name?: unknown; rows?: unknown; truncated?: unknown };
		const rows = Array.isArray(sheet.rows) ? sheet.rows as unknown[] : [];
		return {
			name: typeof sheet.name === 'string' && sheet.name ? sheet.name.slice(0, 100) : `Sheet ${index + 1}`,
			rows: rows.slice(0, MAX_SHEET_ROWS).map(row => Array.isArray(row) ? row.slice(0, MAX_COLUMNS).map(cell => cellText(cell).slice(0, MAX_CELL)) : []),
			truncated: sheet.truncated === true || rows.length > MAX_SHEET_ROWS,
		};
	});
}
