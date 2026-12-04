import { tool } from '@openai/agents';
import { z } from 'zod';
import { app } from '../server/appContext';
import { SPREADSHEET_TYPES } from './agentFiles';
import type { AgentTool } from './contracts/Agent';

/**
 * The `read_attached_rows` tool: reads any rows of a CSV, TSV or Excel file attached to the
 * conversation. The model sees only the first rows of a large spreadsheet with the message, so
 * this lets it read the rest a page at a time, streamed from media.
 *
 * @param attached - Media file ids attached in this conversation; no other file can be read.
 * @param pageRows - Most rows one call returns, and the default page size.
 */
export function attachedRowsTool(attached: () => ReadonlySet<string>, pageRows: number): AgentTool {
	return Object.assign(tool({
		name: 'read_attached_rows',
		description: `Reads rows of a CSV, TSV or Excel file attached to this conversation, up to ${pageRows} rows a call. Row 1 is usually the header. Excel dates come back as day numbers counted from 1900, formulas as their results.`,
		parameters: z.object({
			file: z.string().max(40).describe('The attached file\'s id.'),
			sheet: z.string().max(200).nullable().describe('Sheet name in an Excel workbook; null for the first sheet or for CSV.'),
			from: z.number().int().min(1).describe('First row number to read, from 1.'),
			count: z.number().int().min(1).max(pageRows).describe(`How many rows to read, at most ${pageRows}.`),
		}),
		execute: async ({ file, sheet, from, count }) => {
			if (!attached().has(file)) return { error: 'No file with that id is attached to this conversation.' };
			const stored = await app().media.file(file);
			if (!stored || !SPREADSHEET_TYPES.has(stored.mimeType ?? '')) return { error: 'That file is not a CSV, TSV or Excel file, or it was deleted.' };
			try {
				const result = await app().media.readRows(stored, { ...sheet ? { sheet } : {}, from, count: Math.min(count, pageRows) });
				return { file: stored.name, ...result.sheets.length ? { sheet: result.sheet, sheets: result.sheets } : {}, rows: result.rows.map(row => [row.row, ...row.cells]), more: result.more };
			} catch (error) {
				return { error: error instanceof Error ? error.message : 'The rows could not be read.' };
			}
		},
	}), { title: 'Read spreadsheet rows', description: 'Read rows of an attached spreadsheet.' });
}
