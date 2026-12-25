import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createConnection } from 'mysql2/promise';

/** Provides the disposable anchor used by Go Auth tests to open their own schemas. */
export async function withGoAuthDatabase(endpoint, run) {
	const database = new URL(endpoint);
	assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname));
	const username = decodeURIComponent(database.username);
	const password = decodeURIComponent(database.password);
	const port = Number(database.port || 3306);
	const admin = await createConnection({ host: database.hostname.replace(/^\[|\]$/g, ''), port, connectTimeout: 5000, user: username, password });
	const schema = 'db3_go_test_auth_' + randomBytes(8).toString('hex');
	let created = false;
	try {
		await admin.query('CREATE DATABASE ??', [schema]);
		created = true;
		return await run(username + ':' + password + '@tcp(' + database.hostname + ':' + port + ')/' + schema + '?parseTime=true');
	} finally {
		try {
			if (created) await admin.query('DROP DATABASE ??', [schema]);
		} finally {
			await admin.end();
		}
	}
}
