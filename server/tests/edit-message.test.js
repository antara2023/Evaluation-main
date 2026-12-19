const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Message = require('../src/models/message.model');
const { startTestServer } = require('./helpers');

let t, ann, bob, cat, chatId, annSocket, bobSocket;

// Sends a text message as Ann through the socket and waits until Bob's app has it
const sendAsAnn = async (text) => {
	const received = t.waitFor(bobSocket, 'newMessageReceived');
	annSocket.emit('newMessage', { chatId, message: text });
	return received;
};
const edit = (token, id, content) => t.api('PATCH', `/messages/${id}`, { token, body: { content } });
const stored = (id) => Message.findById(id).lean();

before(async () => {
	t = await startTestServer();
	[ann, bob, cat] = [await t.register('Ann'), await t.register('Bob'), await t.register('Cat')];
	chatId = (await t.api('POST', '/chats', { token: ann.token, body: { userId: bob.user._id } })).body.chat._id;
	[annSocket, bobSocket] = [await t.socketFor(ann.token), await t.socketFor(bob.token)];
});
after(() => t.stop());

test('the sender edits a message: both people see it live and it is stored with editedAt', async () => {
	const msg = await sendAsAnn('helo Bob');
	assert.equal(msg.editedAt, null);

	const annOtherApp = await t.socketFor(ann.token); // Ann's phone, while she edits on the laptop
	const [toBob, toAnn, res] = await Promise.all([
		t.waitFor(bobSocket, 'messageEdited'),
		t.waitFor(annOtherApp, 'messageEdited'),
		edit(ann.token, msg._id, '  hello Bob  '),
	]);
	assert.equal(res.status, 200);
	assert.equal(res.body.message.content, 'hello Bob');
	for (const dto of [toBob, toAnn]) {
		assert.equal(dto._id, msg._id);
		assert.equal(dto.content, 'hello Bob');
		assert.ok(dto.editedAt);
	}

	// survives a reload, for both people
	for (const who of [ann, bob]) {
		const { body } = await t.api('GET', `/messages/${chatId}`, { token: who.token });
		const m = body.messages.find((x) => x._id === msg._id);
		assert.equal(m.content, 'hello Bob');
		assert.ok(m.editedAt);
	}
});

test('the chat list preview shows the edited text when it was the last message, and the chat keeps its place', async () => {
	const msg = await sendAsAnn('last one, typo');
	const before = (await t.api('GET', '/chats', { token: bob.token })).body.chats[0];
	await edit(ann.token, msg._id, 'last one, fixed');
	const after = (await t.api('GET', '/chats', { token: bob.token })).body.chats[0];
	assert.equal(after.lastMessage.content, 'last one, fixed');
	assert.equal(after.lastActivityAt, before.lastActivityAt);
});

test('only the sender can edit: the receiver gets 403 and the text is unchanged', async () => {
	const msg = await sendAsAnn('mine, not yours');
	const res = await edit(bob.token, msg._id, 'hacked');
	assert.equal(res.status, 403);
	assert.equal((await stored(msg._id)).content, 'mine, not yours');
	assert.equal((await stored(msg._id)).editedAt, null);
});

test('a person outside the chat gets 404, the same as for a message that does not exist', async () => {
	const msg = await sendAsAnn('private');
	assert.equal((await edit(cat.token, msg._id, 'nosy')).status, 404);
	assert.equal((await edit(ann.token, '65f0000000000000000000ff', 'ghost')).status, 404);
	assert.equal((await edit(ann.token, 'not-an-id', 'ghost')).status, 404);
	assert.equal((await stored(msg._id)).content, 'private');
});

test('editing needs a login', async () => {
	const msg = await sendAsAnn('login please');
	assert.equal((await t.api('PATCH', `/messages/${msg._id}`, { body: { content: 'x' } })).status, 401);
});

test('after 15 minutes the message can no longer be edited', async () => {
	const msg = await sendAsAnn('too old');
	const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
	await Message.updateOne({ _id: msg._id }, { $set: { createdAt: sixteenMinutesAgo } }, { timestamps: false, overwriteImmutable: true });
	const res = await edit(ann.token, msg._id, 'too late');
	assert.equal(res.status, 403);
	assert.match(res.body.message, /15 minutes/);
	assert.equal((await stored(msg._id)).content, 'too old');

	// still inside the window at 14 minutes
	const fresh = await sendAsAnn('just in time');
	await Message.updateOne({ _id: fresh._id }, { $set: { createdAt: new Date(Date.now() - 14 * 60 * 1000) } }, { timestamps: false, overwriteImmutable: true });
	assert.equal((await edit(ann.token, fresh._id, 'just in time!')).status, 200);
});

test('empty, whitespace-only, over-long and non-text content is refused', async () => {
	const msg = await sendAsAnn('keep me');
	for (const content of ['', '   \n ', 'x'.repeat(4001), 42, null, undefined]) {
		const res = await edit(ann.token, msg._id, content);
		assert.equal(res.status, 400, `content ${JSON.stringify(content)}`);
	}
	assert.equal((await edit(ann.token, msg._id, 'x'.repeat(4000))).status, 200); // exactly the limit is fine
});

test('saving the same text again changes nothing: no "edited" label and no event', async () => {
	const msg = await sendAsAnn('same');
	let events = 0;
	const count = () => events++;
	bobSocket.on('messageEdited', count);
	const res = await edit(ann.token, msg._id, ' same ');
	await new Promise((r) => setTimeout(r, 150));
	bobSocket.off('messageEdited', count);
	assert.equal(res.status, 200);
	assert.equal(res.body.message.editedAt, null);
	assert.equal(events, 0);
});

test('a message with only a file has no text to edit', async () => {
	const form = new FormData();
	form.append('chatId', chatId);
	form.append('files', new Blob(['hello'], { type: 'text/plain' }), 'notes.txt');
	const upload = await fetch(`${t.url}/api/messages/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${ann.token}` }, body: form });
	const { message } = await upload.json();
	assert.equal((await edit(ann.token, message._id, 'a caption')).status, 400);
});

test('editing does not disturb ticks: the status stays where it was', async () => {
	const msg = await sendAsAnn('ticks');
	bobSocket.emit('messages_read', { chatId, messageIds: [msg._id] });
	await t.waitFor(annSocket, 'messages_status');
	const res = await edit(ann.token, msg._id, 'ticks!');
	assert.equal(res.body.message.status, 'read');
});
