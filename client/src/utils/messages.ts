import type { Message } from '~/types';

const statusRank: Record<string, number> = { failed: 0, sending: 1, sent: 2, delivered: 3, read: 4 };
const rankOf = (status?: string) => statusRank[status || 'sent'] ?? 2;
const timeOf = (m: Message) => new Date(m.createdAt).getTime() || 0;

/**
 * Puts new messages into a list: by id, oldest first. A message that is already there is updated, but its status never
 * goes backwards (a late "sent" must not undo "read").
 */
export const mergeMessages = (current: Message[], incoming: Message[]) => {
	const byId = new Map<string, Message>();
	for (const m of current) byId.set(String(m._id), m);
	for (const m of incoming) {
		if (!m?._id) continue;
		const id = String(m._id);
		const existing = byId.get(id);
		if (!existing) {
			byId.set(id, m);
			continue;
		}
		const status = rankOf(existing.status) > rankOf(m.status) ? existing.status : m.status;
		byId.set(id, { ...existing, ...m, status });
	}
	return [...byId.values()].sort((a, b) => timeOf(a) - timeOf(b));
};

/** The sender may edit for this long after sending. The server enforces it; this number only hides the "Edit" action in time. */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;

/** Can I still edit this message? Only my own, saved (not "sending" / "failed"), with text, inside the window. */
export const canEditMessage = (m: Message, myId: string | undefined, now: number) =>
	m.sender === myId && !!m.content && m.status !== 'sending' && m.status !== 'failed' && now - timeOf(m) <= EDIT_WINDOW_MS;

/**
 * Applies an edit to a message that is already in the list. A message that is not loaded is left alone: adding it here
 * would put an old message at the end of the loaded page.
 */
export const applyEdit = (list: Message[], edited: Pick<Message, '_id' | 'content' | 'editedAt'>) =>
	list.map((m) => (m._id === edited._id ? { ...m, content: edited.content, editedAt: edited.editedAt } : m));

/** A MongoDB-style id made in the browser, so a message has its final id before the server has seen it (see README: "message ids") */
export const makeMessageId = () => {
	const timestamp = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
	const random = Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
	return timestamp + random;
};

export const previewOf = (content?: string, hasAttachments?: boolean) => content || (hasAttachments ? '📎 Attachment' : '');
