# Architecture

## The big picture

```
 Browser A ──REST──┐                       ┌── MongoDB (users, chats, messages)
 Browser A ─socket─┤                       │
                   ├── Express + Socket.IO ┤
 Browser B ─socket─┤        (server)       └── /uploads (attachment files on disk)
 Browser B ──REST──┘
```

- **REST** (`/api`) loads things: chat list, a page of messages, find people, upload files, log in.
- **Socket.IO** carries everything live: new messages, ticks, typing, who is online.
- A person has one socket **room**, `user:<id>`. Every open app of that person (phone and laptop) joins it, so an event sent
  to the room reaches all of them. `server/src/socket/realtime.js` is the only place that knows about rooms.
  (One server process only. Scaling out needs the Redis adapter: see assignment D2.)

## Data model

| Model | Fields |
| --- | --- |
| User | name, email, passwordHash, avatarUrl, about, lastSeenAt |
| Chat | participants[2], pairKey (unique "idA:idB", so a pair has one chat), lastActivityAt |
| Message | chat, sender, content (max 4000), attachments[], type (`text`), status (`sent` / `delivered` / `read`), editedAt (null until the sender edits it) |

## Sending a message

```
sender app                              server                                  receiver app
 1. makes id, shows message "sending"
 2. emit newMessage {chatId,message,_id} ─►
                                          checks sender is in the chat
                                          saves Message (same _id), bumps chat.lastActivityAt
                      ◄─ messageSent ─────  to the sender's apps  (→ "sent")
                                          ───────── newMessageReceived ─────────►  shows it
                                                                                  3. emit message_delivered
                      ◄─ messages_status {delivered} ◄──────────────────────────
                                                                                  4. chat on screen → messages_read
                      ◄─ messages_status {read} ◄───────────────────────────────
```

- **Message ids come from the sender's app** (a MongoDB-style hex id). The message has its final id before the server sees it, so
  `messageSent` replaces the optimistic copy and a **retry can never create a duplicate**: the server stores an id once.
- No answer within 10 s → the message becomes `failed` and shows a retry button.
- **Status only moves forward** (`sent < delivered < read`). On the server `advanceStatus` filters on this; on the client `mergeMessages` does.
- If the receiver was offline, their messages become `delivered` when they connect.

## Socket events

Client → server

| Event | Payload | Notes |
| --- | --- | --- |
| `newMessage` | `{ chatId, message, _id }` + ack `{ ok, error? }` | text only; attachments go through REST |
| `message_delivered` | `{ chatId, messageIds }` | |
| `messages_read` | `{ chatId, messageIds }` | |
| `typing` / `stopTyping` | `{ chatId }` | |

Server → client

| Event | Payload | To |
| --- | --- | --- |
| `messageSent` | message DTO | the sender's apps |
| `newMessageReceived` | message DTO | the receiver's apps |
| `messages_status` | `{ chatId, messageIds, status }` | the sender's apps |
| `messageEdited` | message DTO (new `content`, `editedAt`) | both people; the sender's other apps too |
| `typing` / `stopTyping` | `{ chatId, senderId }` | the other person |
| `isOnline` | `{ userId, online }` | people who share a chat with that user |
| `onlineUsers` | `[userId]` | the socket that just connected |

## REST API

| Method and path | Purpose |
| --- | --- |
| `POST /auth/register`, `POST /auth/login`, `GET /auth/me` | accounts |
| `GET /users?search=` | people to chat with |
| `GET /chats` | my chats with `lastMessage` and `unreadCount` |
| `POST /chats {userId}` | open (or create) the chat with someone |
| `GET /chats/:chatId` | one chat |
| `GET /messages/:chatId?limit&before` | a page of messages, oldest first. `before` = id of the oldest you have. Returns `hasMore` |
| `PUT /messages/read/:chatId` | mark everything from the other person as read |
| `PATCH /messages/:messageId {content}` | the sender edits a text message (see below) |
| `POST /messages/attachments` | multipart: `chatId`, `id?`, `content?`, `files[]` |

All routes except register/login need `Authorization: Bearer <token>`. Sockets send the token in `auth.token`.

## Editing a message

`PATCH /messages/:messageId` with `{ content }`, handled by `editMessage` in `messageService.js`.

- Only the **sender** (403 for the other person) and only within **15 minutes** of sending (403 after that). The limit is
  `EDIT_WINDOW_MS` on the server and in `utils/messages.ts` on the client; the server is the one that decides, the client only hides the "Edit" action in time.
- The new text follows the rules of a new message: trimmed, not empty, at most 4000 characters (400 otherwise).
  A message with only a file has no text to edit (400); a photo with a caption can have its caption edited.
- A person who is not in the chat, and an unknown id, both get 404, so message ids can't be probed.
- Saving the same text again changes nothing: no `editedAt`, no event.
- It sets `editedAt` and sends `messageEdited` to both people. It does **not** change `lastActivityAt` (the chat keeps its place in the list) or the ticks.
- Why REST and not a socket event: the sender needs a clear answer ("too old", "empty") and a retry-free error, which an HTTP status gives; the socket is used only to tell the others.

## Client

- `useChatInbox(openChatId)` owns the chat list (React Query cache key `['chats']`) and updates it from socket events, so the list
  and the badges stay right without refetching. It also sends `message_delivered` / `messages_read`.
- `useConversation(chatId)` owns the messages of the open chat: loading, sending, retry, ticks, typing, editing (`editMessage`, and the live `messageEdited`; an edit for a message that is not loaded is ignored).
- The page (`ChatsPage`) shows the list and the open chat side by side on desktop and one at a time on a phone.

## Where to hook in

- New message kinds: `Message.type` enum, `messageDto.js`, `MessageBubble.tsx`.
- Anything that changes a message after sending (edit, delete, react): a new socket event to the other person, plus REST/socket handler that checks the sender and the chat.
- The inbox preview: `listChats` in `chat.controller.js` and `applyMessage` in `useChatInbox.ts`.
