import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createMailFromEnv } from '@db3.ai/app/mail';

interface MailCase {
	name: string;
	settings: Record<string, string>;
	fallbackSender?: string;
	defaultDirectory?: boolean;
	transport?: string;
	sender?: string;
	requestPath?: string;
	reject?: boolean;
}

const fixture = JSON.parse(await readFile(new URL('../fixtures/mail-environment-v1.json', import.meta.url), 'utf8')) as {
	recipient: string;
	accepted: string;
	subject: string;
	text: string;
	retryKey: string;
	cases: MailCase[];
};

for (const scenario of fixture.cases) {
	test(scenario.name, async () => {
		const originalDirectory = process.cwd();
		const root = await realpath(await mkdtemp(join(tmpdir(), 'db3-mail-environment-')));
		const directory = scenario.defaultDirectory ? join(root, 'storage', 'mail') : join(root, 'previews');
		const requests: { url?: string; method?: string; headers: IncomingHttpHeaders; body: string }[] = [];
		const simulator = createServer(async (request, response) => {
			const chunks = [];
			for await (const part of request) chunks.push(part);
			requests.push({ url: request.url, method: request.method, headers: request.headers, body: Buffer.concat(chunks).toString() });
			response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":"mail-fixture"}');
		});
		try {
			process.chdir(root);
			simulator.listen(0, '127.0.0.1');
			await once(simulator, 'listening');
			const address = simulator.address();
			assert.ok(address && typeof address !== 'string');
			const url = 'http://127.0.0.1:' + address.port;
			const env = { ...scenario.settings, ...(scenario.defaultDirectory ? {} : { MAIL_FILE_DIRECTORY: directory }),
				RESEND_BASE_URL: url + '/resend', MAILGUN_BASE_URL: url + '/mailgun/v3' };
			const options = { from: scenario.fallbackSender };
			if (scenario.reject) {
				assert.throws(() => createMailFromEnv(env, options), /is required|are required/);
				assert.equal(requests.length, 0);
				await assert.rejects(stat(directory), { code: 'ENOENT' });
				return;
			}
			const mail = createMailFromEnv(env, options);
			assert.equal(requests.length, 0);
			await assert.rejects(stat(directory), { code: 'ENOENT' });
			const delivery = await mail.send({
				to: fixture.recipient, subject: fixture.subject, text: fixture.text, idempotencyKey: fixture.retryKey,
			});
			assert.equal(delivery.transport, scenario.transport);
			assert.deepEqual(delivery.accepted, [fixture.accepted]);
			if (scenario.transport === 'file') {
				assert.equal(requests.length, 0);
				assert.ok(delivery.path);
				assert.equal(dirname(delivery.path), directory);
				const preview = JSON.parse(await readFile(delivery.path, 'utf8'));
				assert.equal(preview.from, scenario.sender);
				assert.deepEqual(preview.to, [fixture.recipient]);
				assert.equal(preview.subject, fixture.subject);
				assert.equal(preview.text, fixture.text);
				return;
			}
			assert.equal(delivery.id, 'mail-fixture');
			assert.equal(requests.length, 1);
			const [request] = requests;
			assert.equal(request.method, 'POST');
			assert.equal(request.url, scenario.requestPath);
			if (scenario.transport === 'resend') {
				assert.equal(request.headers.authorization, 'Bearer ' + scenario.settings.RESEND_API_KEY);
				assert.equal(request.headers['idempotency-key'], fixture.retryKey);
				assert.equal(JSON.parse(request.body).from, scenario.sender);
			} else {
				assert.equal(request.headers.authorization, 'Basic ' + Buffer.from('api:' + scenario.settings.MAILGUN_API_KEY).toString('base64'));
				assert.equal(new URLSearchParams(request.body).get('from'), scenario.sender);
			}
		} finally {
			try {
				await new Promise<void>(resolve => {
					simulator.close(() => resolve());
					simulator.closeAllConnections();
				});
			} finally {
				process.chdir(originalDirectory);
				await rm(root, { recursive: true, force: true });
			}
		}
	});
}
