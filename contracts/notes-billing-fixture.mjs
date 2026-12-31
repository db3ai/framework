import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { prepare, preparedNativeNotes, typescriptNotesProject } from './notes-process-fixture.mjs';

const exec = promisify(execFile);

/** Sends a synthetic Stripe delivery through the normal Notes endpoint. */
export async function deliverStripeWebhook(origin, secret, id, type, object, status = 200, valid = true) {
	const body = Buffer.from(JSON.stringify({ id, object: 'event', type, data: { object } }));
	const timestamp = Math.floor(Date.now() / 1000);
	const signature = createHmac('sha256', valid ? secret : 'forged-signature').update(timestamp + '.').update(body).digest('hex');
	const response = await fetch(origin + '/api/notes/billing/webhook', {
		method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${timestamp},v1=${signature}` },
		body, signal: AbortSignal.timeout(12_000),
	});
	const payload = await response.json();
	assert.equal(response.status, status, JSON.stringify(payload));
	if (status === 200) assert.deepEqual(payload, { received: true });
}

/** Reads the portable state of a saved provider receipt from the isolated schema. */
export async function readStripeReceipt({ admin, schema, edition }, id) {
	const sql = edition.name === 'TypeScript'
		? 'SELECT event AS payload,processed_at AS processed,error FROM ??.billing_events WHERE event_id=?'
		: 'SELECT event_payload AS payload,processed_ms AS processed,last_error AS error FROM ??.db3_billing_events WHERE event_id=?';
	const [rows] = await admin.query(sql, [schema, id]);
	const row = rows[0];
	if (typeof row?.payload === 'string') row.payload = JSON.parse(row.payload);
	return row;
}

/** Runs an invoice operation in a fresh console process with the shared JSON input contract. */
export async function applyInvoiceCommand(invoke, root, input) {
	const path = resolve(root, 'invoice-' + randomBytes(8).toString('hex') + '.json');
	await writeFile(path, JSON.stringify(input), { flag: 'wx', mode: 0o600 });
	try {
		return await invoke('notes:invoices', path);
	} finally {
		await rm(path);
	}
}

/** Applies a trusted credit command through the real console with a dedicated input file. */
export async function applyCreditCommand(invoke, root, input) {
	const path = resolve(root, 'wallet-' + randomBytes(8).toString('hex') + '.json');
	await writeFile(path, JSON.stringify(input), { flag: 'wx', mode: 0o600 });
	try {
		const result = await invoke('notes:credits', path);
		const monthly = (result.balance ?? result).monthly;
		if (monthly) monthly.endsAt = new Date(monthly.endsAt).toISOString();
		return result;
	} finally {
		await rm(path);
	}
}

/** Runs each normal Notes migration and console against its own disposable loopback database. */
export async function withNotesBilling(goCheckout, rustCheckout, verify, {
	migrate = true, redisCache = false, rustFeatures = [], goExample = redisCache ? 'notes-redis' : null, nativeBinaries = preparedNativeNotes(),
} = {}) {
	assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Use a disposable loopback MariaDB database.');
	const base = new URL(process.env.DB3_TEST_DATABASE_URL);
	assert.ok(['mysql:', 'mariadb:'].includes(base.protocol) && ['127.0.0.1', 'localhost'].includes(base.hostname));
	const access = { host: base.hostname, port: Number(base.port || 3306), user: decodeURIComponent(base.username),
		password: decodeURIComponent(base.password), connectTimeout: 5_000 };
	const go = resolve(goCheckout);
	const rust = resolve(rustCheckout);
	const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-billing-'));
	let admin;
	try {
		const goBinary = nativeBinaries ? resolve(nativeBinaries.go) : resolve(root, 'db3-notes');
		const rustBinary = nativeBinaries ? resolve(nativeBinaries.rust) : resolve(root, 'db3-rust-notes');
		if (!nativeBinaries) {
			if (goExample) prepare('Go Notes example build', 'go', ['build', '-mod=readonly', '-o', goBinary, '.'],
				resolve(go, 'examples', goExample), { ...process.env, GOWORK: 'off' });
			else prepare('Go Notes build', 'go', ['build', '-o', goBinary, './cmd/db3-notes'], go);
			const features = redisCache ? [...rustFeatures, 'redis-cache'] : rustFeatures;
			prepare('Rust Notes build', 'cargo', ['build', '--locked', '-p', 'db3-demo', '--no-default-features',
				...(features.length ? ['--features', features.join(',')] : [])], rust);
			await copyFile(resolve(rust, process.env.CARGO_TARGET_DIR || 'target', 'debug', 'db3-demo'), rustBinary);
		}
		admin = await createConnection(access);
		for (const edition of [
			{ name: 'TypeScript', ...typescriptNotesProject(), migrate: 'db:migrate', spans: 'billing_usage_spans', spends: 'billing_credit_spends', grants: 'billing_credit_grants', renewals: 'billing_credit_grants' },
			{ name: 'Go', cwd: go, command: goBinary, prefix: [], migrate: '-migrate', spans: 'db3_billing_meter_spans', spends: 'db3_credit_spends', grants: 'db3_credit_grants', renewals: 'db3_credit_allowance_periods' },
			{ name: 'Rust', cwd: rust, command: rustBinary, prefix: [], migrate: '--migrate', spans: 'db3_billing_meter_spans', spends: 'db3_credit_spends', grants: 'db3_credit_grants', renewals: 'db3_credit_allowance_periods' },
		]) {
			const schema = 'db3_billing_fixture_' + randomBytes(8).toString('hex');
			const database = new URL(base);
			database.protocol = 'mysql:';
			database.pathname = '/' + schema;
			const env = {
				...process.env, NODE_ENV: 'test', DB_CONNECTION: 'mariadb', DATABASE_URL: database.toString(),
				APP_ORIGIN: 'http://127.0.0.1:3000', DB3_DEMO_DATABASE_URL: database.toString(), DB3_DEMO_DATA_ROOT: root,
				DB3_DATABASE_DSN: access.user + ':' + access.password + '@tcp(' + access.host + ':' + access.port + ')/' + schema + '?parseTime=true',
				OPENAI_API_KEY: '', DB3_AI_API_KEY: '', STRIPE_SECRET_KEY: '', QUEUE_DRIVER: 'database',
				DB3_NOTES_STRIPE_WEBHOOK_SECRET: '', DB3_NOTES_STRIPE_API_KEY: '', DB3_NOTES_STRIPE_API_ORIGIN: '',
				DB3_NOTES_PLAN_STARTED_FILE: '',
				DB3_NOTES_INVOICE_SIMULATION: '1',
				DB3_NOTES_INVOICE_PROVIDER: '',
				DB3_NOTES_WEB_PUSH: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_RECOVERY_OUTBOX: '',
				DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '',
			};
			delete env.DB3_NOTES_FLOW_FILE;
			/** Starts a fresh console process and reads its structured receipt using configured test dependencies. */
			function consoleWith(overrides) {
				return async (...args) => {
					const { stdout } = await exec(edition.command, [...edition.prefix, ...args], { cwd: edition.cwd, env: { ...env, ...overrides }, timeout: 30_000 });
					return JSON.parse(stdout);
				};
			}
			await admin.query('CREATE DATABASE ??', [schema]);
			try {
				if (migrate) prepare(edition.name + ' Notes migration', edition.command, [...edition.prefix, edition.migrate], edition.cwd, env);
				await verify({ admin, schema, edition, env, invoke: consoleWith({}), consoleWith, root });
			} finally {
				await admin.query('DROP DATABASE ??', [schema]);
			}
		}
	} finally {
		try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
	}
}
