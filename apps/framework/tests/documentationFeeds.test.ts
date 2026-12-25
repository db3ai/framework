import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerDocumentationFeeds } from '../server/registerDocumentationFeeds';

test('documentation feeds expose registry Markdown and public discovery files', async t => {
	const server = Fastify();

	t.after(async () => {
		await server.close();
	});
	registerDocumentationFeeds(server, { origin: 'https://preview.db3.ai' });

	const [llms, full, article, sitemap, robots, missing] = await Promise.all([
		server.inject('/framework/llms.txt'),
		server.inject('/framework/llms-full.txt'),
		server.inject('/framework/docs/queue-overview.md'),
		server.inject('/framework/sitemap.xml'),
		server.inject('/framework/robots.txt'),
		server.inject('/framework/docs/not-a-real-article.md'),
	]);

	assert.equal(llms.statusCode, 200);
	assert.match(llms.headers['content-type'] ?? '', /^text\/plain/);
	assert.match(llms.headers['cache-control'] ?? '', /stale-while-revalidate/);
	assert.match(llms.body, /exported TypeScript contracts/);

	assert.equal(full.statusCode, 200);
	assert.match(full.body, /complete documentation/);

	assert.equal(article.statusCode, 200);
	assert.match(article.headers['content-type'] ?? '', /^text\/markdown/);
	assert.equal(article.headers.link, '<https://preview.db3.ai/framework/docs/queue-overview>; rel="canonical"');
	assert.match(article.body, /Behavioural verification/);

	assert.equal(sitemap.statusCode, 200);
	assert.match(sitemap.headers['content-type'] ?? '', /^application\/xml/);
	assert.match(sitemap.body, /https:\/\/preview\.db3\.ai\/framework\/docs\/queue-overview/);

	assert.equal(robots.statusCode, 200);
	assert.match(robots.body, /https:\/\/preview\.db3\.ai\/framework\/sitemap\.xml/);
	assert.equal(missing.statusCode, 404);
});

test('feed registration defaults to the canonical db3.ai origin', async t => {
	const server = testServer(t);

	registerDocumentationFeeds(server);

	const article = await server.inject('/framework/docs/welcome.md');

	assert.equal(article.statusCode, 200);
	assert.equal(article.headers.link, '<https://db3.ai/framework/docs/welcome>; rel="canonical"');
	assert.match(article.body, /https:\/\/db3\.ai\/framework\/docs\/welcome\.md/);
});

/**
 * Creates a Fastify test server and registers deterministic teardown.
 *
 * @param context - Node test context that owns server cleanup.
 * @returns Empty Fastify server ready for route registration.
 */
function testServer(context: TestContext): FastifyInstance {
	const server = Fastify();

	context.after(async () => {
		await server.close();
	});

	return server;
}

/** Keeps supporting references accessible without silently changing a guide's contents. */
test('service references are explicit public resources and never arbitrary repository reads', async t => {
	const server = testServer(t);
	registerDocumentationFeeds(server);
	const guide = await server.inject('/framework/docs/apps.md');
	const reference = await server.inject('/framework/docs/apps/reference.md');
	assert.equal(guide.statusCode, 200);
	assert.match(guide.body, /Create a sub app/);
	assert.match(guide.body, /https:\/\/db3\.ai\/framework\/docs\/apps\/reference.md/);
	assert.doesNotMatch(guide.body, /# Sub apps: add a folder, then install/);
	assert.equal(reference.statusCode, 200);
	assert.match(reference.headers['content-type'] ?? '', /^text\/markdown/);
	assert.match(reference.body, /# Sub apps: add a folder, then install/);
	assert.equal((await server.inject('/framework/docs/internal-plan/reference.md')).statusCode, 404);
});

test('native installation guides start from public tags and include consumer dependencies', async t => {
	const server = testServer(t);
	registerDocumentationFeeds(server);
	for (const language of ['go', 'rust']) {
		const guide = await server.inject(`/framework/docs/${language}/0.1.0/getting-started.md`);
		assert.equal(guide.statusCode, 200);
		assert.ok(guide.body.includes(`git clone --depth 1 --branch v0.1.0 https://github.com/db3ai/framework-${language}.git`));
		assert.match(guide.body, /export DATABASE_URL=/);
		assert.doesNotMatch(guide.body, /\/path\/to\/|framework-preview\/|scripts\/go\.sh/);
		if (language === 'go') assert.ok(guide.body.includes('go get github.com/db3ai/framework-go@v0.1.0'));
		else assert.ok(guide.body.includes('git = "https://github.com/db3ai/framework-rust.git", tag = "v0.1.0"'));
	}
});

test('0.2.0 guides install the matching public edition and retain the preview', async () => {
	const server = Fastify();
	registerDocumentationFeeds(server, {});
	try {
		for (const language of ['typescript', 'go', 'rust']) {
			const guide = await server.inject(`/framework/docs/${language}/0.2.0/getting-started.md`);
			assert.equal(guide.statusCode, 200);
			assert.ok(guide.body.includes(language === 'typescript' ? '@db3.ai/create@0.2.0' : `--branch v0.2.0 https://github.com/db3ai/framework-${language}.git`));
			const previous = await server.inject(`/framework/docs/${language}/0.1.0/getting-started.md`);
			assert.equal(previous.statusCode, 200);
			assert.doesNotMatch(previous.body, /@0\.2\.0|--branch v0\.2\.0/);
		}
	} finally {
		await server.close();
	}
});
