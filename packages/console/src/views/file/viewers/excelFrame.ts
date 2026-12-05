/** Inside the Excel viewer's sandbox frame: reads every sheet of an .xlsx and answers with its text cells. */
import readXlsxFile from 'read-excel-file/universal';
import { serveSandbox } from '../sandbox/serveSandbox';
import { cellText, MAX_SHEET_ROWS } from './excelSheets';

serveSandbox(async bytes => (await readXlsxFile(bytes)).map(({ sheet, data }) => ({
	name: sheet,
	rows: data.slice(0, MAX_SHEET_ROWS).map(row => row.map(cellText)),
	truncated: data.length > MAX_SHEET_ROWS,
})));
