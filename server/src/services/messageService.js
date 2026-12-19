const mongoose = require('mongoose');
const Chat = require('../models/chat.model');
const Message = require('../models/message.model');
const { toMessageDto } = require('../utils/messageDto');
const { emitToUser, isOnline } = require('../socket/realtime');
const { otherParticipant, findChatFor } = require('../utils/chatAccess');
const HttpError = require('../utils/httpError');

const STATUS_RANK = { sent: 0, delivered: 1, read: 2 };

// How long after sending the sender may still change the text. The client has the same number to hide the "Edit" action.
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_LENGTH = 4000;

/**
 * Saves a message and delivers it live.
 *  - `id`: the id the sender's app made up, so the sender, the database and the receiver all use the same one (and a retry
 *    of the same message can't be saved twice)
 *  - the sender's other open apps get `messageSent` (the sending app uses it to show the first tick),
 *    the receiver's apps get `newMessageReceived`
 */
const createMessage = async ({ chat, senderId, id, content = '', attachments = [] }) => {
	const _id = id && mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : new mongoose.Types.ObjectId();

	let message = await Message.findById(_id);
	if (message) {
		// A retry of a message that was already saved: nothing new to store, tell the sender again
		if (String(message.sender) !== String(senderId)) throw new Error('Message id already used');
	} else {
		message = await Message.create({ _id, chat: chat._id, sender: senderId, content, attachments });
		await Chat.updateOne({ _id: chat._id }, { $set: { lastActivityAt: message.createdAt } });
	}

	const dto = toMessageDto(message);
	const receiverId = otherParticipant(chat, senderId);
	emitToUser(senderId, 'messageSent', dto);
	emitToUser(receiverId, 'newMessageReceived', dto);
	return { message, dto };
};

/**
 * Changes the text of a message and tells both people live (`messageEdited`).
 * Only the sender may do it, only within EDIT_WINDOW_MS of sending, and the new text follows the same rules as a new message.
 * A person who is not in the chat gets "not found", the same answer as for a message that does not exist, so ids can't be probed.
 * Editing does not touch `lastActivityAt`: the chat keeps its place in the list.
 */
const editMessage = async ({ userId, messageId, content }) => {
	const message = mongoose.isValidObjectId(messageId) ? await Message.findById(messageId) : null;
	const chat = message && (await findChatFor(message.chat, userId));
	if (!message || !chat) throw new HttpError(404, 'Message not found');
	if (String(message.sender) !== String(userId)) throw new HttpError(403, 'You can only edit your own messages');
	if (Date.now() - message.createdAt.getTime() > EDIT_WINDOW_MS) throw new HttpError(403, 'You can only edit a message within 15 minutes of sending it');

	// A photo or voice note without a caption has no text to change
	if (!message.content) throw new HttpError(400, 'This message has no text to edit');

	if (typeof content !== 'string') throw new HttpError(400, 'Message text is required');
	const text = content.trim();
	if (!text) throw new HttpError(400, 'Message is empty');
	if (text.length > MAX_LENGTH) throw new HttpError(400, `Message is too long (max ${MAX_LENGTH} characters)`);

	// Same text as before: nothing changed, so no "edited" label and nothing to tell the other person
	if (text === message.content) return toMessageDto(message);

	message.content = text;
	message.editedAt = new Date();
	await message.save();

	const dto = toMessageDto(message);
	// Both people: the sender's other open apps need the change too, and the sender's own app uses it to confirm
	emitToUser(userId, 'messageEdited', dto);
	emitToUser(otherParticipant(chat, userId), 'messageEdited', dto);
	return dto;
};

/** Moves messages forward to `status` (never backwards) and tells their senders. Returns the ids that changed. */
const advanceStatus = async ({ chatId, receiverId, messageIds, status }) => {
	const filter = {
		chat: chatId,
		sender: { $ne: receiverId },
		status: { $in: Object.keys(STATUS_RANK).filter((s) => STATUS_RANK[s] < STATUS_RANK[status]) },
	};
	if (messageIds) filter._id = { $in: messageIds.filter((id) => mongoose.isValidObjectId(id)) };

	const rows = await Message.find(filter, { _id: 1, sender: 1 }).lean();
	if (!rows.length) return [];
	await Message.updateMany({ _id: { $in: rows.map((r) => r._id) } }, { $set: { status } });

	const bySender = new Map();
	for (const row of rows) {
		const key = String(row.sender);
		bySender.set(key, [...(bySender.get(key) || []), String(row._id)]);
	}
	for (const [senderId, ids] of bySender) {
		emitToUser(senderId, 'messages_status', { chatId: String(chatId), messageIds: ids, status });
	}
	return rows.map((r) => String(r._id));
};

module.exports = { createMessage, editMessage, advanceStatus, isOnline, EDIT_WINDOW_MS };
