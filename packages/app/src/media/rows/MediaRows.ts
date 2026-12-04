/** Which rows of a spreadsheet file to read. */
export interface MediaRowsInput {
	/** Sheet name in a workbook; defaults to the first sheet. Ignored for CSV and TSV. */
	sheet?: string;
	/** First row number to return, counting from 1 as spreadsheets do. */
	from?: number;
	/** Most rows to return. */
	count: number;
}

/** Rows read from a spreadsheet file. */
export interface MediaRows {
	/** Sheet names in a workbook, in order; empty for CSV and TSV. */
	sheets: string[];
	/** Sheet the rows came from, or null for CSV and TSV. */
	sheet: string | null;
	/** Each row with its spreadsheet row number and its cells as text, missing cells empty. */
	rows: Array<{ row: number; cells: string[] }>;
	/** Whether rows follow the last one returned. */
	more: boolean;
}
