import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withModelFieldDatabase } from './model-field-database.mjs';
import { prepare, reportCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...flags] = process.argv.slice(2);
assert.ok(go && rust && (flags.length === 0 || flags.length === 1 && flags[0] === '--packaged'),
	'Pass both checkouts or generated projects with --packaged.');
const packaged = flags.includes('--packaged');
const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = resolve(contracts, '..');
const fixturePath = 'fixtures/spreadsheet-rows-v1.json';
const bytes = await readFile(resolve(contracts, fixturePath));
const fixture = JSON.parse(bytes);
const caseId = 'data.spreadsheet-pages.v1';
const goContracts = packaged ? resolve(go, 'framework-preview/contracts') : contracts;
const rustContracts = packaged ? resolve(rust, 'framework-preview/contracts') : contracts;
if (packaged) {
	const workbookPaths = Object.values(fixture.files).flatMap(file => file.path ? [file.path] : []);
	for (const path of [fixturePath, ...workbookPaths]) {
		const expected = await readFile(resolve(contracts, path));
		for (const directory of [goContracts, rustContracts]) assert.deepEqual(await readFile(resolve(directory, path)), expected);
	}
}

/** Exercises managed spreadsheets through the framework resolved by each checkout or generated project. */
function verify(edition, command, args, cwd, fixtures, overrides = {}) {
	reportCompatibilityCase(caseId, edition, 'started');
	prepare(edition + ' managed spreadsheet pages', command, args, cwd,
		{ ...process.env, GOWORK: 'off', DB3_CONTRACTS_DIR: fixtures, ...overrides });
	reportCompatibilityCase(caseId, edition, 'passed');
}

await withModelFieldDatabase('spreadsheet', ({ databaseURL }) => {
	verify('TypeScript', process.execPath, ['--import', 'tsx', 'contracts/tests/spreadsheet-pages.ts'], typescript, contracts,
		{ DB_CONNECTION: 'mariadb', DATABASE_URL: databaseURL, DB_POOL_MIN: '0', DB_POOL_MAX: '3' });
});
const endpoint = new URL(process.env.DB3_TEST_DATABASE_URL);
const hostname = endpoint.hostname === 'localhost' ? '127.0.0.1' : endpoint.hostname;
const dsn = decodeURIComponent(endpoint.username) + ':' + decodeURIComponent(endpoint.password)
	+ '@tcp(' + hostname + ':' + (endpoint.port || '3306') + ')/db3_go_test_spreadsheet?parseTime=true';
verify('Go', packaged ? 'sh' : 'go', [
	...(packaged ? ['scripts/go.sh'] : []), 'test', '-mod=readonly', '-count=1', '-v', '-run', '^TestManagedSpreadsheetRowsContract$',
	packaged ? 'github.com/db3ai/framework-go/media' : './media',
], resolve(go), goContracts, { DB3_TEST_DSN: dsn });
verify('Rust', 'cargo', ['test', '--locked', '-p', packaged ? 'db3-demo' : 'db3-app', '--no-default-features',
	'--features', 'spreadsheet-xlsx', '--test', 'spreadsheet_rows', 'shared_managed_spreadsheet_rows_contract', '--', '--ignored'],
resolve(rust), rustContracts);
