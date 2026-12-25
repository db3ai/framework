import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';

const sender = 'Notes <notes@example.test>';
const domain = 'mg.example.test';
const resendKey = 'fixture-resend-key';
const mailgunKey = 'fixture-mailgun-key';

/** Runs one test-owned mail API with production-style replies and a synthetic redirect target. */
export async function startLoopbackMail(provider, verifyMessage = verifyReviewMessage, verifyResendHeaders = verifyNotificationHeaders) {
	const requests = [];
	const failures = [];
	const accepted = new Set();
	const receipts = new Map();
	let action = 'accept';
	let observe;
	let redirects = 0;
	let target;

	/** Verifies the actual provider request and models its acceptance and idempotency response. */
	async function handle(request, response) {
		if (request.url === '/unexpected') {
			redirects++;
			return response.writeHead(200).end('{"id":"redirected"}');
		}
		assert.equal(request.method, 'POST');
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = Buffer.concat(chunks);
		const type = request.headers['content-type'];
		const retryKey = request.headers['idempotency-key'] ?? null;
		if (provider === 'resend') {
			assert.equal(request.url, '/resend/emails');
			verifyResendHeaders(request.headers.authorization, retryKey);
			assert.match(type, /^application\/json/);
			verifyMessage(JSON.parse(body.toString()));
		} else {
			assert.equal(request.url, '/mailgun/v3/' + domain + '/messages');
			assert.equal(request.headers.authorization, 'Basic ' + Buffer.from('api:' + mailgunKey).toString('base64'));
			const form = await new Response(body, { headers: { 'content-type': type } }).formData();
			verifyMessage({ ...Object.fromEntries(form), to: form.getAll('to') });
			assert.equal(retryKey, null);
		}
		const outcome = action;
		const inspect = observe;
		action = 'accept';
		observe = undefined;
		requests.push({ retryKey, outcome });
		await inspect?.();
		if (outcome === 'quota') {
			return response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' })
				.end('{"name":"rate_limit_exceeded","message":"private simulated provider detail"}');
		}
		if (outcome === 'redirect') return response.writeHead(307, { location: target + '/unexpected' }).end();

		const id = (retryKey && receipts.get(retryKey)) || provider + '-accepted-' + (accepted.size + 1);
		accepted.add(id);
		if (retryKey) receipts.set(retryKey, id);
		if (outcome === 'lose-acknowledgement') return response.destroy();
		return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id }));
	}

	const server = createServer((request, response) => {
		handle(request, response).catch(error => {
			failures.push(error);
			if (!response.headersSent) response.writeHead(500);
			response.end('Invalid test request');
		});
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	target = 'http://127.0.0.1:' + server.address().port;
	return {
		env: {
			DB3_NOTES_NOTIFICATION_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: provider, MAIL_FROM: sender,
			RESEND_BASE_URL: target + '/resend', RESEND_API_KEY: resendKey,
			MAILGUN_BASE_URL: target + '/mailgun/v3', MAILGUN_API_KEY: mailgunKey, MAILGUN_DOMAIN: domain,
		},
		requests, accepted,
		/** Applies one outcome and optionally inspects the real caller while its request is open. */
		next(outcome, beforeReply) { action = outcome; observe = beforeReply; },
		/** Confirms every request matched the API and no redirect was followed. */
		verify() {
			assert.equal(redirects, 0);
			assert.deepEqual(failures, []);
		},
		/** Closes only the fixture listener and its client connections. */
		async close() {
			const closed = once(server, 'close');
			server.close();
			server.closeAllConnections();
			await closed;
		},
	};
}

/** Verifies the notification sample's shared credential and stable retry identity. */
function verifyNotificationHeaders(authorization, retryKey) {
	assert.equal(authorization, 'Bearer ' + resendKey);
	assert.ok(retryKey);
}

/** Checks the fixed mail sent by the notification reference app. */
function verifyReviewMessage(message) {
	assert.deepEqual(message, {
		from: sender, to: ['owner@example.test'], subject: 'Review your note', text: 'Open Notes to review the saved note.',
	});
}
