# KAVARE

An English-language Discord-style community app using the KAVARE visual language: a near-black canvas, teal actions, compact desktop navigation, and a focused mobile layout. Usernames, server names, channel names, and messages support Unicode, including Persian.

## Run locally

```bash
npm install
npm start
```

The server reads `DATABASE_URL` from `.env.local` (or the process environment). Copy `.env.example` to `.env.local` and set the connection string before starting. The startup process applies pending additive SQL migrations and imports the existing `data/platform.json` and `data/messages.json` once when the corresponding PostgreSQL records do not already exist. The original JSON files are kept in place. To apply/check migrations separately, run `npm run db:migrate`.

The browser UI is built with React and Vite. `npm start` builds the client, then starts the Express and Socket.IO server. For frontend work, run `npm start` in one terminal and `npm run dev` in another; Vite serves the React client on port 5173 and proxies API and Socket.IO traffic to port 3002.

For production voice/video calls, set `RTC_TURN_URLS`, `RTC_TURN_USERNAME`, and `RTC_TURN_CREDENTIAL` in the server environment to the TURN service values. `RTC_TURN_URLS` accepts comma-separated TURN/TURNS URLs. Keep the username and credential out of tracked files. If these values are absent, KAVARE uses STUN only, which cannot connect every pair of networks. After changing them, restart the application process.

Open `http://localhost:3002`. Accounts can be registered from the welcome screen. For multiple-user flows, open the app in another browser profile and register another account.

## Included in this build

- Account registration, login, logout, profile, and presence preference.
- Uploadable 2 MB profile avatars served through an authenticated endpoint and refreshed across connected clients.
- Saved mention and incoming-call toast preferences, plus optional browser desktop notifications.
- Member profile cards from message authors and server members, with friend, DM, block, role, kick, and ban actions where available.
- Persistent servers, categorized text and voice channels, role-based channel visibility, message, and voice access controls.
- Custom server icons with authenticated delivery and live updates for server members.
- Persistent channel and category ordering, including moving channels between compatible categories.
- Configurable text-channel slow mode with server-enforced cooldowns for messages, thread replies, and file uploads.
- Role creation, editing, deletion, member role assignment, kick/ban controls with role ordering, and an unban list.
- Server audit history for channel, category, role, and member moderation changes, restricted to server managers.
- Owner-only server ownership transfer to an existing member, with realtime owner state and audit history.
- User blocking with friend/request cleanup and direct-message access enforcement.
- Persistent channel threads with replies, attachments, reactions, real-time updates, and manager archiving.
- Per-user channel and DM read cursors, unread counts, and live unread badges.
- Per-channel notification mute controls with timed or indefinite duration, muted unread counts, and suppressed mention alerts.
- Complete recent pinned-message lists per text channel, with direct navigation to each pinned message.
- Paginated message history in channels and DMs, including context navigation from search and scroll-position preservation.
- Direct and group DM read receipts, with saved cursors and live updates for sent messages.
- User mentions in visible channels, threads, and DMs with live mention alerts.
- Voice and video calls inside direct and group DMs, with explicit call acceptance and screen sharing.
- Seven-day invite links with permission enforcement, active-link management, copy, and revocation.
- Scheduled server events with descriptions, start/end times, member RSVPs, and live updates.
- Realtime text channels, channel settings, replies, edit/delete, reactions, pinned messages, typing indicator, and message search across accessible channels and DMs with direct navigation to the matching message.
- Safe chat formatting for bold, italic, underline, strikethrough, inline/code blocks, spoiler reveal, and HTTPS links.
- Friends, persisted one-to-one direct messages, and group DMs with membership and naming controls.
- Categorized emoji input, emoji reactions in channels, DMs and threads, and private attachments (images, PDF, text, MP3/OGG, and MP4) up to 8 MB. Images, audio, and video preview inline, with membership checks on file reads.
- WebRTC voice, camera, and screen-sharing controls for connected members.
- Responsive desktop/mobile layout following the supplied KAVARE palette.
- Installable progressive web app shell for supported desktop and mobile browsers, with static asset caching and a branded offline screen.

Application state and legacy room messages are stored in PostgreSQL. Uploaded attachment files remain under `data/uploads/`, with their metadata stored in PostgreSQL. The project is a functional early clone foundation; production scale needs TURN infrastructure, stronger moderation and abuse controls, notifications, and more complete Discord feature parity.
