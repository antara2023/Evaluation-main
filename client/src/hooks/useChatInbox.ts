import { useCallback, useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '~/lib/api';
import { useAuth } from '~/context/AuthContext';
import { useSocket, useSocketEvent } from '~/context/SocketContext';
import type { ChatSummary, Message, MessageStatus } from '~/types';

export const INBOX_KEY = ['chats'];

const byLatest = (a: ChatSummary, b: ChatSummary) => new Date(b.lastActivityAt).getTime() - new Date(a.lastActivityAt).getTime();
const isVisible = () => document.visibilityState === 'visible';

/**
 * The chat list: every chat with its last message and unread count, kept up to date by the live socket events.
 * It also answers the other side: a message that arrives is reported "delivered" (my app has it), or "read" when
 * its chat is open on screen right now.
 */
export const useChatInbox = (openChatId?: string) => {
	const { user } = useAuth();
	const { socket } = useSocket();
	const queryClient = useQueryClient();
	const openRef = useRef(openChatId);
	openRef.current = openChatId;

	const query = useQuery({
		queryKey: INBOX_KEY,
		queryFn: async () => (await api.get('/chats')).data.chats as ChatSummary[],
		enabled: !!user,
		refetchOnWindowFocus: false,
	});

	const update = useCallback(
		(fn: (chats: ChatSummary[]) => ChatSummary[]) => queryClient.setQueryData<ChatSummary[]>(INBOX_KEY, (prev) => fn(prev ?? [])),
		[queryClient]
	);

	/** A chat's unread badge goes away (the chat was opened) */
	const clearUnread = useCallback((chatId: string) => update((chats) => chats.map((c) => (c._id === chatId && c.unreadCount ? { ...c, unreadCount: 0 } : c))), [update]);

	const applyMessage = useCallback(
		(msg: Message, mine: boolean) => {
			const known = (queryClient.getQueryData<ChatSummary[]>(INBOX_KEY) ?? []).some((c) => c._id === msg.chat);
			if (!known) {
				// someone started a new chat with me
				queryClient.invalidateQueries({ queryKey: INBOX_KEY });
				return;
			}
			const looking = openRef.current === msg.chat && isVisible();
			update((chats) =>
				chats
					.map((c) =>
						c._id !== msg.chat
							? c
							: {
									...c,
									lastActivityAt: msg.createdAt,
									lastMessage: { _id: msg._id, content: msg.content, hasAttachments: !!msg.attachments?.length, senderId: msg.sender, status: msg.status, createdAt: msg.createdAt },
									unreadCount: mine || looking ? c.unreadCount : (c.unreadCount || 0) + 1,
								}
					)
					.sort(byLatest)
			);
		},
		[queryClient, update]
	);

	useSocketEvent<Message>('messageSent', (msg) => applyMessage(msg, true));

	useSocketEvent<Message>('newMessageReceived', (msg) => {
		applyMessage(msg, false);
		const looking = openRef.current === msg.chat && isVisible();
		socket?.emit(looking ? 'messages_read' : 'message_delivered', { chatId: msg.chat, messageIds: [msg._id] });
	});

	// the text of a message was edited: the preview changes if it is the one shown, and the chat keeps its place in the list
	useSocketEvent<Message>('messageEdited', (msg) =>
		update((chats) => chats.map((c) => (c._id === msg.chat && c.lastMessage?._id === msg._id ? { ...c, lastMessage: { ...c.lastMessage, content: msg.content } } : c)))
	);

	// ticks of my last message in a chat changed
	useSocketEvent<{ chatId: string; messageIds: string[]; status: MessageStatus }>('messages_status', ({ chatId, messageIds, status }) =>
		update((chats) =>
			chats.map((c) => (c._id === chatId && c.lastMessage?._id && messageIds.includes(c.lastMessage._id) ? { ...c, lastMessage: { ...c.lastMessage, status } } : c))
		)
	);

	// the chat on screen has no unread messages
	useEffect(() => {
		if (openChatId) clearUnread(openChatId);
	}, [openChatId, query.data, clearUnread]);

	return { chats: query.data ?? [], loading: query.isLoading, error: query.error, clearUnread };
};
