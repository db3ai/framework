import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '../../db/test/db';
import { MediaFile, MediaItem, MediaLibrary, type MediaRows, type MediaRowsInput } from '@db3.ai/app/media';
import { App } from '../../server';

let database: GeneratedTestDatabase;
let root: string;
let app: App;

beforeAll(async () => {
	database = await createGeneratedTestDatabase('media_rows');
	root = await mkdtemp(join(tmpdir(), 'media-rows-'));
	app = new App({ db: database.db, storage: { default: 'local', disks: { local: { driver: 'local', root } } } });
	await app.db.install(MediaLibrary, MediaFile, MediaItem);
});

afterAll(async () => {
	await app?.close();
	await database?.destroy();
	if (root) await rm(root, { recursive: true, force: true });
});

/** Stores a spreadsheet as an upload would. */
async function store(name: string, mimeType: string, contents: Buffer | string) {
	const library = await app.media.libraryFor({ scopeType: 'test.rows', scopeId: 'one' });
	return app.media.storeFile({ library, name, mimeType, contents });
}

describe('reading spreadsheet rows', () => {
	it('reads any rows of a CSV, quotes and line breaks included', async () => {
		const file = await store('people.csv', 'text/csv', '﻿name,note\r\n"Ada, Countess","said ""hi""\nthen left"\r\nGrace,\r\nLinus,last');
		expect(await app.media.readRows(file, { count: 2 })).toEqual({ sheets: [], sheet: null, more: true, rows: [
			{ row: 1, cells: ['name', 'note'] },
			{ row: 2, cells: ['Ada, Countess', 'said "hi"\nthen left'] },
		] });
		expect(await app.media.readRows(file.id, { from: 3, count: 5 })).toEqual({ sheets: [], sheet: null, more: false, rows: [
			{ row: 3, cells: ['Grace', ''] },
			{ row: 4, cells: ['Linus', 'last'] },
		] });
	});

	it('keeps a last record of one empty quoted field', async () => {
		const file = await store('q.csv', 'text/csv', 'header\n""');
		expect(await app.media.readRows(file, { count: 1 })).toMatchObject({ rows: [{ row: 1, cells: ['header'] }], more: true });
		expect((await app.media.readRows(file, { from: 2, count: 1 })).rows).toEqual([{ row: 2, cells: [''] }]);
	});

	it('reads TSV', async () => {
		const file = await store('t.tsv', 'text/tab-separated-values', 'a\tb\n1\t2\n');
		expect((await app.media.readRows(file, { count: 10 })).rows).toEqual([{ row: 1, cells: ['a', 'b'] }, { row: 2, cells: ['1', '2'] }]);
	});

	it('reads rows deep in an Excel sheet and other sheets by name', async () => {
		const bytes = await readFile(new URL('../../../../../contracts/fixtures/spreadsheet-rows-v1.xlsx', import.meta.url));
		const file = await store('rows.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes);
		const top = await app.media.readRows(file, { count: 3 });
		expect(top).toEqual({ sheets: ['Sales', 'Costs'], sheet: 'Sales', more: true, rows: [
			{ row: 1, cells: ['Name', 'Total', 'Paid', 'Note'] },
			{ row: 2, cells: ['Customer 1', '3', 'FALSE'] },
			{ row: 3, cells: ['Customer 2', '6', 'TRUE', 'a < b & "c"'] },
		] });
		const deep = await app.media.readRows(file, { from: 2999, count: 10 });
		expect(deep.rows).toEqual([{ row: 2999, cells: ['Customer 2998', '8994', 'TRUE'] }, { row: 3000, cells: ['Customer 2999', '8997', 'FALSE'] }, { row: 3001, cells: ['Customer 3000', '9000', 'TRUE'] }]);
		expect(deep.more).toBe(false);
		expect((await app.media.readRows(file, { sheet: 'Costs', count: 5 })).rows).toEqual([{ row: 1, cells: ['Rent', '', '1200'] }]);
		await expect(app.media.readRows(file, { sheet: 'Nope', count: 1 })).rejects.toThrow('There is no sheet named Nope. Sheets: Sales, Costs.');
	});

	it('refuses files that are not spreadsheets', async () => {
		const file = await store('a.pdf', 'application/pdf', '%PDF-1.7');
		await expect(app.media.readRows(file, { count: 1 })).rejects.toThrow('a.pdf is not a CSV, TSV or Excel workbook.');
	});

	const contracts = process.env.DB3_CONTRACTS_DIR;
	it.skipIf(!contracts)('matches the portable spreadsheet pages', async () => {
		const fixture = JSON.parse(await readFile(join(contracts!, 'fixtures/spreadsheet-rows-v1.json'), 'utf8')) as {
			files: Record<string, { mimeType: string; path?: string; text?: string }>;
			cases: (MediaRowsInput & { file: string; want?: MediaRows; error?: string })[];
		};
		const files = new Map<string, MediaFile>();
		for (const [id, file] of Object.entries(fixture.files)) {
			const contents = file.path ? await readFile(join(contracts!, file.path)) : file.text!;
			files.set(id, await store(`contract-${id}`, file.mimeType, contents));
		}
		for (const { file, want, error, ...input } of fixture.cases) {
			const reading = app.media.readRows(files.get(file)!, input);
			if (error) await expect(reading).rejects.toThrow(error);
			else expect(await reading).toEqual(want);
		}
	});
});
