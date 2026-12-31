import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';

/** Starts a loopback S3 fixture with synthetic credentials and optional public object delivery. */
export async function startLoopbackS3({ bucket, prefix, maxBytes, list, copy, onDelete, objectFailure, objectRead, multipartFailure, publicReads = false }) {
	const accessKeyId = 'db3-contract-key';
	const secretAccessKey = 'db3-contract-secret';
	const sessionToken = 'db3-contract-session';
	const objects = new Map();
	const metadata = new Map();
	const uploads = new Map();
	const completed = [];
	const aborted = [];
	let nextUpload = 0;
	let revision = 0;
	const server = createServer((request, reply) => {
		provide(request, reply).catch(error => {
			if (request.aborted && error.code === 'ECONNRESET') return;
			process.stderr.write('S3 fixture: ' + error.message + '\n');
			if (!reply.destroyed && !reply.headersSent) respond(reply, 500, '<Error><Code>InternalError</Code></Error>');
		});
	});

	/** Publishes bytes and their metadata as one provider operation. */
	function publish(key, bytes, contentType = 'application/octet-stream', acl = 'private') {
		const etag = '"fixture-' + ++revision + '"';
		objects.set(key, bytes);
		metadata.set(key, { contentType, etag, acl });
		return etag;
	}

	/** Checks the prefix and handles signed object operations with a bounded fixture body. */
	async function provide(request, reply) {
		const target = new URL(request.url, 'http://127.0.0.1');
		const name = decodeURIComponent(target.pathname);
		const anonymous = publicReads && !request.headers.authorization
			&& (request.method === 'GET' || request.method === 'HEAD') && !target.search;
		if (!anonymous) {
			assert.ok(request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 Credential=' + accessKeyId + '/'),
				'The fixture received a request without its synthetic signing identity.');
			assert.equal(request.headers['x-amz-security-token'], sessionToken, 'The SDK lost the configured session token.');
		}
		if (request.method === 'GET' && target.searchParams.get('list-type') === '2') {
			assert.ok(name === '/' + bucket || name === '/' + bucket + '/');
			const filter = target.searchParams.get('prefix') ?? '';
			assert.ok(filter === prefix || filter.startsWith(prefix + '/'), 'Listing must stay within the configured prefix.');
			const listing = list ? list(target.searchParams, objects) :
				s3ListPage(bucket, filter, [...objects].filter(([key]) => key.startsWith(filter)));
			return respond(reply, 200, listing);
		}
		assert.ok(name.startsWith('/' + bucket + '/' + prefix + '/'), 'An object request escaped the configured prefix.');
		const key = name.slice(bucket.length + 2);
		if (anonymous && metadata.get(key)?.acl !== 'public-read') {
			return respond(reply, 403, '<Error><Code>AccessDenied</Code></Error>');
		}
		if (target.searchParams.has('uploads') || target.searchParams.has('uploadId')) {
			return multipart(request, reply, target.searchParams, key);
		}
		const fault = objectFailure?.({ key, method: request.method, bytes: objects.get(key) });
		if (fault) return respond(reply, fault.status, fault.body);
		switch (request.method) {
			case 'PUT': {
				const from = request.headers['x-amz-copy-source'];
				if (from) {
					assert.ok(copy, 'This scenario does not use server-side copies.');
					const reference = decodeURIComponent(from).replace(/^\//, '');
					assert.ok(reference.startsWith(bucket + '/' + prefix + '/'));
					const source = reference.slice(bucket.length + 1);
					const precondition = request.headers['x-amz-copy-source-if-match'];
					if (precondition && precondition !== metadata.get(source)?.etag) {
						return respond(reply, 412, '<Error><Code>PreconditionFailed</Code></Error>');
					}
					const outcome = copy(reference, key, precondition);
					if (outcome.ok) publish(key, Buffer.from(objects.get(source)), metadata.get(source)?.contentType);
					return respond(reply, 200, outcome.response);
				}
				const etag = publish(key, await readBounded(request, maxBytes), request.headers['content-type'], request.headers['x-amz-acl']);
				reply.setHeader('ETag', etag);
				return respond(reply, 200, '');
			}
			case 'HEAD':
			case 'GET': {
				const bytes = objects.get(key);
				if (request.method === 'GET' && objectRead && await objectRead({ key, bytes, reply })) return;
				if (!bytes) return respond(reply, 404, '<Error><Code>NoSuchKey</Code></Error>');
				reply.setHeader('Last-Modified', 'Tue, 10 Nov 2026 12:00:00 GMT');
				reply.setHeader('Content-Type', metadata.get(key)?.contentType ?? 'application/octet-stream');
				if (metadata.has(key)) reply.setHeader('ETag', metadata.get(key).etag);
				return respond(reply, 200, bytes);
			}
			case 'DELETE':
				onDelete?.(key);
				objects.delete(key);
				metadata.delete(key);
				return respond(reply, 204, '');
			default:
				return respond(reply, 405, '');
		}
	}

	/** Holds proposed part bytes separately until an ordered completion confirms the new object. */
	async function multipart(request, reply, query, key) {
		if (request.method === 'POST' && query.has('uploads')) {
			const id = 'upload-' + ++nextUpload;
			uploads.set(id, { key, contentType: request.headers['content-type'], acl: request.headers['x-amz-acl'], parts: new Map() });
			return respond(reply, 200, '<InitiateMultipartUploadResult><Bucket>' + xml(bucket)
				+ '</Bucket><Key>' + xml(key) + '</Key><UploadId>' + id + '</UploadId></InitiateMultipartUploadResult>');
		}
		const id = query.get('uploadId');
		assert.equal(request.headers['x-amz-acl'], undefined, 'An object ACL belongs on multipart initiation only.');
		const upload = uploads.get(id);
		if (!upload || upload.key !== key) return respond(reply, 404, '<Error><Code>NoSuchUpload</Code></Error>');
		if (request.method === 'DELETE') {
			uploads.delete(id);
			aborted.push(key);
			return respond(reply, 204, '');
		}
		if (request.method === 'PUT') {
			const number = Number(query.get('partNumber'));
			assert.ok(Number.isInteger(number) && number >= 1 && number <= 10_000);
			const bytes = await readBounded(request, maxBytes);
			const refused = multipartFailure?.({ phase: 'part', key, number });
			if (refused) return respond(reply, refused.status, refused.body);
			const etag = '"' + id + '-' + number + '"';
			upload.parts.set(number, { bytes, etag });
			reply.setHeader('ETag', etag);
			return respond(reply, 200, '');
		}
		assert.equal(request.method, 'POST');
		const document = (await readBounded(request, 64 * 1024)).toString('utf8');
		const parts = [...document.matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map(([, part], index) => {
			const number = Number(part.match(/<PartNumber>(\d+)<\/PartNumber>/)?.[1]);
			assert.equal(number, index + 1, 'The completion must list ordered parts.');
			const saved = upload.parts.get(number);
			assert.ok(saved);
			const etag = part.match(/<ETag>([^<]+)<\/ETag>/)?.[1]?.replace(/&(?:quot|#34|#x22);/gi, '"');
			assert.equal(etag, saved.etag, 'The completion must include the acknowledged ETag.');
			return saved.bytes;
		});
		assert.equal(parts.length, upload.parts.size);
		assert.ok(parts.length && parts.slice(0, -1).every(part => part.length >= (5 << 20)));
		assert.ok(parts.reduce((total, part) => total + part.length, 0) <= maxBytes);
		const refused = multipartFailure?.({ phase: 'complete', key });
		if (refused) return respond(reply, refused.status, refused.body);
		publish(key, Buffer.concat(parts), upload.contentType, upload.acl);
		uploads.delete(id);
		completed.push({ key, sizes: parts.map(part => part.length) });
		return respond(reply, 200, '<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
			+ '<Bucket>' + xml(bucket) + '</Bucket><Key>' + xml(key) + '</Key><ETag>&quot;complete-' + id
			+ '&quot;</ETag></CompleteMultipartUploadResult>');
	}

	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const endpoint = 'http://127.0.0.1:' + server.address().port;
	const config = { driver: 's3', endpoint, bucket, prefix, forcePathStyle: true, region: 'us-east-1', accessKeyId, secretAccessKey, sessionToken };
	/** Closes only this fixture's listener and any connections held by its SDK clients. */
	async function close() {
		server.closeAllConnections();
		await new Promise(accept => server.close(accept));
	}
	return { config, objects, metadata, multipart: { uploads, completed, aborted }, close };
}

/** Consumes one limited fixture request without retaining an unbounded body. */
async function readBounded(request, maximum) {
	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		assert.ok(size <= maximum, 'Fixture input exceeded its test limit.');
		chunks.push(chunk);
	}
	return Buffer.concat(chunks, size);
}

/** Encodes one object listing page, including an optional continuation token. */
export function s3ListPage(bucket, prefix, files, nextToken, directories = [], metadata) {
	const contents = files.map(([key, value]) => {
		const attrs = metadata?.get(key) ?? { lastModified: '2026-11-10T12:00:00Z', size: value.length };
		const modified = attrs.lastModified === undefined ? '' : '<LastModified>' + xml(attrs.lastModified) + '</LastModified>';
		const size = attrs.size === undefined ? '' : '<Size>' + xml(String(attrs.size)) + '</Size>';
		return '<Contents><Key>' + xml(key) + '</Key>' + modified + '<ETag>fixture</ETag>' +
			size + '<StorageClass>STANDARD</StorageClass></Contents>';
	}).join('');
	const next = nextToken ? '<NextContinuationToken>' + xml(nextToken) + '</NextContinuationToken>' : '';
	const prefixes = directories.map(directory => '<CommonPrefixes><Prefix>' + xml(directory) + '</Prefix></CommonPrefixes>').join('');
	return '<ListBucketResult><Name>' + xml(bucket) + '</Name><Prefix>' + xml(prefix) +
		'</Prefix><MaxKeys>256</MaxKeys><IsTruncated>' + Boolean(nextToken) + '</IsTruncated>' + next + contents + prefixes + '</ListBucketResult>';
}

/** Escapes keys and continuation metadata for the fixture's XML responses. */
function xml(text) {
	return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Sends the entire fixture response, including deliberate protocol-level errors. */
function respond(reply, status, body) {
	reply.statusCode = status;
	reply.setHeader('Content-Length', Buffer.byteLength(body));
	reply.end(body);
}
