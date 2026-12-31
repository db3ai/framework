import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

export const rooms = JSON.parse(await readFile(new URL('fixtures/notes-rooms-v1.json', import.meta.url), 'utf8'));

/** Checks the exact ordered boundary between a durable room snapshot and live tab presence. */
async function enter(client, history = []) {
	assert.deepEqual(await client.next(), { type: 'ready' });
	const start = await client.next();
	assert.ok(typeof start.id === 'string' && start.id.length >= 4);
	assert.deepEqual(start, { type: 'history-start', id: start.id, messages: [] });
	for (const event of history) assert.deepEqual(await client.next(), event);
	assert.deepEqual(await client.next(), { type: 'history-end' });
	const snapshot = await client.next();
	assert.equal(snapshot.type, 'presence');
	const own = snapshot.participants.find(participant => participant.id === start.id);
	assert.ok(own);
	assert.equal(own.cursor, null);
	assert.deepEqual(await client.next(), { type: 'joined', name: own.name });
	assert.deepEqual(await client.next(), { type: 'presence-upsert', participant: own });
	return { own, participants: snapshot.participants };
}

/** Confirms chat was attributed by the host and carries a durable UUID and UTC timestamp. */
function chat(event, author, text) {
	assert.equal(event.type, 'chat');
	assert.match(event.message.id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
	assert.match(event.message.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
	assert.deepEqual(event.message, { id: event.message.id, at: event.message.at, author, text });
	return event;
}

/** Uses real socket and HTTP entry points to check the three admission policies and live room behavior. */
export async function verifyNotesRooms(origin, sockets, owner, other, { connect, rejectOrigin, request }) {
	const account = (await request(origin, '/api/me', 200, { cookie: owner })).data.user;
	await rejectOrigin(origin, owner, 'https://outside.example.test', rooms.lobby);
	await rejectOrigin(origin, owner, undefined, rooms.members);
	const guest = await connect(origin, undefined, sockets, { path: rooms.members });
	await guest.expectCloseWithoutFrame(4401);
	const locked = await connect(origin, owner, sockets, { path: rooms.studio });
	await locked.expectCloseWithoutFrame(4403);
	const member = await connect(origin, owner, sockets, { path: rooms.members });
	const { own: memberProfile } = await enter(member);
	assert.deepEqual([memberProfile.userId, memberProfile.name], [account.id, account.name]);
	member.send(rooms.profile);
	assert.deepEqual(await member.next(), { type: 'presence-upsert', participant: { ...memberProfile, color: rooms.profile.color } });
	await member.close();

	const join = { method: 'POST', cookie: owner, body: { code: rooms.grantCode } };
	await request(origin, rooms.grantPath, 403, { ...join, requestOrigin: 'https://outside.example.test' });
	await request(origin, rooms.grantPath, 400, { ...join, body: { Code: rooms.grantCode } });
	assert.equal((await request(origin, rooms.grantPath, 403, { ...join, body: { code: 'incorrect' } })).data.message, 'Incorrect room code.');
	assert.deepEqual((await request(origin, rooms.grantPath, 200, join)).data, { ok: true });
	assert.deepEqual((await request(origin, rooms.grantPath, 200, join)).data, { ok: true });
	const unrelated = await connect(origin, other, sockets, { path: rooms.studio });
	await unrelated.expectCloseWithoutFrame(4403);
	const studio = await connect(origin, owner, sockets, { path: rooms.studio });
	await enter(studio);

	const lobby = { path: rooms.lobby, publicRoom: true };
	const painter = await connect(origin, owner, sockets, lobby);
	const { own: first } = await enter(painter);
	assert.deepEqual(first, { id: first.id, userId: null, name: 'Guest ' + first.id.slice(0, 4), color: '#6366f1', cursor: null });
	const visitor = await connect(origin, undefined, sockets, lobby);
	const { own: second, participants } = await enter(visitor);
	assert.equal(participants.length, 2);
	assert.ok(participants.every(participant => participant.userId === null));
	assert.deepEqual(await painter.next(), { type: 'joined', name: second.name });
	assert.deepEqual(await painter.next(), { type: 'presence-upsert', participant: second });
	painter.send(rooms.profile);
	const profile = { type: 'presence-upsert', participant: { ...first, name: rooms.guestName, color: rooms.profile.color } };
	assert.deepEqual(await painter.next(), profile);
	assert.deepEqual(await visitor.next(), profile);

	studio.send(rooms.studioChat);
	const privateChat = chat(await studio.next(), account.name, rooms.studioChat.text);
	painter.send({ type: 'cursor', point: rooms.point });
	const cursor = { type: 'cursor', id: first.id, point: rooms.point };
	assert.deepEqual(await painter.next(), cursor);
	assert.deepEqual(await visitor.next(), cursor);
	painter.send({ type: 'cursor', point: null });
	assert.deepEqual(await painter.next(), { ...cursor, point: null });
	assert.deepEqual(await visitor.next(), { ...cursor, point: null });
	painter.send(rooms.chat);
	const publicChat = chat(await painter.next(), rooms.guestName, rooms.chat.text.trim());
	assert.deepEqual(await visitor.next(), publicChat);
	painter.send(rooms.stroke);
	const drawing = await painter.next();
	assert.deepEqual(drawing, { type: 'stroke', stroke: {
		id: drawing.stroke?.id, author: rooms.guestName, color: rooms.stroke.color, points: rooms.stroke.points,
	} });
	assert.match(drawing.stroke.id, /^[a-f0-9-]{36}$/);
	assert.deepEqual(await visitor.next(), drawing);

	painter.send(rooms.forgedChat);
	await painter.expectCloseWithoutFrame(1008);
	assert.deepEqual(await visitor.next(), { type: 'left', name: rooms.guestName });
	assert.deepEqual(await visitor.next(), { type: 'presence-remove', id: first.id });
	await Promise.all([visitor.close(), studio.close()]);
	return { publicChat, drawing, privateChat };
}

/** Verifies that a replacement launcher replays exactly the saved events and retains the studio grant. */
export async function verifyNotesRoomsAfterRestart(origin, sockets, owner, other, history, connect) {
	const lobby = await connect(origin, undefined, sockets, { path: rooms.lobby, publicRoom: true });
	assert.equal((await enter(lobby, [history.publicChat, history.drawing])).participants.length, 1);
	await lobby.close();
	const studio = await connect(origin, owner, sockets, { path: rooms.studio });
	await enter(studio, [history.privateChat]);
	await studio.close();
	const unrelated = await connect(origin, other, sockets, { path: rooms.studio });
	await unrelated.expectCloseWithoutFrame(4403);
}

/** Checks that pending public upgrades count against the source and leave private capacity available. */
export async function verifyNotesRoomCapacity(origin, sockets, owner, { connect, rejectOrigin }) {
	const pending = [];
	for (let index = 0; index < rooms.lobbyPerSource; index++) {
		pending.push(await connect(origin, undefined, sockets, { path: rooms.lobby, pending: true }));
	}
	try {
		await rejectOrigin(origin, undefined, origin, rooms.lobby);
		const member = await connect(origin, owner, sockets, { path: rooms.members });
		await enter(member);
		await member.close();
	} finally {
		await Promise.all(pending.map(client => client.close()));
	}
}
