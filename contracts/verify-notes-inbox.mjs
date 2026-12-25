import assert from 'node:assert/strict';

const hint = { type: 'inbox.changed' };
const inboxRoute = '/api/inbox';

/** Exercises durable, recipient-owned notices through actual Notes HTTP and WebSocket connections. */
export async function verifyNotesInbox(origin, fixture, sockets, { connect, subscribe, request }) {
	await request(origin, inboxRoute, 401);
	/** Registers an isolated account and creates the real note used by the inbox scope policy. */
	async function account(user, localName) {
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
			...user, email: localName + '@example.test',
		} });
		assert.ok(cookie);
		const { data: { user: { id } } } = await request(origin, '/api/me', 200, { cookie });
		const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: fixture.note });
		await request(origin, inboxRoute + '/read', 200, { method: 'POST', cookie, body: {} });
		return { id, cookie, noteId: note.id };
	}
	const owner = await account(fixture.owner, 'inbox-owner');
	const other = await account(fixture.other, 'inbox-other');
	const scope = '?noteId=' + owner.noteId;
	/** Reads one authenticated inbox page using the shared projection. */
	async function page(actor, query = scope) {
		const reply = await request(origin, inboxRoute + query, 200, { cookie: actor.cookie });
		assert.match(reply.headers.get('cache-control') ?? '', /\bno-store\b/);
		return reply.data;
	}
	/** Starts a private watcher and consumes its initial reconciliation hint. */
	async function watch(actor) {
		const peer = await connect(origin, actor.cookie, sockets, { path: fixture.inboxSocketPath });
		assert.deepEqual(await peer.next(), { type: 'ready' });
		assert.deepEqual(await peer.next(), hint);
		return peer;
	}
	/** Submits a demo notice to the caller and resolves its durable receipt. */
	async function create(actor, presentation, status, noteId = actor.noteId) {
		return (await request(origin, inboxRoute + '/demo', status, { method: 'POST', cookie: actor.cookie, body: { presentation, noteId } })).data;
	}
	/** Applies one recipient action against the chosen authorized scope. */
	async function update(actor, id, transition, expected = 200, query = scope) {
		return (await request(origin, inboxRoute + '/' + id + query, expected, { method: 'POST', cookie: actor.cookie, body: { transition } })).data;
	}
	/** Marks a subject or the current scope read and returns the actual change count. */
	async function read(actor, body, query = scope) {
		return (await request(origin, inboxRoute + '/read' + query, 200, { method: 'POST', cookie: actor.cookie, body })).data.read;
	}
	const ownerPeer = await watch(owner);
	const otherPeer = await watch(other);
	const ownChannel = 'inbox:' + owner.id;
	const foreignChannel = 'inbox:' + other.id;
	await subscribe(otherPeer, ownChannel, false);
	assert.deepEqual(await page(owner), { items: [], unreadCount: 0, nextBefore: null });

	const banner = await create(owner, 'banner', 201);
	assert.deepEqual(banner, { id: banner.id, userId: owner.id, status: 'created' });
	assert.deepEqual(await ownerPeer.next(), hint);
	await subscribe(otherPeer, ownChannel, false);
	const published = (await page(owner)).items[0];
	assert.deepEqual(published, {
		id: banner.id, type: 'notes.review', subject: 'note:' + owner.noteId,
		message: {
			title: 'Review your note', body: 'Open the notebook to review your saved note.',
			presentation: 'banner', severity: 'success', context: { app: 'notes' },
			action: { label: 'View notebook', href: '/#notebook' },
		},
		createdAt: published.createdAt, readAt: null, dismissedAt: null, archivedAt: null,
	});
	assert.equal(new Date(published.createdAt).toISOString(), published.createdAt);
	const existing = await create(owner, 'banner', 200);
	assert.deepEqual(existing, { ...banner, status: 'existing' });
	await subscribe(ownerPeer, foreignChannel, false);
	await create(other, 'banner', 403, owner.noteId);
	await request(origin, inboxRoute + scope, 403, { cookie: other.cookie });
	await update(other, banner.id, 'read', 404, '?noteId=' + other.noteId);

	const toast = await create(owner, 'toast', 201);
	assert.deepEqual(await ownerPeer.next(), hint);
	const first = await page(owner, scope + '&limit=1');
	assert.equal(first.items.length, 1);
	assert.equal(first.unreadCount, 2);
	assert.equal(first.nextBefore, first.items[0].id);
	const second = await page(owner, scope + '&limit=1&before=' + first.nextBefore);
	assert.equal(second.items.length, 1);
	assert.equal(second.unreadCount, 2);
	assert.equal(second.nextBefore, null);
	assert.deepEqual([first.items[0].id, second.items[0].id].sort(), [banner.id, toast.id].sort());
	await update(owner, banner.id, 'read', 404, '');

	assert.deepEqual(await update(owner, banner.id, 'read'), { ok: true });
	assert.deepEqual(await ownerPeer.next(), hint);
	const activeBanner = await page(owner, scope + '&view=banners');
	assert.deepEqual(activeBanner.items.map(item => item.id), [banner.id]);
	assert.equal(activeBanner.unreadCount, 1);
	assert.ok(activeBanner.items[0].readAt);
	await update(owner, banner.id, 'read');
	await subscribe(ownerPeer, foreignChannel, false);
	assert.equal((await page(owner, scope + '&view=banners')).items[0].readAt, activeBanner.items[0].readAt);

	await update(owner, banner.id, 'unread');
	assert.deepEqual(await ownerPeer.next(), hint);
	const unread = await page(owner, scope + '&view=unread');
	assert.equal(unread.items.length, 2);
	assert.ok(unread.items.every(item => item.readAt === null));
	await update(owner, banner.id, 'dismiss');
	assert.deepEqual(await ownerPeer.next(), hint);
	assert.deepEqual(await page(owner, scope + '&view=banners'), { items: [], unreadCount: 2, nextBefore: null });

	assert.equal(await read(owner, { subject: 'note:' + other.noteId }), 0);
	await subscribe(ownerPeer, foreignChannel, false);
	assert.equal(await read(owner, { subject: 'note:' + owner.noteId }), 2);
	assert.deepEqual(await ownerPeer.next(), hint);
	assert.deepEqual(await page(owner, scope + '&view=unread'), { items: [], unreadCount: 0, nextBefore: null });
	const dismissed = (await page(owner)).items.find(item => item.id === banner.id);
	assert.ok(dismissed?.readAt);
	assert.ok(dismissed.dismissedAt);
	assert.deepEqual(await create(owner, 'banner', 200), existing);
	await subscribe(ownerPeer, foreignChannel, false);
	assert.deepEqual((await page(owner)).items.find(item => item.id === banner.id), dismissed);
	await update(owner, banner.id, 'archive');
	assert.deepEqual(await ownerPeer.next(), hint);
	assert.deepEqual(await create(owner, 'banner', 200), existing);
	await subscribe(ownerPeer, foreignChannel, false);
	assert.deepEqual((await page(owner)).items.map(item => item.id), [toast.id]);
	await subscribe(otherPeer, ownChannel, false);
	await Promise.all([ownerPeer.close(), otherPeer.close()]);

	// While disconnected, write into the account inbox and reconcile it on the next socket.
	const { data: accountNotice } = await request(origin, inboxRoute + '/demo', 201, {
		method: 'POST', cookie: owner.cookie, body: { presentation: 'inbox' },
	});
	const reconnected = await watch(owner);
	const accountPage = await page(owner, '?view=unread');
	assert.deepEqual(accountPage.items.map(item => item.id), [accountNotice.id]);
	assert.equal(accountPage.items[0].subject, null);
	assert.equal(await read(owner, {}, ''), 1);
	assert.deepEqual(await reconnected.next(), hint);
	assert.equal((await page(owner, '?view=unread')).unreadCount, 0);
	await reconnected.close();
	return { owner, scope, toastId: toast.id };
}

/** Confirms a restarted web process preserves read state, subjects and archives. */
export async function verifyNotesInboxAfterRestart(origin, snapshot, request) {
	const { owner, scope, toastId } = snapshot;
	const { data } = await request(origin, inboxRoute + scope, 200, { cookie: owner.cookie });
	assert.equal(data.unreadCount, 0);
	assert.equal(data.items.length, 1);
	assert.equal(data.items[0].id, toastId);
	assert.equal(data.items[0].subject, 'note:' + owner.noteId);
	assert.ok(data.items[0].readAt);
}
