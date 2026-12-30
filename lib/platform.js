const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const store = require('./platform-store');
const authService = require('./services/auth-service');
const userRepository = require('./repositories/user-repository');
const attachmentRepository = require('./repositories/attachment-repository');
const serverEventRepository = require('./repositories/server-event-repository');
const notificationSettingsRepository = require('./repositories/notification-settings-repository');
const socialRepository = require('./repositories/social-repository');
const directMessageRepository = require('./repositories/direct-message-repository');
const directMessageMessageRepository = require('./repositories/direct-message-message-repository');
const { withTransaction } = require('./db');
const { createSocketAuthMiddleware } = require('./realtime/socket-auth');
const { getIceServers } = require('./realtime/ice-config');
const { createSessionMiddleware } = require('./http/session-middleware');

const SESSION_COOKIE = 'kavare_sid';
const ATTACHMENT_DIR = path.join(__dirname, '..', 'data', 'uploads');
const ATTACHMENT_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain', 'audio/mpeg', 'audio/ogg', 'video/mp4']);
const CHANNEL_PERMISSIONS = new Set(['viewChannel', 'sendMessages', 'connect']);
const onlinePresence = new Map();

function makeId(prefix) {
    return `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;
}

function appendAudit(state, serverId, actor, action, targetId, targetName, reason = '') {
    state.auditLogs[serverId] ||= [];
    state.auditLogs[serverId].push({ id: makeId('audit'), actorId: actor.id, actorName: actor.displayName || actor.username, action, targetId, targetName: clean(targetName, 100), reason: clean(reason, 240), createdAt: new Date().toISOString() });
    if (state.auditLogs[serverId].length > 500) state.auditLogs[serverId] = state.auditLogs[serverId].slice(-500);
}

function slowModeWaitMs(state, channel, userId) {
    const seconds = Number(channel?.slowModeSeconds) || 0;
    const lastPostAt = Number(state.channelActivity?.[channel?.id]?.[userId]) || 0;
    return Math.max(0, seconds * 1000 - (Date.now() - lastPostAt));
}

function recordChannelPost(state, channel, userId) {
    state.channelActivity[channel.id] ||= {};
    state.channelActivity[channel.id][userId] = Date.now();
}

function clean(value, max = 120) {
    return String(value ?? '').trim().slice(0, max);
}

function parseCookies(header = '') {
    return Object.fromEntries(header.split(';').map(part => {
        const index = part.indexOf('=');
        if (index < 0) return ['', ''];
        const key = part.slice(0, index).trim();
        try { return [key, decodeURIComponent(part.slice(index + 1).trim())]; }
        catch { return [key, '']; }
    }).filter(([key]) => key));
}

function safeUser(user) {
    if (!user) return null;
    const { passwordHash, passwordSalt, avatarAttachmentId, ...publicUser } = user;
    const connected = (onlinePresence.get(user.id) || 0) > 0;
    return { ...publicUser, avatarUrl: avatarAttachmentId ? `/api/avatars/${encodeURIComponent(user.id)}?v=${encodeURIComponent(avatarAttachmentId)}` : '', status: connected ? (user.status === 'invisible' ? 'offline' : user.status || 'online') : 'offline' };
}

function publicEvent(state, event, userId) {
    const attendees = (event.attendeeIds || []).map(id => safeUser(state.users[id])).filter(Boolean);
    return { ...event, attendees, attendeeCount: attendees.length, attending: (event.attendeeIds || []).includes(userId) };
}

function requireUser(req, res, next) {
    const user = req.currentUser;
    if (!user) return res.status(401).json({ error: 'Sign in to continue.' });
    req.user = user;
    next();
}

function isMember(state, serverId, userId) {
    return Boolean(state.memberships[serverId]?.[userId]);
}

function isBlocked(state, userId, otherId) {
    return (state.blocks?.[userId] || []).includes(otherId) || (state.blocks?.[otherId] || []).includes(userId);
}

function canAccessDm(state, dm, userId) {
    if (!dm || !dm.memberIds.includes(userId)) return false;
    return dm.type !== 'direct' && dm.memberIds.length > 2 || !dm.memberIds.some(id => id !== userId && isBlocked(state, userId, id));
}

function channelMute(state, userId, channelId) {
    const mute = state.userSettings[userId]?.channelMutes?.[channelId];
    if (!mute) return null;
    if (mute.mutedUntil === null || Number(mute.mutedUntil) > Date.now()) return mute;
    return null;
}

function serverMute(state, userId, serverId) {
    const mute = state.userSettings[userId]?.serverMutes?.[serverId];
    if (!mute) return null;
    if (mute.mutedUntil === null || Number(mute.mutedUntil) > Date.now()) return mute;
    return null;
}

function unreadCount(state, kind, targetId, userId) {
    if (kind === 'channel') {
        const channel = state.channels[targetId];
        if (channelMute(state, userId, targetId) || (channel && serverMute(state, userId, channel.serverId))) return 0;
    }
    const cursor = state.readStates[userId]?.channels?.[targetId];
    const readAt = cursor?.at || '';
    const messages = Object.values(state.messages).filter(message => message.channelId === targetId);
    return messages.filter(message => message.authorId !== userId && message.createdAt > readAt).length;
}

function resolveMentions(state, text, allowedUserIds) {
    const allowed = new Set(allowedUserIds);
    const usersByName = new Map(Object.values(state.users).filter(user => allowed.has(user.id)).map(user => [user.username.toLowerCase(), user]));
    const seen = new Set(); const mentions = [];
    for (const match of String(text || '').matchAll(/(^|[^\p{L}\p{N}_.-])@([\p{L}\p{N}_.-]{2,32})/gu)) {
        let candidate = match[2]; let user = usersByName.get(candidate.toLowerCase());
        while (!user && candidate.length > 2 && /[._-]$/.test(candidate)) { candidate = candidate.slice(0, -1); user = usersByName.get(candidate.toLowerCase()); }
        if (user && !seen.has(user.id)) { seen.add(user.id); mentions.push({ userId: user.id, username: user.username }); }
    }
    return mentions;
}

function notifyMentions(io, state, mentions, payload) {
    const channelId = payload.kind === 'thread' ? state.threads[payload.targetId]?.channelId : payload.kind === 'channel' ? payload.targetId : null;
    const serverId = channelId ? state.channels[channelId]?.serverId : null;
    for (const mention of mentions || []) {
        if (mention.userId === payload.authorId || (channelId && channelMute(state, mention.userId, channelId)) || (serverId && serverMute(state, mention.userId, serverId))) continue;
        io.to(`user:${mention.userId}`).emit('userMentioned', { ...payload, channelId, mentionedUsername: mention.username });
    }
}

function canAccessChannel(state, channel, userId, permission = 'viewChannel') {
    if (!channel || !isMember(state, channel.serverId, userId)) return false;
    if (canManage(state, channel.serverId, userId, 'manageChannels')) return true;
    const membership = state.memberships[channel.serverId]?.[userId];
    const category = channel.categoryId ? state.channels[channel.categoryId] : null;
    let allowed = false; let denied = false;
    for (const roleId of membership?.roleIds || []) {
        const inherited = category?.permissionOverrides?.[roleId]; const direct = channel.permissionOverrides?.[roleId];
        const override = direct && ((direct.allow || []).includes(permission) || (direct.deny || []).includes(permission)) ? direct : inherited;
        if (override?.deny?.includes(permission)) denied = true;
        if (override?.allow?.includes(permission)) allowed = true;
    }
    return allowed || !denied;
}

function sanitizePermissionOverrides(state, serverId, incoming) {
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw Object.assign(new Error('Invalid channel permissions.'), { status: 400 });
    const result = {};
    for (const [roleId, override] of Object.entries(incoming)) {
        if (!state.roles[serverId]?.[roleId] || !override || typeof override !== 'object') continue;
        const allow = Array.isArray(override.allow) ? [...new Set(override.allow.filter(permission => CHANNEL_PERMISSIONS.has(permission)))] : [];
        const deny = Array.isArray(override.deny) ? [...new Set(override.deny.filter(permission => CHANNEL_PERMISSIONS.has(permission)))] : [];
        if (allow.length || deny.length) result[roleId] = { allow, deny };
    }
    return result;
}

function canManage(state, serverId, userId, permission) {
    const server = state.servers[serverId];
    if (!server) return false;
    if (server.ownerId === userId) return true;
    const membership = state.memberships[serverId]?.[userId];
    if (!membership) return false;
    return (membership.roleIds || []).some(roleId => state.roles[serverId]?.[roleId]?.permissions?.includes(permission));
}

function memberPermissions(state, serverId, userId) {
    const server = state.servers[serverId];
    if (server?.ownerId === userId) return ['manageChannels', 'manageRoles', 'manageMessages', 'manageMembers', 'invite'];
    const membership = state.memberships[serverId]?.[userId];
    return [...new Set((membership?.roleIds || []).flatMap(roleId => state.roles[serverId]?.[roleId]?.permissions || []))];
}

function memberRolePosition(state, serverId, userId) {
    if (state.servers[serverId]?.ownerId === userId) return Number.POSITIVE_INFINITY;
    const membership = state.memberships[serverId]?.[userId];
    return Math.max(0, ...(membership?.roleIds || []).map(roleId => state.roles[serverId]?.[roleId]?.position || 0));
}

function disconnectServerMember(io, state, serverId, userId) {
    const channelIds = Object.values(state.channels).filter(channel => channel.serverId === serverId).map(channel => channel.id);
    for (const socket of io.sockets.sockets.values()) {
        if (socket.data.user?.id !== userId) continue;
        if (socket.data.voiceChannel && channelIds.includes(socket.data.voiceChannel)) {
            socket.to(`voice:${socket.data.voiceChannel}`).emit('voicePeerLeft', { socketId: socket.id });
            delete socket.data.voiceChannel;
        }
        channelIds.forEach(channelId => { socket.leave(`channel:${channelId}`); socket.leave(`voice:${channelId}`); socket.data.joinedChannels?.delete(channelId); });
        for (const [threadId, channelId] of socket.data.joinedThreads || []) if (channelIds.includes(channelId)) { socket.leave(`thread:${threadId}`); socket.data.joinedThreads.delete(threadId); }
        socket.leave(`server:${serverId}`);
    }
}

function disconnectDmCallMember(io, dmId, userId) {
    for (const socket of io.sockets.sockets.values()) {
        if (socket.data.user?.id !== userId || socket.data.dmCallId !== dmId) continue;
        socket.to(`dmcall:${dmId}`).emit('voicePeerLeft', { socketId: socket.id });
        socket.emit('dmCallEnded', { dmId, reason: 'membership' });
        socket.leave(`dmcall:${dmId}`); delete socket.data.dmCallId;
    }
}

function channelMembers(state, channel) {
    return Object.keys(state.memberships[channel.serverId] || {})
        .map(userId => ({ ...safeUser(state.users[userId]), roleIds: state.memberships[channel.serverId][userId]?.roleIds || [] }))
        .filter(user => user.id);
}

function compareMessages(a, b) {
    return String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id));
}

function listMessages(state, key, before, limit = 50, after = '', beforeId = '', afterId = '') {
    const source = Object.values(state.messages).filter(message => message.channelId === key);
    const sorted = source.filter(message => {
        if (!before) return true;
        return beforeId ? compareMessages(message, { createdAt: before, id: beforeId }) < 0 : message.createdAt < before;
    }).filter(message => {
        if (!after) return true;
        return afterId ? compareMessages(message, { createdAt: after, id: afterId }) > 0 : message.createdAt > after;
    }).sort(compareMessages);
    const count = Math.max(1, Math.min(Number(limit) || 50, 100));
    return after && !before ? sorted.slice(0, count) : sorted.slice(-count);
}

function decorateDmMessages(state, messages) {
    return messages.map(message => ({
        ...message,
        readBy: (message.readBy || []).map(userId => safeUser(state.users[userId])).filter(Boolean)
    }));
}

async function saveAttachment(state, user, scope, targetId, body) {
    const type = clean(body.contentType, 100).toLowerCase();
    const name = path.basename(clean(body.name, 180)).replace(/[\r\n\0]/g, '') || 'attachment';
    const encoded = String(body.data || '');
    if (!ATTACHMENT_TYPES.has(type)) throw Object.assign(new Error('This file type is not supported.'), { status: 415 });
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length > 11_200_000) throw Object.assign(new Error('The file is invalid or too large.'), { status: 413 });
    const data = Buffer.from(encoded, 'base64');
    if (!data.length || data.length > 8 * 1024 * 1024) throw Object.assign(new Error('Maximum file size is 8 MB.'), { status: 413 });
    const id = makeId('file');
    await fs.mkdir(ATTACHMENT_DIR, { recursive: true });
    await fs.writeFile(path.join(ATTACHMENT_DIR, id), data, { flag: 'wx' });
    const attachment = { id, ownerId: user.id, scope, targetId, name, contentType: type, size: data.length, createdAt: new Date().toISOString() };
    state.attachments[id] = attachment;
    await store.save();
    return attachment;
}

function publicAttachment(attachment) {
    return { id: attachment.id, name: attachment.name, contentType: attachment.contentType, size: attachment.size };
}

async function seedDefaultServer() {
    const state = store.getState();
    let changed = false;
    if (!Object.keys(state.servers).length) {
        const serverId = 'server_kavare'; const roleId = 'role_everyone';
        state.servers[serverId] = { id: serverId, name: 'KAVARE Lounge', ownerId: null, createdAt: new Date().toISOString(), icon: 'K', description: 'A place for good conversations' };
        state.roles[serverId] = { [roleId]: { id: roleId, name: 'Everyone', color: '#89949D', permissions: [], position: 0 } };
        state.bans[serverId] = {}; state.memberships[serverId] = {};
        const textCategoryId = makeId('category'); const voiceCategoryId = makeId('category');
        state.channels[textCategoryId] = { id: textCategoryId, serverId, name: 'Text', type: 'category', channelType: 'text', position: 0, createdAt: new Date().toISOString() };
        state.channels[voiceCategoryId] = { id: voiceCategoryId, serverId, name: 'Voice', type: 'category', channelType: 'voice', position: 1, createdAt: new Date().toISOString() };
        state.channels.channel_general = { id: 'channel_general', serverId, categoryId: textCategoryId, name: 'general', type: 'text', topic: 'A space for conversation', position: 0, createdAt: new Date().toISOString() };
        state.channels.channel_lounge = { id: 'channel_lounge', serverId, categoryId: voiceCategoryId, name: 'Lounge', type: 'voice', topic: '', position: 0, createdAt: new Date().toISOString() };
        changed = true;
    }
    for (const serverId of Object.keys(state.servers)) {
        state.bans[serverId] ||= {};
        for (const type of ['text', 'voice']) {
            let category = Object.values(state.channels).find(channel => channel.serverId === serverId && channel.type === 'category' && channel.channelType === type);
            if (!category) {
                const id = makeId('category');
                category = { id, serverId, name: type === 'text' ? 'Text' : 'Voice', type: 'category', channelType: type, position: Object.values(state.channels).filter(channel => channel.serverId === serverId && channel.type === 'category').length, createdAt: new Date().toISOString() };
                state.channels[id] = category; changed = true;
            }
            for (const channel of Object.values(state.channels).filter(item => item.serverId === serverId && item.type === type && !item.categoryId)) { channel.categoryId = category.id; changed = true; }
        }
    }
    if (changed) await store.save();
}

function installPlatform(app, io) {
    const refreshSocialProjection = async () => store.replaceSocialProjection(await socialRepository.loadProjection());
    const refreshDirectMessagesProjection = async () => store.replaceDirectMessagesProjection(await directMessageRepository.listAll());

    app.use(createSessionMiddleware(authService, parseCookies, SESSION_COOKIE));

    app.get('/app', (req, res) => {
        if (!req.currentUser) return res.redirect('/');
        res.sendFile(path.join(__dirname, '..', 'public', 'dist', 'index.html'));
    });

    app.get('/api/me', (req, res) => res.json({ user: req.currentUser ? { ...safeUser(req.currentUser), availability: req.currentUser.status } : null }));

    app.get('/api/rtc-config', requireUser, (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ iceServers: getIceServers() });
    });

    app.post('/api/auth/register', async (req, res) => {
        try {
            const { user, sessionId } = await authService.register(req.body || {});
            store.recordRegisteredUser(user);
            await store.save();
            res.cookie(SESSION_COOKIE, sessionId, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: authService.SESSION_AGE, path: '/' });
            res.status(201).json({ user: safeUser(user) });
        } catch (error) {
            if (error.status) return res.status(error.status).json({ error: error.message });
            throw error;
        }
    });

    app.post('/api/auth/login', async (req, res) => {
        try {
            const { user, sessionId } = await authService.login(req.body || {});
            res.cookie(SESSION_COOKIE, sessionId, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: authService.SESSION_AGE, path: '/' });
            res.json({ user: safeUser(user) });
        } catch (error) {
            if (error.status) return res.status(error.status).json({ error: error.message });
            throw error;
        }
    });

    app.post('/api/auth/logout', requireUser, async (req, res) => {
        const sid = parseCookies(req.headers.cookie)[SESSION_COOKIE];
        await authService.logout(sid);
        res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'lax', path: '/' });
        res.json({ ok: true });
    });

    app.get('/api/bootstrap', requireUser, async (req, res) => {
        const state = store.getState();
        const userId = req.user.id;
        const notificationSettings = await notificationSettingsRepository.findNotifications(userId);
        const servers = Object.values(state.servers).filter(server => isMember(state, server.id, userId)).map(server => {
            const serverNotificationMute = serverMute(state, userId, server.id);
            const allChannels = Object.values(state.channels).filter(channel => channel.serverId === server.id);
            const visibleChannels = allChannels.filter(channel => channel.type !== 'category' && canAccessChannel(state, channel, userId)).map(channel => {
                const mute = channel.type === 'text' ? channelMute(state, userId, channel.id) : null;
                return { ...channel, slowModeSeconds: Number(channel.slowModeSeconds) || 0, muted: Boolean(mute), mutedUntil: mute?.mutedUntil ?? 0, unreadCount: channel.type === 'text' ? unreadCount(state, 'channel', channel.id, userId) : 0 };
            });
            const visibleCategoryIds = new Set(visibleChannels.map(channel => channel.categoryId).filter(Boolean));
            const categories = allChannels.filter(channel => channel.type === 'category' && (visibleCategoryIds.has(channel.id) || canManage(state, server.id, userId, 'manageChannels')));
            const { iconAttachmentId, ...publicServer } = server;
            return {
                ...publicServer,
                iconUrl: iconAttachmentId ? `/api/server-icons/${encodeURIComponent(server.id)}?v=${encodeURIComponent(iconAttachmentId)}` : '',
                muted: Boolean(serverNotificationMute), mutedUntil: serverNotificationMute?.mutedUntil ?? 0,
                channels: [...visibleChannels, ...categories].sort((a, b) => a.position - b.position),
                members: channelMembers(state, { serverId: server.id }),
                memberRoleIds: state.memberships[server.id]?.[userId]?.roleIds || [],
                roles: Object.values(state.roles[server.id] || {}),
                bans: Object.values(state.bans[server.id] || {}).map(ban => ({ ...ban, user: safeUser(state.users[ban.userId]) })).filter(ban => ban.user)
            };
        });
        const friendIds = state.friends[userId] || [];
        const friends = friendIds.map(id => safeUser(state.users[id])).filter(Boolean);
        const accessibleDms = Object.values(state.dms).filter(dm => canAccessDm(state, dm, userId));
        const dmUnreadCounts = await directMessageMessageRepository.unreadCounts(userId, accessibleDms.map(dm => dm.id));
        const dms = accessibleDms.map(dm => {
            const users = dm.memberIds.filter(id => id !== userId).map(id => safeUser(state.users[id])).filter(Boolean);
            return { ...dm, isGroup: dm.type === 'group' || dm.memberIds.length > 2, users, user: users[0] || null, unreadCount: dmUnreadCounts.get(dm.id) || 0 };
        });
        const requests = (state.friendRequests[userId] || []).filter(request => !isBlocked(state, userId, request.fromId)).map(request => ({ ...request, user: safeUser(state.users[request.fromId]) })).filter(request => request.user);
        const blockedUsers = (state.blocks[userId] || []).map(id => safeUser(state.users[id])).filter(Boolean);
        res.json({ user: { ...safeUser(req.user), availability: req.user.status }, settings: { ...(state.userSettings[userId] || {}), notifications: notificationSettings }, servers, friends: friends.filter(friend => !isBlocked(state, userId, friend.id)), dms, requests, blockedUsers });
    });

    app.patch('/api/me', requireUser, async (req, res) => {
        const state = store.getState();
        const updates = {};
        if (req.body.displayName !== undefined) updates.displayName = clean(req.body.displayName, 40) || req.user.username;
        if (req.body.about !== undefined) updates.about = clean(req.body.about, 190);
        if (req.body.status !== undefined && ['online', 'idle', 'dnd', 'invisible'].includes(req.body.status)) updates.status = req.body.status;
        if (req.body.avatarColor !== undefined && /^#[\da-fA-F]{6}$/.test(req.body.avatarColor)) updates.avatarColor = req.body.avatarColor;
        const updatedRecord = await userRepository.updateProfile(req.user.id, updates);
        if (!updatedRecord) return res.status(404).json({ error: 'User not found.' });
        state.users[req.user.id] = updatedRecord;
        const nextNotifications = req.body.settings?.notifications;
        let notificationSettings = await notificationSettingsRepository.findNotifications(req.user.id);
        if (nextNotifications && typeof nextNotifications === 'object') {
            notificationSettings = await notificationSettingsRepository.updateNotifications(req.user.id, {
                mentionToasts: typeof nextNotifications.mentionToasts === 'boolean' ? nextNotifications.mentionToasts : notificationSettings.mentionToasts,
                callToasts: typeof nextNotifications.callToasts === 'boolean' ? nextNotifications.callToasts : notificationSettings.callToasts,
                desktopNotifications: typeof nextNotifications.desktopNotifications === 'boolean' ? nextNotifications.desktopNotifications : notificationSettings.desktopNotifications
            });
        }
        const updatedUser = safeUser(updatedRecord);
        if (onlinePresence.has(req.user.id)) io.emit('presenceUpdate', { userId: req.user.id, status: updatedUser.status });
        res.json({ user: { ...updatedUser, availability: updatedRecord.status }, settings: { ...(state.userSettings[req.user.id] || {}), notifications: notificationSettings } });
    });

    app.post('/api/me/avatar', requireUser, async (req, res) => {
        const state = store.getState(); const type = clean(req.body.contentType, 100).toLowerCase();
        if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(type)) return res.status(415).json({ error: 'Avatar must be a PNG, JPEG, GIF, or WebP image.' });
        const encoded = String(req.body.data || '');
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length > 2_800_000 || Buffer.from(encoded, 'base64').length > 2 * 1024 * 1024) return res.status(413).json({ error: 'Avatar image must be 2 MB or smaller.' });
        const data = Buffer.from(encoded, 'base64');
        if (!data.length) return res.status(413).json({ error: 'Avatar image must be 2 MB or smaller.' });
        const id = makeId('file');
        const attachment = {
            id, ownerId: req.user.id, scope: 'avatar', targetId: req.user.id,
            name: path.basename(clean(req.body.name, 180)).replace(/[\r\n\0]/g, '') || 'attachment',
            contentType: type, size: data.length, storageKey: id, createdAt: new Date().toISOString()
        };
        const filePath = path.join(ATTACHMENT_DIR, id);
        try {
            await fs.mkdir(ATTACHMENT_DIR, { recursive: true });
            await fs.writeFile(filePath, data, { flag: 'wx' });
        } catch (error) {
            return res.status(500).json({ error: 'Could not save avatar.' });
        }
        const previousId = req.user.avatarAttachmentId;
        let user; let previousStorageKey = null;
        try {
            const result = await withTransaction(async client => {
                await attachmentRepository.create(attachment, client);
                const updated = await userRepository.updateProfile(req.user.id, { avatarAttachmentId: id }, client);
                if (!updated) throw Object.assign(new Error('User not found.'), { status: 404 });
                if (previousId) {
                    const previous = await attachmentRepository.findById(previousId, client);
                    if (previous?.scope === 'avatar' && previous.ownerId === req.user.id) {
                        await attachmentRepository.deleteById(previousId, client);
                        return { user: updated, previousStorageKey: previous.storageKey };
                    }
                }
                return { user: updated, previousStorageKey: null };
            });
            user = result.user;
            previousStorageKey = result.previousStorageKey;
        } catch (error) {
            await fs.unlink(filePath).catch(() => {});
            return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not save avatar.' });
        }
        state.users[req.user.id] = user;
        req.currentUser = req.user = user;
        if (previousStorageKey) await fs.unlink(path.join(ATTACHMENT_DIR, previousStorageKey)).catch(() => {});
        const publicUser = safeUser(user);
        io.emit('profileUpdated', { user: publicUser });
        res.json({ user: publicUser });
    });

    app.get('/api/avatars/:userId', requireUser, async (req, res) => {
        const user = await userRepository.findById(req.params.userId);
        const attachment = user?.avatarAttachmentId && await attachmentRepository.findById(user.avatarAttachmentId);
        if (!attachment || attachment.scope !== 'avatar' || attachment.targetId !== user.id) return res.status(404).end();
        try {
            const data = await fs.readFile(path.join(ATTACHMENT_DIR, attachment.storageKey));
            res.set('Content-Type', attachment.contentType); res.set('Content-Length', String(data.length));
            res.set('Cache-Control', 'private, max-age=3600'); res.set('X-Content-Type-Options', 'nosniff'); res.end(data);
        } catch { res.status(404).end(); }
    });

    app.post('/api/channels/:channelId/read', requireUser, async (req, res) => {
        const state = store.getState(); const channel = state.channels[req.params.channelId];
        if (!channel || channel.type !== 'text' || !canAccessChannel(state, channel, req.user.id)) return res.status(404).json({ error: 'Channel not found.' });
        const messageId = clean(req.body.lastMessageId, 80); const message = messageId && state.messages[messageId];
        if (messageId && (!message || message.channelId !== channel.id)) return res.status(400).json({ error: 'Invalid read marker.' });
        if (message) {
            state.readStates[req.user.id] ||= { channels: {}, dms: {} };
            state.readStates[req.user.id].channels ||= {};
            const existing = state.readStates[req.user.id].channels[channel.id];
            if (!existing || message.createdAt >= existing.at) { state.readStates[req.user.id].channels[channel.id] = { messageId, at: message.createdAt }; await store.save(); }
        }
        const count = unreadCount(state, 'channel', channel.id, req.user.id);
        io.to(`user:${req.user.id}`).emit('readStateChanged', { kind: 'channel', targetId: channel.id, unreadCount: count });
        res.json({ unreadCount: count });
    });

    app.patch('/api/channels/:channelId/notifications', requireUser, async (req, res) => {
        const state = store.getState(); const channel = state.channels[req.params.channelId];
        if (!channel || channel.type !== 'text' || !canAccessChannel(state, channel, req.user.id)) return res.status(404).json({ error: 'Channel not found.' });
        const duration = clean(req.body.duration, 20);
        const durations = { '1h': 3600000, '8h': 28800000, '24h': 86400000, '7d': 604800000, forever: null, off: 0 };
        if (!Object.prototype.hasOwnProperty.call(durations, duration)) return res.status(400).json({ error: 'Invalid mute duration.' });
        const settings = state.userSettings[req.user.id] ||= {};
        settings.channelMutes ||= {};
        if (duration === 'off') delete settings.channelMutes[channel.id];
        else settings.channelMutes[channel.id] = { mutedUntil: durations[duration] === null ? null : Date.now() + durations[duration] };
        await store.save();
        const mute = channelMute(state, req.user.id, channel.id);
        const payload = { channelId: channel.id, muted: Boolean(mute), mutedUntil: mute?.mutedUntil ?? 0, unreadCount: unreadCount(state, 'channel', channel.id, req.user.id) };
        io.to(`user:${req.user.id}`).emit('channelMuteChanged', payload);
        res.json(payload);
    });

    app.patch('/api/servers/:serverId/notifications', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        const duration = clean(req.body.duration, 20);
        const durations = { '1h': 3600000, '8h': 28800000, '24h': 86400000, '7d': 604800000, forever: null, off: 0 };
        if (!Object.prototype.hasOwnProperty.call(durations, duration)) return res.status(400).json({ error: 'Invalid mute duration.' });
        const settings = state.userSettings[req.user.id] ||= {};
        settings.serverMutes ||= {};
        if (duration === 'off') delete settings.serverMutes[server.id];
        else settings.serverMutes[server.id] = { mutedUntil: durations[duration] === null ? null : Date.now() + durations[duration] };
        await store.save();
        const mute = serverMute(state, req.user.id, server.id);
        const payload = { serverId: server.id, muted: Boolean(mute), mutedUntil: mute?.mutedUntil ?? 0 };
        io.to(`user:${req.user.id}`).emit('serverMuteChanged', payload);
        res.json(payload);
    });

    app.post('/api/dms/:dmId/read', requireUser, async (req, res) => {
        const state = store.getState(); const dm = state.dms[req.params.dmId];
        if (!canAccessDm(state, dm, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
        const messageId = clean(req.body.lastMessageId, 80);
        const marked = messageId ? await directMessageMessageRepository.markRead(dm.id, req.user.id, messageId) : null;
        if (messageId && !marked) return res.status(400).json({ error: 'Invalid read marker.' });
        const count = await directMessageMessageRepository.unreadCount(dm.id, req.user.id);
        io.to(`user:${req.user.id}`).emit('readStateChanged', { kind: 'dm', targetId: dm.id, unreadCount: count });
        if (marked?.advanced) io.to(`dm:${dm.id}`).emit('dmReadStateChanged', { dmId: dm.id, user: safeUser(req.user), at: new Date(marked.at).toISOString() });
        res.json({ unreadCount: count });
    });

    app.post('/api/servers', requireUser, async (req, res) => {
        const name = clean(req.body.name, 80);
        if (name.length < 2) return res.status(400).json({ error: 'Server name must be at least 2 characters.' });
        const state = store.getState();
        const serverId = makeId('server');
        const generalId = makeId('channel');
        const voiceId = makeId('channel');
        const textCategoryId = makeId('category'); const voiceCategoryId = makeId('category');
        const everyoneId = makeId('role');
        const adminId = makeId('role');
        state.servers[serverId] = { id: serverId, name, ownerId: req.user.id, description: clean(req.body.description, 240), createdAt: new Date().toISOString(), icon: name.slice(0, 1).toUpperCase() };
        state.roles[serverId] = {
            [everyoneId]: { id: everyoneId, name: 'Everyone', color: '#89949D', permissions: [], position: 0 },
            [adminId]: { id: adminId, name: 'Admin', color: '#22CEBA', permissions: ['manageChannels', 'manageRoles', 'manageMessages', 'manageMembers', 'invite'], position: 1 }
        };
        state.bans[serverId] = {};
        state.auditLogs[serverId] = [];
        state.memberships[serverId] = { [req.user.id]: { userId: req.user.id, roleIds: [everyoneId, adminId], joinedAt: new Date().toISOString() } };
        state.channels[textCategoryId] = { id: textCategoryId, serverId, name: 'Text', type: 'category', channelType: 'text', position: 0, createdAt: new Date().toISOString() };
        state.channels[voiceCategoryId] = { id: voiceCategoryId, serverId, name: 'Voice', type: 'category', channelType: 'voice', position: 1, createdAt: new Date().toISOString() };
        state.channels[generalId] = { id: generalId, serverId, categoryId: textCategoryId, name: 'general', type: 'text', topic: '', position: 0, createdAt: new Date().toISOString() };
        state.channels[voiceId] = { id: voiceId, serverId, categoryId: voiceCategoryId, name: 'lounge', type: 'voice', topic: '', position: 0, createdAt: new Date().toISOString() };
        await store.save();
        res.status(201).json({ server: { ...state.servers[serverId], channels: [state.channels[generalId], state.channels[voiceId]], members: [safeUser(req.user)], roles: Object.values(state.roles[serverId]) } });
    });

    app.patch('/api/servers/:serverId', requireUser, async (req, res) => {
        const state = store.getState();
        const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        if (!canManage(state, server.id, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to manage this server.' });
        if (req.body.name !== undefined) server.name = clean(req.body.name, 80) || server.name;
        if (req.body.description !== undefined) server.description = clean(req.body.description, 240);
        appendAudit(state, server.id, req.user, 'server.update', server.id, server.name);
        await store.save();
        for (const memberId of Object.keys(state.memberships[server.id] || {})) io.to(`user:${memberId}`).emit('serverUpdated', { serverId: server.id });
        res.json({ server });
    });

    app.post('/api/servers/:serverId/transfer-ownership', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || server.ownerId !== req.user.id) return res.status(403).json({ error: 'Only the current owner can transfer server ownership.' });
        const memberId = clean(req.body.memberId, 100);
        if (!memberId || memberId === req.user.id) return res.status(400).json({ error: 'Choose another member to transfer ownership to.' });
        if (!state.users[memberId] || !isMember(state, server.id, memberId)) return res.status(404).json({ error: 'This user is not a member of this server.' });
        const previousOwnerId = server.ownerId;
        server.ownerId = memberId;
        appendAudit(state, server.id, req.user, 'server.owner.transfer', memberId, state.users[memberId]?.displayName || state.users[memberId]?.username || memberId);
        await store.save();
        for (const id of Object.keys(state.memberships[server.id] || {})) io.to(`user:${id}`).emit('serverUpdated', { serverId: server.id, ownerId: memberId });
        res.json({ server, previousOwnerId, owner: safeUser(state.users[memberId]) });
    });

    app.get('/api/servers/:serverId/audit-logs', requireUser, (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        if (server.ownerId !== req.user.id && !canManage(state, server.id, req.user.id, 'manageMembers') && !canManage(state, server.id, req.user.id, 'manageRoles')) return res.status(403).json({ error: 'You do not have permission to view the audit log.' });
        res.json({ entries: (state.auditLogs[server.id] || []).slice(-100).reverse() });
    });

    app.get('/api/servers/:serverId/events', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        const events = (await serverEventRepository.listByServer(server.id)).map(event => publicEvent(state, event, req.user.id));
        res.json({ events });
    });

    app.post('/api/servers/:serverId/events', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        if (!canManage(state, server.id, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to create events.' });
        const name = clean(req.body.name, 80); const startMs = Date.parse(req.body.startAt); const endMs = req.body.endAt ? Date.parse(req.body.endAt) : null;
        if (name.length < 3) return res.status(400).json({ error: 'Event name must be at least 3 characters.' });
        if (!Number.isFinite(startMs) || startMs <= Date.now()) return res.status(400).json({ error: 'Event start time must be in the future.' });
        if (req.body.endAt && (!Number.isFinite(endMs) || endMs <= startMs)) return res.status(400).json({ error: 'Event end time must be after its start time.' });
        const event = await serverEventRepository.create({ id: makeId('event'), serverId: server.id, name, description: clean(req.body.description, 1000), location: clean(req.body.location, 120), startAt: new Date(startMs).toISOString(), endAt: endMs ? new Date(endMs).toISOString() : null, creatorId: req.user.id, createdAt: new Date().toISOString() });
        appendAudit(state, server.id, req.user, 'event.create', event.id, event.name);
        await store.save();
        for (const memberId of Object.keys(state.memberships[server.id] || {})) if (memberId !== req.user.id) io.to(`user:${memberId}`).emit('serverEventUpdated', { serverId: server.id });
        res.status(201).json({ event: publicEvent(state, event, req.user.id) });
    });

    app.patch('/api/events/:eventId', requireUser, async (req, res) => {
        const state = store.getState(); const event = await serverEventRepository.findById(req.params.eventId);
        const server = event && state.servers[event.serverId];
        if (!event || !server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Event not found.' });
        if (event.creatorId !== req.user.id && !canManage(state, server.id, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to edit this event.' });
        const name = req.body.name === undefined ? event.name : clean(req.body.name, 80);
        const startMs = req.body.startAt === undefined ? Date.parse(event.startAt) : Date.parse(req.body.startAt);
        const endAtValue = req.body.endAt === undefined ? event.endAt : req.body.endAt;
        const endMs = endAtValue ? Date.parse(endAtValue) : null;
        if (name.length < 3) return res.status(400).json({ error: 'Event name must be at least 3 characters.' });
        if (!Number.isFinite(startMs) || startMs <= Date.now()) return res.status(400).json({ error: 'Event start time must be in the future.' });
        if (endAtValue && (!Number.isFinite(endMs) || endMs <= startMs)) return res.status(400).json({ error: 'Event end time must be after its start time.' });
        const updates = { name, startAt: new Date(startMs).toISOString(), endAt: endMs ? new Date(endMs).toISOString() : null };
        if (req.body.description !== undefined) updates.description = clean(req.body.description, 1000);
        if (req.body.location !== undefined) updates.location = clean(req.body.location, 120);
        const updatedEvent = await serverEventRepository.update(event.id, updates);
        if (!updatedEvent) return res.status(404).json({ error: 'Event not found.' });
        appendAudit(state, server.id, req.user, 'event.update', updatedEvent.id, updatedEvent.name);
        await store.save();
        for (const memberId of Object.keys(state.memberships[server.id] || {})) if (memberId !== req.user.id) io.to(`user:${memberId}`).emit('serverEventUpdated', { serverId: server.id });
        res.json({ event: publicEvent(state, updatedEvent, req.user.id) });
    });

    app.delete('/api/events/:eventId', requireUser, async (req, res) => {
        const state = store.getState(); const event = await serverEventRepository.findById(req.params.eventId);
        const server = event && state.servers[event.serverId];
        if (!event || !server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Event not found.' });
        if (event.creatorId !== req.user.id && !canManage(state, server.id, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to delete this event.' });
        await serverEventRepository.deleteById(event.id);
        appendAudit(state, server.id, req.user, 'event.delete', event.id, event.name);
        await store.save();
        for (const memberId of Object.keys(state.memberships[server.id] || {})) if (memberId !== req.user.id) io.to(`user:${memberId}`).emit('serverEventUpdated', { serverId: server.id });
        res.json({ ok: true });
    });

    app.post('/api/events/:eventId/rsvp', requireUser, async (req, res) => {
        const state = store.getState(); const event = await serverEventRepository.findById(req.params.eventId);
        if (!event || !state.servers[event.serverId] || !isMember(state, event.serverId, req.user.id)) return res.status(404).json({ error: 'Event not found.' });
        if (Date.parse(event.startAt) <= Date.now()) return res.status(409).json({ error: 'RSVPs for this event are closed.' });
        if (typeof req.body.attending !== 'boolean') return res.status(400).json({ error: 'Invalid RSVP status.' });
        const updatedEvent = await serverEventRepository.setAttendance(event.id, req.user.id, req.body.attending);
        if (!updatedEvent) return res.status(404).json({ error: 'Event not found.' });
        for (const memberId of Object.keys(state.memberships[event.serverId] || {})) if (memberId !== req.user.id) io.to(`user:${memberId}`).emit('serverEventUpdated', { serverId: event.serverId });
        res.json({ event: publicEvent(state, updatedEvent, req.user.id) });
    });

    app.delete('/api/servers/:serverId', requireUser, async (req, res) => {
        const state = store.getState();
        const server = state.servers[req.params.serverId];
        if (!server || server.ownerId !== req.user.id) return res.status(403).json({ error: 'Only the server owner can delete it.' });
        const channelIds = Object.values(state.channels).filter(channel => channel.serverId === server.id).map(channel => channel.id);
        const memberIds = Object.keys(state.memberships[server.id] || {}); const iconAttachmentId = server.iconAttachmentId;
        await serverEventRepository.deleteByServer(server.id);
        delete state.servers[server.id]; delete state.memberships[server.id]; delete state.roles[server.id]; delete state.bans[server.id]; delete state.auditLogs[server.id];
        for (const [id, channel] of Object.entries(state.channels)) if (channel.serverId === server.id) { delete state.channels[id]; delete state.channelActivity[id]; }
        for (const [id, message] of Object.entries(state.messages)) if (message.serverId === server.id) delete state.messages[id];
        for (const [id, thread] of Object.entries(state.threads)) if (channelIds.includes(thread.channelId)) delete state.threads[id];
        for (const [code, invite] of Object.entries(state.invites)) if (invite.serverId === server.id) delete state.invites[code];
        if (iconAttachmentId && state.attachments[iconAttachmentId]?.scope === 'serverIcon') { delete state.attachments[iconAttachmentId]; await fs.unlink(path.join(ATTACHMENT_DIR, iconAttachmentId)).catch(() => {}); }
        await store.save();
        io.to(`server:${server.id}`).emit('serverDeleted', { serverId: server.id });
        for (const memberId of memberIds) io.to(`user:${memberId}`).emit('serverDeleted', { serverId: server.id });
        for (const socket of io.sockets.sockets.values()) {
            if (socket.data.voiceChannel && channelIds.includes(socket.data.voiceChannel)) {
                socket.to(`voice:${socket.data.voiceChannel}`).emit('voicePeerLeft', { socketId: socket.id });
                delete socket.data.voiceChannel;
            }
            channelIds.forEach(channelId => { socket.leave(`channel:${channelId}`); socket.leave(`voice:${channelId}`); socket.data.joinedChannels?.delete(channelId); });
            for (const [threadId, channelId] of socket.data.joinedThreads || []) if (channelIds.includes(channelId)) { socket.leave(`thread:${threadId}`); socket.data.joinedThreads.delete(threadId); }
            socket.leave(`server:${server.id}`);
        }
        res.json({ ok: true });
    });

    app.post('/api/servers/:serverId/leave', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server membership not found.' });
        if (server.ownerId === req.user.id) return res.status(409).json({ error: 'The server owner cannot leave. Delete the server or transfer ownership first.' });
        delete state.memberships[server.id][req.user.id];
        await store.save();
        io.to(`server:${server.id}`).emit('serverMemberLeft', { serverId: server.id, userId: req.user.id });
        disconnectServerMember(io, state, server.id, req.user.id);
        res.json({ ok: true });
    });

    app.post('/api/servers/:serverId/channels', requireUser, async (req, res) => {
        const state = store.getState();
        const server = state.servers[req.params.serverId];
        const name = clean(req.body.name, 80).toLowerCase().replace(/\s+/g, '-');
        const type = req.body.type === 'voice' ? 'voice' : 'text';
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        if (!canManage(state, server.id, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to create channels.' });
        if (name.length < 1) return res.status(400).json({ error: 'Enter a channel name.' });
        const categoryId = clean(req.body.categoryId, 100);
        const category = categoryId ? state.channels[categoryId] : null;
        if (categoryId && (!category || category.serverId !== server.id || category.type !== 'category' || category.channelType !== type)) return res.status(400).json({ error: 'Invalid channel category.' });
        const channel = { id: makeId('channel'), serverId: server.id, categoryId: category?.id || null, name, type, topic: clean(req.body.topic, 180), slowModeSeconds: 0, position: Object.values(state.channels).filter(c => c.serverId === server.id && c.type === type).length, createdAt: new Date().toISOString() };
        state.channels[channel.id] = channel;
        appendAudit(state, server.id, req.user, 'channel.create', channel.id, `${type === 'text' ? '#' : '◉'}${channel.name}`);
        await store.save();
        res.status(201).json({ channel });
    });

    app.post('/api/servers/:serverId/channel-order', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        if (!canManage(state, server.id, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to reorder channels.' });
        const item = state.channels[clean(req.body.itemId, 100)]; const direction = req.body.direction;
        if (!item || item.serverId !== server.id || !['up', 'down'].includes(direction)) return res.status(400).json({ error: 'Invalid item or sort direction.' });
        const siblings = Object.values(state.channels).filter(candidate => candidate.serverId === server.id && candidate.type === item.type && (item.type === 'category' ? candidate.channelType === item.channelType : candidate.categoryId === item.categoryId)).sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));
        const index = siblings.findIndex(candidate => candidate.id === item.id); const nextIndex = index + (direction === 'up' ? -1 : 1);
        if (index >= 0 && nextIndex >= 0 && nextIndex < siblings.length) [siblings[index], siblings[nextIndex]] = [siblings[nextIndex], siblings[index]];
        siblings.forEach((candidate, position) => { candidate.position = position; });
        await store.save();
        res.json({ order: siblings.map(candidate => candidate.id) });
    });

    app.post('/api/servers/:serverId/categories', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        if (!canManage(state, server.id, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to manage categories.' });
        const name = clean(req.body.name, 60); const channelType = req.body.channelType === 'voice' ? 'voice' : 'text';
        if (!name) return res.status(400).json({ error: 'Enter a category name.' });
        const category = { id: makeId('category'), serverId: server.id, name, type: 'category', channelType, permissionOverrides: {}, position: Object.values(state.channels).filter(item => item.serverId === server.id && item.type === 'category' && item.channelType === channelType).length, createdAt: new Date().toISOString() };
        state.channels[category.id] = category; appendAudit(state, server.id, req.user, 'category.create', category.id, category.name); await store.save(); res.status(201).json({ category });
    });

    app.patch('/api/categories/:categoryId', requireUser, async (req, res) => {
        const state = store.getState(); const category = state.channels[req.params.categoryId];
        if (!category || category.type !== 'category' || !isMember(state, category.serverId, req.user.id)) return res.status(404).json({ error: 'Category not found.' });
        if (!canManage(state, category.serverId, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to manage categories.' });
        if (req.body.name !== undefined) category.name = clean(req.body.name, 60) || category.name;
        if (req.body.permissionOverrides !== undefined) {
            try { category.permissionOverrides = sanitizePermissionOverrides(state, category.serverId, req.body.permissionOverrides); }
            catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
        }
        appendAudit(state, category.serverId, req.user, 'category.update', category.id, category.name);
        await store.save(); res.json({ category });
    });

    app.delete('/api/categories/:categoryId', requireUser, async (req, res) => {
        const state = store.getState(); const category = state.channels[req.params.categoryId];
        if (!category || category.type !== 'category' || !isMember(state, category.serverId, req.user.id)) return res.status(404).json({ error: 'Category not found.' });
        if (!canManage(state, category.serverId, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to manage categories.' });
        appendAudit(state, category.serverId, req.user, 'category.delete', category.id, category.name);
        for (const channel of Object.values(state.channels)) if (channel.categoryId === category.id) channel.categoryId = null;
        delete state.channels[category.id]; await store.save(); res.json({ ok: true });
    });

    app.patch('/api/channels/:channelId', requireUser, async (req, res) => {
        const state = store.getState();
        const channel = state.channels[req.params.channelId];
        if (!channel || !isMember(state, channel.serverId, req.user.id)) return res.status(404).json({ error: 'Channel not found.' });
        if (!canManage(state, channel.serverId, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to edit channels.' });
        let slowModeSeconds;
        if (req.body.slowModeSeconds !== undefined) {
            slowModeSeconds = Number(req.body.slowModeSeconds);
            if (![0, 5, 10, 15, 30, 60, 120, 300].includes(slowModeSeconds)) return res.status(400).json({ error: 'Invalid slow mode duration.' });
        }
        if (req.body.name !== undefined) channel.name = clean(req.body.name, 80).toLowerCase().replace(/\s+/g, '-') || channel.name;
        if (req.body.topic !== undefined) channel.topic = clean(req.body.topic, 180);
        if (slowModeSeconds !== undefined) channel.slowModeSeconds = slowModeSeconds;
        if (req.body.categoryId !== undefined) {
            const previousCategoryId = channel.categoryId || null;
            const categoryId = clean(req.body.categoryId, 100); const category = categoryId ? state.channels[categoryId] : null;
            if (categoryId && (!category || category.serverId !== channel.serverId || category.type !== 'category' || category.channelType !== channel.type)) return res.status(400).json({ error: 'Invalid channel category.' });
            channel.categoryId = category?.id || null;
            if (channel.categoryId !== previousCategoryId) {
                const oldSiblings = Object.values(state.channels).filter(item => item.serverId === channel.serverId && item.type === channel.type && item.categoryId === previousCategoryId && item.id !== channel.id).sort((a, b) => a.position - b.position);
                oldSiblings.forEach((item, index) => { item.position = index; });
                const newSiblings = Object.values(state.channels).filter(item => item.serverId === channel.serverId && item.type === channel.type && item.categoryId === channel.categoryId && item.id !== channel.id);
                channel.position = newSiblings.reduce((max, item) => Math.max(max, item.position), -1) + 1;
            }
        }
        if (req.body.permissionOverrides !== undefined) {
            try { channel.permissionOverrides = sanitizePermissionOverrides(state, channel.serverId, req.body.permissionOverrides); }
            catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
        }
        appendAudit(state, channel.serverId, req.user, 'channel.update', channel.id, `#${channel.name}`);
        await store.save();
        for (const memberId of Object.keys(state.memberships[channel.serverId] || {})) io.to(`user:${memberId}`).emit('channelUpdated', { channelId: channel.id });
        res.json({ channel });
    });

    app.delete('/api/channels/:channelId', requireUser, async (req, res) => {
        const state = store.getState();
        const channel = state.channels[req.params.channelId];
        if (!channel || !isMember(state, channel.serverId, req.user.id)) return res.status(404).json({ error: 'Channel not found.' });
        if (!canManage(state, channel.serverId, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to delete channels.' });
        appendAudit(state, channel.serverId, req.user, 'channel.delete', channel.id, `#${channel.name}`);
        delete state.channels[channel.id];
        delete state.channelActivity[channel.id];
        for (const [id, message] of Object.entries(state.messages)) if (message.channelId === channel.id) delete state.messages[id];
        for (const [id, thread] of Object.entries(state.threads)) if (thread.channelId === channel.id) delete state.threads[id];
        await store.save();
        io.to(`channel:${channel.id}`).emit('channelDeleted', { channelId: channel.id, serverId: channel.serverId });
        for (const socket of io.sockets.sockets.values()) {
            if (socket.data.voiceChannel === channel.id) {
                socket.to(`voice:${channel.id}`).emit('voicePeerLeft', { socketId: socket.id });
                delete socket.data.voiceChannel;
            }
            socket.leave(`channel:${channel.id}`); socket.leave(`voice:${channel.id}`); socket.data.joinedChannels?.delete(channel.id);
            for (const [threadId, joinedChannelId] of socket.data.joinedThreads || []) if (joinedChannelId === channel.id) { socket.leave(`thread:${threadId}`); socket.data.joinedThreads.delete(threadId); }
        }
        res.json({ ok: true });
    });

    app.get('/api/servers/:serverId/invites', requireUser, (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        if (!canManage(state, server.id, req.user.id, 'invite')) return res.status(403).json({ error: 'You do not have permission to manage invites.' });
        const invites = Object.values(state.invites).filter(invite => invite.serverId === server.id && invite.expiresAt > Date.now()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(invite => ({ ...invite, creator: safeUser(state.users[invite.creatorId]), url: `${req.protocol}://${req.get('host')}/invite/${invite.code}` }));
        res.json({ invites });
    });

    app.post('/api/servers/:serverId/invites', requireUser, async (req, res) => {
        const state = store.getState();
        const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        if (!canManage(state, server.id, req.user.id, 'invite')) return res.status(403).json({ error: 'You do not have permission to create invites.' });
        const code = crypto.randomBytes(6).toString('base64url');
        state.invites[code] = { code, serverId: server.id, creatorId: req.user.id, createdAt: new Date().toISOString(), expiresAt: Date.now() + 7 * 86400000 };
        await store.save();
        res.status(201).json({ invite: { code, url: `${req.protocol}://${req.get('host')}/invite/${code}`, expiresAt: state.invites[code].expiresAt } });
    });

    app.delete('/api/invites/:code', requireUser, async (req, res) => {
        const state = store.getState(); const invite = state.invites[req.params.code];
        if (!invite || !isMember(state, invite.serverId, req.user.id)) return res.status(404).json({ error: 'Invite not found.' });
        if (!canManage(state, invite.serverId, req.user.id, 'invite')) return res.status(403).json({ error: 'You do not have permission to revoke invites.' });
        delete state.invites[invite.code]; await store.save(); res.json({ ok: true });
    });

    app.post('/api/servers/:serverId/icon', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        if (!canManage(state, server.id, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to change the server icon.' });
        const type = clean(req.body.contentType, 100).toLowerCase(); const encoded = String(req.body.data || '');
        if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(type)) return res.status(415).json({ error: 'Server icon must be PNG, JPEG, GIF, or WebP.' });
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length > 2_800_000 || Buffer.from(encoded, 'base64').length > 2 * 1024 * 1024) return res.status(413).json({ error: 'Server icon must be 2 MB or smaller.' });
        let attachment;
        try { attachment = await saveAttachment(state, req.user, 'serverIcon', server.id, req.body); }
        catch (error) { return res.status(error.status || 500).json({ error: error.message || 'Could not save the server icon.' }); }
        const previousId = server.iconAttachmentId; server.iconAttachmentId = attachment.id; await store.save();
        if (previousId && state.attachments[previousId]?.scope === 'serverIcon') { delete state.attachments[previousId]; await fs.unlink(path.join(ATTACHMENT_DIR, previousId)).catch(() => {}); await store.save(); }
        for (const memberId of Object.keys(state.memberships[server.id] || {})) io.to(`user:${memberId}`).emit('serverUpdated', { serverId: server.id });
        res.json({ iconUrl: `/api/server-icons/${encodeURIComponent(server.id)}?v=${encodeURIComponent(attachment.id)}` });
    });

    app.delete('/api/servers/:serverId/icon', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        if (!canManage(state, server.id, req.user.id, 'manageChannels')) return res.status(403).json({ error: 'You do not have permission to change the server icon.' });
        const previousId = server.iconAttachmentId;
        if (previousId && state.attachments[previousId]?.scope === 'serverIcon') { delete state.attachments[previousId]; await fs.unlink(path.join(ATTACHMENT_DIR, previousId)).catch(() => {}); }
        delete server.iconAttachmentId; await store.save();
        for (const memberId of Object.keys(state.memberships[server.id] || {})) io.to(`user:${memberId}`).emit('serverUpdated', { serverId: server.id });
        res.json({ ok: true });
    });

    app.get('/api/server-icons/:serverId', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).end();
        const attachment = server.iconAttachmentId && state.attachments[server.iconAttachmentId];
        if (!attachment || attachment.scope !== 'serverIcon' || attachment.targetId !== server.id) return res.status(404).end();
        try {
            const data = await fs.readFile(path.join(ATTACHMENT_DIR, attachment.id));
            res.set('Content-Type', attachment.contentType); res.set('Content-Length', String(data.length));
            res.set('Cache-Control', 'private, max-age=3600'); res.set('X-Content-Type-Options', 'nosniff'); res.end(data);
        } catch { res.status(404).end(); }
    });

    app.get('/invite/:code', (req, res) => {
        if (!req.currentUser) return res.redirect(`/?invite=${encodeURIComponent(req.params.code)}`);
        res.sendFile(path.join(__dirname, '..', 'public', 'dist', 'index.html'));
    });

    app.post('/api/invites/:code/join', requireUser, async (req, res) => {
        const state = store.getState();
        const invite = state.invites[req.params.code];
        if (!invite || invite.expiresAt < Date.now() || !state.servers[invite.serverId]) return res.status(404).json({ error: 'This invite is expired or invalid.' });
        if (state.bans[invite.serverId]?.[req.user.id]) return res.status(403).json({ error: 'You cannot join this server.' });
        const alreadyMember = isMember(state, invite.serverId, req.user.id);
        const roleId = Object.keys(state.roles[invite.serverId] || {})[0];
        state.memberships[invite.serverId] ||= {};
        state.memberships[invite.serverId][req.user.id] ||= { userId: req.user.id, roleIds: roleId ? [roleId] : [], joinedAt: new Date().toISOString() };
        await store.save();
        if (!alreadyMember) io.to(`server:${invite.serverId}`).emit('serverMemberJoined', { serverId: invite.serverId, user: safeUser(req.user) });
        res.json({ serverId: invite.serverId });
    });

    app.post('/api/servers/:serverId/roles', requireUser, async (req, res) => {
        const state = store.getState();
        const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id)) return res.status(404).json({ error: 'Server not found.' });
        if (!canManage(state, server.id, req.user.id, 'manageRoles')) return res.status(403).json({ error: 'You do not have permission to manage roles.' });
        const name = clean(req.body.name, 40);
        if (!name) return res.status(400).json({ error: 'Enter a role name.' });
        const requestedPermissions = Array.isArray(req.body.permissions) ? req.body.permissions.filter(p => ['manageChannels', 'manageRoles', 'manageMessages', 'manageMembers', 'invite'].includes(p)) : [];
        const actorPermissions = memberPermissions(state, server.id, req.user.id);
        const permissions = server.ownerId === req.user.id ? requestedPermissions : requestedPermissions.filter(permission => actorPermissions.includes(permission));
        const role = { id: makeId('role'), name, color: /^#[\da-fA-F]{6}$/.test(req.body.color || '') ? req.body.color : '#89949D', permissions, position: server.ownerId === req.user.id ? Object.keys(state.roles[server.id] || {}).length : Math.max(0.5, memberRolePosition(state, server.id, req.user.id) - 0.5) };
        state.roles[server.id][role.id] = role;
        appendAudit(state, server.id, req.user, 'role.create', role.id, role.name);
        await store.save();
        res.status(201).json({ role });
    });

    app.patch('/api/servers/:serverId/roles/:roleId', requireUser, async (req, res) => {
        const state = store.getState(); const serverId = req.params.serverId; const server = state.servers[serverId];
        if (!server || !isMember(state, serverId, req.user.id) || !canManage(state, serverId, req.user.id, 'manageRoles')) return res.status(403).json({ error: 'You do not have permission to manage roles.' });
        const role = state.roles[serverId]?.[req.params.roleId];
        if (!role) return res.status(404).json({ error: 'Role not found.' });
        if (role.position === 0) return res.status(409).json({ error: 'The default member role cannot be edited.' });
        if (server.ownerId !== req.user.id && role.position >= memberRolePosition(state, serverId, req.user.id)) return res.status(403).json({ error: 'You cannot edit a role at or above your own.' });
        const name = clean(req.body.name, 40);
        if (!name) return res.status(400).json({ error: 'Enter a role name.' });
        const requestedPermissions = Array.isArray(req.body.permissions) ? req.body.permissions.filter(p => ['manageChannels', 'manageRoles', 'manageMessages', 'manageMembers', 'invite'].includes(p)) : [];
        const actorPermissions = memberPermissions(state, serverId, req.user.id);
        if (server.ownerId !== req.user.id && requestedPermissions.some(permission => !actorPermissions.includes(permission))) return res.status(403).json({ error: 'You cannot grant permissions you do not have.' });
        role.name = name;
        role.color = /^#[\da-fA-F]{6}$/.test(req.body.color || '') ? req.body.color : role.color;
        role.permissions = requestedPermissions;
        appendAudit(state, serverId, req.user, 'role.update', role.id, role.name);
        await store.save();
        res.json({ role });
    });

    app.delete('/api/servers/:serverId/roles/:roleId', requireUser, async (req, res) => {
        const state = store.getState(); const serverId = req.params.serverId; const server = state.servers[serverId];
        if (!server || !isMember(state, serverId, req.user.id) || !canManage(state, serverId, req.user.id, 'manageRoles')) return res.status(403).json({ error: 'You do not have permission to manage roles.' });
        const role = state.roles[serverId]?.[req.params.roleId];
        if (!role) return res.status(404).json({ error: 'Role not found.' });
        if (role.position === 0) return res.status(409).json({ error: 'The default member role cannot be deleted.' });
        if (server.ownerId !== req.user.id && role.position >= memberRolePosition(state, serverId, req.user.id)) return res.status(403).json({ error: 'You cannot delete a role at or above your own.' });
        appendAudit(state, serverId, req.user, 'role.delete', role.id, role.name);
        delete state.roles[serverId][role.id];
        for (const membership of Object.values(state.memberships[serverId] || {})) membership.roleIds = (membership.roleIds || []).filter(id => id !== role.id);
        await store.save();
        res.json({ ok: true });
    });

    app.delete('/api/servers/:serverId/members/:memberId', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId]; const memberId = req.params.memberId;
        if (!server || !isMember(state, server.id, req.user.id) || !canManage(state, server.id, req.user.id, 'manageMembers')) return res.status(403).json({ error: 'You do not have permission to manage members.' });
        if (!isMember(state, server.id, memberId)) return res.status(404).json({ error: 'Member not found.' });
        if (memberId === server.ownerId || memberId === req.user.id) return res.status(409).json({ error: 'You cannot remove this member.' });
        if (memberRolePosition(state, server.id, memberId) >= memberRolePosition(state, server.id, req.user.id)) return res.status(403).json({ error: 'You can only remove members with a lower role.' });
        appendAudit(state, server.id, req.user, 'member.kick', memberId, state.users[memberId]?.displayName || state.users[memberId]?.username || memberId);
        delete state.memberships[server.id][memberId]; await store.save();
        io.to(`server:${server.id}`).emit('serverMemberLeft', { serverId: server.id, userId: memberId });
        io.to(`user:${memberId}`).emit('serverMembershipRemoved', { serverId: server.id, banned: false });
        disconnectServerMember(io, state, server.id, memberId);
        res.json({ ok: true });
    });

    app.post('/api/servers/:serverId/bans/:memberId', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId]; const memberId = req.params.memberId;
        if (!server || !isMember(state, server.id, req.user.id) || !canManage(state, server.id, req.user.id, 'manageMembers')) return res.status(403).json({ error: 'You do not have permission to manage members.' });
        if (!state.users[memberId]) return res.status(404).json({ error: 'User not found.' });
        if (memberId === server.ownerId || memberId === req.user.id) return res.status(409).json({ error: 'You cannot ban this user.' });
        if (isMember(state, server.id, memberId) && memberRolePosition(state, server.id, memberId) >= memberRolePosition(state, server.id, req.user.id)) return res.status(403).json({ error: 'You can only ban members with a lower role.' });
        state.bans[server.id] ||= {};
        state.bans[server.id][memberId] = { userId: memberId, moderatorId: req.user.id, reason: clean(req.body.reason, 240), createdAt: new Date().toISOString() };
        appendAudit(state, server.id, req.user, 'member.ban', memberId, state.users[memberId]?.displayName || state.users[memberId]?.username || memberId, state.bans[server.id][memberId].reason);
        delete state.memberships[server.id][memberId]; await store.save();
        io.to(`server:${server.id}`).emit('serverMemberLeft', { serverId: server.id, userId: memberId, banned: true });
        io.to(`user:${memberId}`).emit('serverMembershipRemoved', { serverId: server.id, banned: true });
        disconnectServerMember(io, state, server.id, memberId);
        res.json({ ok: true });
    });

    app.delete('/api/servers/:serverId/bans/:memberId', requireUser, async (req, res) => {
        const state = store.getState(); const server = state.servers[req.params.serverId];
        if (!server || !isMember(state, server.id, req.user.id) || !canManage(state, server.id, req.user.id, 'manageMembers')) return res.status(403).json({ error: 'You do not have permission to manage members.' });
        if (!state.bans[server.id]?.[req.params.memberId]) return res.status(404).json({ error: 'Ban not found.' });
        appendAudit(state, server.id, req.user, 'member.unban', req.params.memberId, state.users[req.params.memberId]?.displayName || state.users[req.params.memberId]?.username || req.params.memberId);
        delete state.bans[server.id][req.params.memberId]; await store.save(); res.json({ ok: true });
    });

    app.post('/api/servers/:serverId/members/:memberId/roles/:roleId', requireUser, async (req, res) => {
        const state = store.getState();
        const serverId = req.params.serverId;
        if (!isMember(state, serverId, req.user.id) || !canManage(state, serverId, req.user.id, 'manageRoles')) return res.status(403).json({ error: 'You do not have permission to manage roles.' });
        if (!isMember(state, serverId, req.params.memberId) || !state.roles[serverId]?.[req.params.roleId]) return res.status(404).json({ error: 'Member or role not found.' });
        const role = state.roles[serverId][req.params.roleId];
        if (state.servers[serverId].ownerId !== req.user.id && role.position >= memberRolePosition(state, serverId, req.user.id)) return res.status(403).json({ error: 'The selected role is at or above your own.' });
        if (state.servers[serverId].ownerId !== req.user.id && role.permissions.some(permission => !memberPermissions(state, serverId, req.user.id).includes(permission))) return res.status(403).json({ error: 'You cannot assign a role with permissions you do not have.' });
        const roleIds = state.memberships[serverId][req.params.memberId].roleIds ||= [];
        if (!roleIds.includes(req.params.roleId)) { roleIds.push(req.params.roleId); appendAudit(state, serverId, req.user, 'member.role.add', req.params.memberId, `${state.users[req.params.memberId]?.displayName || state.users[req.params.memberId]?.username || req.params.memberId} · ${role.name}`); }
        await store.save();
        res.json({ roleIds });
    });

    app.delete('/api/servers/:serverId/members/:memberId/roles/:roleId', requireUser, async (req, res) => {
        const state = store.getState();
        const serverId = req.params.serverId;
        if (!isMember(state, serverId, req.user.id) || !canManage(state, serverId, req.user.id, 'manageRoles')) return res.status(403).json({ error: 'You do not have permission to manage roles.' });
        if (!state.roles[serverId]?.[req.params.roleId]) return res.status(404).json({ error: 'Role not found.' });
        if (state.servers[serverId].ownerId !== req.user.id && state.roles[serverId][req.params.roleId].position >= memberRolePosition(state, serverId, req.user.id)) return res.status(403).json({ error: 'You cannot change a role at or above your own.' });
        const membership = state.memberships[serverId]?.[req.params.memberId];
        if (!membership) return res.status(404).json({ error: 'Member not found.' });
        const role = state.roles[serverId][req.params.roleId];
        if ((membership.roleIds || []).includes(req.params.roleId)) appendAudit(state, serverId, req.user, 'member.role.remove', req.params.memberId, `${state.users[req.params.memberId]?.displayName || state.users[req.params.memberId]?.username || req.params.memberId} · ${role.name}`);
        membership.roleIds = (membership.roleIds || []).filter(id => id !== req.params.roleId);
        await store.save();
        res.json({ roleIds: membership.roleIds });
    });

    app.get('/api/channels/:channelId/messages', requireUser, (req, res) => {
        const state = store.getState();
        const channel = state.channels[req.params.channelId];
        if (!channel || !canAccessChannel(state, channel, req.user.id)) return res.status(404).json({ error: 'Channel not found.' });
        res.json({ messages: listMessages(state, channel.id, clean(req.query.before, 40), req.query.limit, clean(req.query.after, 40), clean(req.query.beforeId, 100), clean(req.query.afterId, 100)) });
    });

    app.get('/api/channels/:channelId/pins', requireUser, (req, res) => {
        const state = store.getState();
        const channel = state.channels[req.params.channelId];
        if (!channel || channel.type !== 'text' || !canAccessChannel(state, channel, req.user.id)) return res.status(404).json({ error: 'Channel not found.' });
        const messages = Object.values(state.messages).filter(message => message.channelId === channel.id && message.pinned).sort(compareMessages).slice(-50);
        res.json({ messages });
    });

    app.get('/api/channels/:channelId/messages/:messageId/context', requireUser, (req, res) => {
        const state = store.getState(); const channel = state.channels[req.params.channelId];
        if (!channel || !canAccessChannel(state, channel, req.user.id)) return res.status(404).json({ error: 'Channel not found.' });
        const messages = Object.values(state.messages).filter(message => message.channelId === channel.id).sort(compareMessages);
        const index = messages.findIndex(message => message.id === req.params.messageId);
        if (index < 0) return res.status(404).json({ error: 'Message not found.' });
        const start = Math.max(0, index - 25);
        const end = Math.min(messages.length, index + 26);
        res.json({ messages: messages.slice(start, end), targetId: req.params.messageId, hasMoreBefore: start > 0, hasMoreAfter: end < messages.length });
    });

    app.post('/api/channels/:channelId/attachments', requireUser, async (req, res) => {
        const state = store.getState(); const channel = state.channels[req.params.channelId];
        if (!channel || channel.type !== 'text' || !canAccessChannel(state, channel, req.user.id) || !canAccessChannel(state, channel, req.user.id, 'sendMessages')) return res.status(404).json({ error: 'Text channel not found.' });
        const waitMs = slowModeWaitMs(state, channel, req.user.id);
        if (waitMs > 0) { const seconds = Math.ceil(waitMs / 1000); res.set('Retry-After', String(seconds)); return res.status(429).json({ error: `Slow mode is active. Try again in ${seconds} seconds.`, retryAfter: seconds }); }
        try { const attachment = await saveAttachment(store.getState(), req.user, 'channel', channel.id, req.body); res.status(201).json({ attachment: publicAttachment(attachment) }); }
        catch (error) { res.status(error.status || 500).json({ error: error.message || 'Could not save the file.' }); }
    });

    app.get('/api/attachments/:attachmentId', requireUser, async (req, res) => {
        const state = store.getState();
        const attachment = state.attachments[req.params.attachmentId] || await attachmentRepository.findById(req.params.attachmentId);
        if (!attachment) return res.status(404).json({ error: 'File not found.' });
        const allowed = attachment.scope === 'channel'
            ? Boolean(state.channels[attachment.targetId] && canAccessChannel(state, state.channels[attachment.targetId], req.user.id))
            : canAccessDm(state, state.dms[attachment.targetId], req.user.id);
        if (!allowed) return res.status(403).json({ error: 'You do not have permission to view this file.' });
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('Content-Type', attachment.contentType);
        res.set('Content-Disposition', `${attachment.contentType.startsWith('image/') ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`);
        const storageKey = attachment.storageKey || attachment.id;
        try { await fs.access(path.join(ATTACHMENT_DIR, storageKey)); res.sendFile(path.join(ATTACHMENT_DIR, storageKey)); }
        catch { res.status(404).json({ error: 'File not found.' }); }
    });

    app.post('/api/channels/:channelId/messages', requireUser, async (req, res) => {
        const state = store.getState();
        const channel = state.channels[req.params.channelId];
        const text = clean(req.body.text, 4000);
        if (!channel || channel.type !== 'text' || !canAccessChannel(state, channel, req.user.id) || !canAccessChannel(state, channel, req.user.id, 'sendMessages')) return res.status(404).json({ error: 'Text channel not found.' });
        const attachment = req.body.attachmentId && state.attachments[clean(req.body.attachmentId, 100)];
        if (!text && !attachment) return res.status(400).json({ error: 'Message cannot be empty.' });
        if (attachment && (attachment.ownerId !== req.user.id || attachment.scope !== 'channel' || attachment.targetId !== channel.id)) return res.status(403).json({ error: 'This file cannot be used in this channel.' });
        const waitMs = slowModeWaitMs(state, channel, req.user.id);
        if (waitMs > 0) { const seconds = Math.ceil(waitMs / 1000); res.set('Retry-After', String(seconds)); return res.status(429).json({ error: `Slow mode is active. Try again in ${seconds} seconds.`, retryAfter: seconds }); }
        const replied = state.messages[clean(req.body.replyTo, 80)];
        const replyTo = replied?.channelId === channel.id ? { id: replied.id, authorName: replied.authorName, text: replied.text.slice(0, 200) } : null;
        const mentionableIds = Object.keys(state.memberships[channel.serverId] || {}).filter(memberId => canAccessChannel(state, channel, memberId));
        const mentions = resolveMentions(state, text, mentionableIds);
        const message = { id: makeId('message'), serverId: channel.serverId, channelId: channel.id, authorId: req.user.id, authorName: req.user.displayName || req.user.username, text, mentions, attachment: attachment ? publicAttachment(attachment) : null, createdAt: new Date().toISOString(), editedAt: null, replyTo, reactions: {}, pinned: false };
        recordChannelPost(state, channel, req.user.id);
        state.messages[message.id] = message;
        await store.save();
        io.to(`channel:${channel.id}`).emit('channelMessage', message);
        for (const memberId of Object.keys(state.memberships[channel.serverId] || {})) if (memberId !== req.user.id && canAccessChannel(state, channel, memberId)) io.to(`user:${memberId}`).emit('unreadMessage', { kind: 'channel', targetId: channel.id, messageId: message.id, authorId: req.user.id });
        notifyMentions(io, state, mentions, { kind: 'channel', targetId: channel.id, messageId: message.id, authorId: req.user.id, authorName: message.authorName, channelName: channel.name });
        res.status(201).json({ message });
    });

    app.post('/api/messages/:messageId/thread', requireUser, async (req, res) => {
        const state = store.getState(); const parent = state.messages[req.params.messageId];
        const channel = parent && state.channels[parent.channelId];
        if (!parent || !channel || !canAccessChannel(state, channel, req.user.id) || !canAccessChannel(state, channel, req.user.id, 'sendMessages')) return res.status(404).json({ error: 'Message or channel not found.' });
        let thread = parent.threadId && state.threads[parent.threadId];
        if (thread) return res.json({ thread });
        const name = clean(req.body.name, 80) || clean(parent.text, 80) || `Thread in #${channel.name}`;
        thread = { id: makeId('thread'), channelId: channel.id, parentMessageId: parent.id, name, createdBy: req.user.id, createdAt: new Date().toISOString(), archived: false, messages: {} };
        state.threads[thread.id] = thread; parent.threadId = thread.id; parent.threadCount = 0;
        await store.save();
        io.to(`channel:${channel.id}`).emit('messageUpdated', parent);
        res.status(201).json({ thread });
    });

    app.get('/api/threads/:threadId/messages', requireUser, (req, res) => {
        const state = store.getState(); const thread = state.threads[req.params.threadId];
        const channel = thread && state.channels[thread.channelId];
        if (!thread || !channel || !canAccessChannel(state, channel, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
        res.json({ thread: { ...thread, messages: undefined }, messages: Object.values(thread.messages || {}).sort(compareMessages).slice(-100) });
    });

    app.post('/api/threads/:threadId/messages', requireUser, async (req, res) => {
        const state = store.getState(); const thread = state.threads[req.params.threadId];
        const channel = thread && state.channels[thread.channelId]; const text = clean(req.body.text, 4000);
        if (!thread || !channel || !canAccessChannel(state, channel, req.user.id) || !canAccessChannel(state, channel, req.user.id, 'sendMessages')) return res.status(404).json({ error: 'Conversation not found.' });
        if (thread.archived) return res.status(409).json({ error: 'This thread is archived.' });
        const attachment = req.body.attachmentId && state.attachments[clean(req.body.attachmentId, 100)];
        if (!text && !attachment) return res.status(400).json({ error: 'Message cannot be empty.' });
        if (attachment && (attachment.ownerId !== req.user.id || attachment.scope !== 'channel' || attachment.targetId !== channel.id)) return res.status(403).json({ error: 'This file cannot be used in this conversation.' });
        const waitMs = slowModeWaitMs(state, channel, req.user.id);
        if (waitMs > 0) { const seconds = Math.ceil(waitMs / 1000); res.set('Retry-After', String(seconds)); return res.status(429).json({ error: `Slow mode is active. Try again in ${seconds} seconds.`, retryAfter: seconds }); }
        const mentionableIds = Object.keys(state.memberships[channel.serverId] || {}).filter(memberId => canAccessChannel(state, channel, memberId));
        const mentions = resolveMentions(state, text, mentionableIds);
        const message = { id: makeId('threadmsg'), threadId: thread.id, serverId: channel.serverId, channelId: channel.id, authorId: req.user.id, authorName: req.user.displayName || req.user.username, text, mentions, attachment: attachment ? publicAttachment(attachment) : null, createdAt: new Date().toISOString(), editedAt: null, reactions: {} };
        recordChannelPost(state, channel, req.user.id);
        thread.messages[message.id] = message;
        const parent = state.messages[thread.parentMessageId]; if (parent) parent.threadCount = Object.keys(thread.messages).length;
        await store.save();
        io.to(`thread:${thread.id}`).emit('threadMessage', message);
        if (parent) io.to(`channel:${channel.id}`).emit('messageUpdated', parent);
        notifyMentions(io, state, mentions, { kind: 'thread', targetId: thread.id, messageId: message.id, authorId: req.user.id, authorName: message.authorName, channelName: channel.name });
        res.status(201).json({ message });
    });

    app.patch('/api/threads/:threadId/messages/:messageId', requireUser, async (req, res) => {
        const state = store.getState(); const thread = state.threads[req.params.threadId]; const message = thread?.messages?.[req.params.messageId];
        if (!thread || !canAccessChannel(state, state.channels[thread.channelId], req.user.id) || !message) return res.status(404).json({ error: 'Message not found.' });
        if (message.authorId !== req.user.id) return res.status(403).json({ error: 'Only the author can edit this message.' });
        if (!canAccessChannel(state, state.channels[thread.channelId], req.user.id, 'sendMessages')) return res.status(403).json({ error: 'You do not have permission to edit messages in this channel.' });
        const text = clean(req.body.text, 4000); if (!text && !message.attachment) return res.status(400).json({ error: 'Message cannot be empty.' });
        const channel = state.channels[thread.channelId];
        const mentionableIds = Object.keys(state.memberships[channel.serverId] || {}).filter(memberId => canAccessChannel(state, channel, memberId));
        message.text = text; message.mentions = resolveMentions(state, text, mentionableIds); message.editedAt = new Date().toISOString(); await store.save();
        io.to(`thread:${thread.id}`).emit('threadMessageUpdated', message);
        notifyMentions(io, state, message.mentions, { kind: 'thread', targetId: thread.id, messageId: message.id, authorId: req.user.id, authorName: message.authorName, channelName: channel.name });
        res.json({ message });
    });

    app.delete('/api/threads/:threadId/messages/:messageId', requireUser, async (req, res) => {
        const state = store.getState(); const thread = state.threads[req.params.threadId]; const message = thread?.messages?.[req.params.messageId];
        if (!thread || !canAccessChannel(state, state.channels[thread.channelId], req.user.id) || !message) return res.status(404).json({ error: 'Message not found.' });
        if (message.authorId !== req.user.id && !canManage(state, message.serverId, req.user.id, 'manageMessages')) return res.status(403).json({ error: 'You do not have permission to delete this message.' });
        delete thread.messages[message.id]; const parent = state.messages[thread.parentMessageId]; if (parent) parent.threadCount = Object.keys(thread.messages).length;
        await store.save(); io.to(`thread:${thread.id}`).emit('threadMessageDeleted', { id: message.id, threadId: thread.id });
        if (parent) io.to(`channel:${thread.channelId}`).emit('messageUpdated', parent);
        res.json({ ok: true });
    });

    app.post('/api/threads/:threadId/messages/:messageId/reactions', requireUser, async (req, res) => {
        const state = store.getState(); const thread = state.threads[req.params.threadId]; const message = thread?.messages?.[req.params.messageId]; const emoji = clean(req.body.emoji, 8);
        if (!thread || !canAccessChannel(state, state.channels[thread.channelId], req.user.id) || !message) return res.status(404).json({ error: 'Message not found.' });
        if (!emoji) return res.status(400).json({ error: 'Invalid reaction.' });
        const users = message.reactions[emoji] ||= []; const index = users.indexOf(req.user.id); if (index >= 0) users.splice(index, 1); else users.push(req.user.id); if (!users.length) delete message.reactions[emoji];
        await store.save(); io.to(`thread:${thread.id}`).emit('threadMessageUpdated', message); res.json({ reactions: message.reactions });
    });

    app.post('/api/threads/:threadId/archive', requireUser, async (req, res) => {
        const state = store.getState(); const thread = state.threads[req.params.threadId];
        if (!thread || !canManage(state, state.channels[thread.channelId]?.serverId, req.user.id, 'manageMessages')) return res.status(403).json({ error: 'You do not have permission to archive this thread.' });
        thread.archived = !thread.archived; await store.save(); io.to(`channel:${thread.channelId}`).emit('threadUpdated', { threadId: thread.id, archived: thread.archived });
        res.json({ archived: thread.archived });
    });

    app.patch('/api/messages/:messageId', requireUser, async (req, res) => {
        const state = store.getState();
        const message = state.messages[req.params.messageId];
        const channel = message && state.channels[message.channelId];
        if (!message || !canAccessChannel(state, channel, req.user.id)) return res.status(404).json({ error: 'Message not found.' });
        if (message.authorId === req.user.id && !canAccessChannel(state, channel, req.user.id, 'sendMessages')) return res.status(403).json({ error: 'You do not have permission to edit messages in this channel.' });
        if (message.authorId !== req.user.id && !canManage(state, message.serverId, req.user.id, 'manageMessages')) return res.status(403).json({ error: 'You do not have permission to edit this message.' });
        const text = clean(req.body.text, 4000);
        if (!text) return res.status(400).json({ error: 'Message cannot be empty.' });
        const mentionableIds = Object.keys(state.memberships[channel.serverId] || {}).filter(memberId => canAccessChannel(state, channel, memberId));
        message.text = text; message.mentions = resolveMentions(state, text, mentionableIds); message.editedAt = new Date().toISOString();
        await store.save();
        io.to(`channel:${message.channelId}`).emit('messageUpdated', message);
        notifyMentions(io, state, message.mentions, { kind: 'channel', targetId: channel.id, messageId: message.id, authorId: req.user.id, authorName: message.authorName, channelName: channel.name });
        res.json({ message });
    });

    app.delete('/api/messages/:messageId', requireUser, async (req, res) => {
        const state = store.getState();
        const message = state.messages[req.params.messageId];
        const channel = message && state.channels[message.channelId];
        if (!message || !canAccessChannel(state, channel, req.user.id)) return res.status(404).json({ error: 'Message not found.' });
        if (message.authorId !== req.user.id && !canManage(state, message.serverId, req.user.id, 'manageMessages')) return res.status(403).json({ error: 'You do not have permission to delete this message.' });
        delete state.messages[message.id];
        if (message.threadId) {
            delete state.threads[message.threadId];
            for (const socket of io.sockets.sockets.values()) { socket.leave(`thread:${message.threadId}`); socket.data.joinedThreads?.delete(message.threadId); }
        }
        await store.save();
        io.to(`channel:${message.channelId}`).emit('messageDeleted', { id: message.id, channelId: message.channelId, threadId: message.threadId || null });
        res.json({ ok: true });
    });

    app.post('/api/messages/:messageId/reactions', requireUser, async (req, res) => {
        const state = store.getState();
        const message = state.messages[req.params.messageId];
        const emoji = clean(req.body.emoji, 8);
        if (!message || !canAccessChannel(state, state.channels[message.channelId], req.user.id)) return res.status(404).json({ error: 'Message not found.' });
        if (!emoji) return res.status(400).json({ error: 'Invalid reaction.' });
        const users = message.reactions[emoji] ||= [];
        const index = users.indexOf(req.user.id);
        if (index >= 0) users.splice(index, 1); else users.push(req.user.id);
        if (!users.length) delete message.reactions[emoji];
        await store.save();
        io.to(`channel:${message.channelId}`).emit('messageUpdated', message);
        res.json({ reactions: message.reactions });
    });

    app.post('/api/messages/:messageId/pin', requireUser, async (req, res) => {
        const state = store.getState();
        const message = state.messages[req.params.messageId];
        if (!message || !canAccessChannel(state, state.channels[message.channelId], req.user.id) || !canManage(state, message.serverId, req.user.id, 'manageMessages')) return res.status(403).json({ error: 'You do not have permission to pin messages.' });
        message.pinned = !message.pinned;
        await store.save();
        io.to(`channel:${message.channelId}`).emit('messageUpdated', message);
        res.json({ pinned: message.pinned });
    });

    app.get('/api/search', requireUser, async (req, res) => {
        const state = store.getState();
        const query = clean(req.query.q, 120).toLowerCase();
        if (query.length < 2) return res.json({ results: [] });
        const channelResults = Object.values(state.messages)
            .filter(message => canAccessChannel(state, state.channels[message.channelId], req.user.id) && String(message.text || '').toLowerCase().includes(query))
            .map(message => ({ ...message, targetKind: 'channel', targetId: message.channelId, targetName: `#${state.channels[message.channelId]?.name || 'channel'}` }));
        const accessibleDms = Object.values(state.dms).filter(dm => canAccessDm(state, dm, req.user.id));
        const dmById = new Map(accessibleDms.map(dm => [dm.id, dm]));
        const dmResults = (await directMessageMessageRepository.search(query, accessibleDms.map(dm => dm.id), 100)).map(message => {
            const dm = dmById.get(message.dmId);
            const other = state.users[dm.memberIds.find(id => id !== req.user.id)];
            return {
                ...message,
                readBy: message.readBy.map(id => safeUser(state.users[id])).filter(Boolean),
                targetKind: 'dm', targetId: dm.id,
                targetName: dm.type === 'group' || dm.memberIds.length > 2 ? (dm.name || 'Group') : (other?.displayName || other?.username || 'Direct message')
            };
        });
        const results = [...channelResults, ...dmResults]
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
            .slice(0, 100);
        res.json({ results });
    });

    app.post('/api/blocks/:userId', requireUser, async (req, res) => {
        const state = store.getState(); const otherId = req.params.userId;
        if (otherId === req.user.id || !state.users[otherId]) return res.status(404).json({ error: 'User not found.' });
        await socialRepository.block(req.user.id, otherId);
        await refreshSocialProjection();
        for (const dm of Object.values(state.dms)) if (dm.type === 'direct' && dm.memberIds.includes(req.user.id) && dm.memberIds.includes(otherId)) {
            for (const memberId of dm.memberIds) {
                for (const socket of io.sockets.sockets.values()) if (socket.data.user?.id === memberId) socket.leave(`dm:${dm.id}`);
                disconnectDmCallMember(io, dm.id, memberId);
            }
            for (const memberId of dm.memberIds) io.to(`user:${memberId}`).emit('dmCallEnded', { dmId: dm.id, reason: 'blocked' });
        }
        io.to(`user:${req.user.id}`).emit('socialChanged'); io.to(`user:${otherId}`).emit('socialChanged');
        res.json({ ok: true });
    });

    app.delete('/api/blocks/:userId', requireUser, async (req, res) => {
        await socialRepository.unblock(req.user.id, req.params.userId);
        await refreshSocialProjection();
        io.to(`user:${req.user.id}`).emit('socialChanged'); io.to(`user:${req.params.userId}`).emit('socialChanged');
        res.json({ ok: true });
    });

    app.post('/api/friends', requireUser, async (req, res) => {
        const username = clean(req.body.username, 32).toLowerCase();
        const other = await userRepository.findByUsername(username);
        if (!other) return res.status(404).json({ error: 'User not found.' });
        if (other.id === req.user.id) return res.status(404).json({ error: 'User not found.' });
        const result = await socialRepository.sendRequest(req.user.id, other.id);
        if (result === 'blocked') return res.status(403).json({ error: 'You cannot send a friend request to this user.' });
        if (result === 'friend') return res.status(409).json({ error: 'This user is already your friend.' });
        await refreshSocialProjection();
        io.to(`user:${other.id}`).emit('friendRequest', { user: safeUser(req.user) });
        res.status(201).json({ request: { user: safeUser(other) } });
    });

    app.post('/api/friends/:userId/accept', requireUser, async (req, res) => {
        const fromId = req.params.userId;
        const result = await socialRepository.acceptRequest(req.user.id, fromId);
        if (result === 'missing') return res.status(404).json({ error: 'Friend request not found.' });
        if (result === 'blocked') return res.status(403).json({ error: 'You cannot accept this user’s request.' });
        await refreshSocialProjection();
        io.to(`user:${fromId}`).emit('friendAccepted', { user: safeUser(req.user) });
        res.json({ ok: true });
    });

    app.delete('/api/friends/requests/:userId', requireUser, async (req, res) => {
        await socialRepository.rejectRequest(req.user.id, req.params.userId);
        await refreshSocialProjection();
        res.json({ ok: true });
    });

    app.delete('/api/friends/:userId', requireUser, async (req, res) => {
        await socialRepository.removeFriend(req.user.id, req.params.userId);
        await refreshSocialProjection();
        res.json({ ok: true });
    });

    app.post('/api/dms', requireUser, async (req, res) => {
        const state = store.getState();
        const requestedIds = Array.isArray(req.body.memberIds) ? req.body.memberIds : [req.body.userId];
        const memberIds = [...new Set([req.user.id, ...requestedIds.map(id => clean(id, 80)).filter(Boolean)])].sort();
        if (memberIds.length < 2 || memberIds.length > 10 || memberIds.some(id => !state.users[id])) return res.status(400).json({ error: 'A group conversation must have 2–10 members.' });
        if (memberIds.length === 2 && isBlocked(state, req.user.id, memberIds.find(id => id !== req.user.id))) return res.status(403).json({ error: 'You cannot start a direct message with this user.' });
        if (memberIds.length > 2 && memberIds.some(id => id !== req.user.id && !(state.friends[req.user.id] || []).includes(id))) return res.status(403).json({ error: 'Everyone in a group conversation must be your friend.' });
        const { dm: savedDm, isNew } = await directMessageRepository.createOrFind({
            id: makeId('dm'), memberIds, type: memberIds.length > 2 ? 'group' : 'direct',
            name: memberIds.length > 2 ? clean(req.body.name, 50) : '', createdBy: req.user.id, createdAt: new Date().toISOString()
        });
        await refreshDirectMessagesProjection();
        const dm = store.getState().dms[savedDm.id] || savedDm;
        const users = dm.memberIds.filter(id => id !== req.user.id).map(id => safeUser(state.users[id])).filter(Boolean);
        if (isNew) for (const id of dm.memberIds.filter(id => id !== req.user.id)) io.to(`user:${id}`).emit('dmCreated', { dmId: dm.id });
        res.status(isNew ? 201 : 200).json({ dm: { ...dm, isGroup: dm.type === 'group' || dm.memberIds.length > 2, users, user: users[0] || null } });
    });

    app.patch('/api/dms/:dmId', requireUser, async (req, res) => {
        const state = store.getState(); const dm = state.dms[req.params.dmId];
        if (!canAccessDm(state, dm, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
        if (dm.type !== 'group') return res.status(400).json({ error: 'Only group conversations can be renamed.' });
        const updatedDm = req.body.name === undefined ? dm : await directMessageRepository.renameGroup(dm.id, clean(req.body.name, 50));
        if (!updatedDm) return res.status(404).json({ error: 'Conversation not found.' });
        await refreshDirectMessagesProjection();
        const currentDm = store.getState().dms[dm.id] || updatedDm;
        io.to(`dm:${currentDm.id}`).emit('dmUpdated', currentDm);
        for (const id of currentDm.memberIds) io.to(`user:${id}`).emit('dmChanged', { dmId: currentDm.id });
        res.json({ dm: currentDm });
    });

    app.post('/api/dms/:dmId/members', requireUser, async (req, res) => {
        const state = store.getState(); const dm = state.dms[req.params.dmId]; const userId = clean(req.body.userId, 80);
        if (!dm || !dm.memberIds.includes(req.user.id) || dm.type !== 'group') return res.status(404).json({ error: 'Group conversation not found.' });
        if (!state.users[userId] || !(state.friends[req.user.id] || []).includes(userId)) return res.status(403).json({ error: 'You can only add friends.' });
        if (dm.memberIds.includes(userId)) return res.status(409).json({ error: 'This user is already in the conversation.' });
        if (dm.memberIds.length >= 10) return res.status(409).json({ error: 'A conversation can have at most 10 members.' });
        const added = await directMessageRepository.addMember(dm.id, userId);
        if (!added) return res.status(409).json({ error: 'This user is already in the conversation.' });
        await refreshDirectMessagesProjection();
        const updatedDm = store.getState().dms[dm.id] || dm;
        io.to(`dm:${updatedDm.id}`).emit('dmMemberAdded', { dmId: updatedDm.id, user: safeUser(state.users[userId]) });
        for (const id of updatedDm.memberIds) io.to(`user:${id}`).emit(id === userId ? 'dmCreated' : 'dmChanged', { dmId: updatedDm.id });
        res.json({ dm: updatedDm });
    });

    app.post('/api/dms/:dmId/leave', requireUser, async (req, res) => {
        const state = store.getState(); const dm = state.dms[req.params.dmId];
        if (!dm || !dm.memberIds.includes(req.user.id) || dm.type !== 'group') return res.status(404).json({ error: 'Group conversation not found.' });
        const dmId = dm.id;
        await directMessageRepository.removeMember(dmId, req.user.id);
        await refreshDirectMessagesProjection();
        const updatedDm = store.getState().dms[dmId] || { ...dm, memberIds: dm.memberIds.filter(id => id !== req.user.id) };
        disconnectDmCallMember(io, dmId, req.user.id);
        io.to(`dm:${dmId}`).emit('dmMemberLeft', { dmId, userId: req.user.id });
        for (const id of updatedDm.memberIds) io.to(`user:${id}`).emit('dmChanged', { dmId });
        for (const socket of io.sockets.sockets.values()) if (socket.data.user?.id === req.user.id) socket.leave(`dm:${dmId}`);
        res.json({ ok: true });
    });

    app.get('/api/dms/:dmId/messages', requireUser, async (req, res) => {
        const state = store.getState();
        const dm = state.dms[req.params.dmId];
        if (!canAccessDm(state, dm, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
        const messages = await directMessageMessageRepository.listPage(dm.id, {
            before: clean(req.query.before, 40), limit: req.query.limit,
            after: clean(req.query.after, 40), beforeId: clean(req.query.beforeId, 100), afterId: clean(req.query.afterId, 100)
        });
        res.json({ messages: decorateDmMessages(state, messages) });
    });

    app.get('/api/dms/:dmId/messages/:messageId/context', requireUser, async (req, res) => {
        const state = store.getState(); const dm = state.dms[req.params.dmId];
        if (!canAccessDm(state, dm, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
        const context = await directMessageMessageRepository.findContext(dm.id, req.params.messageId);
        if (!context) return res.status(404).json({ error: 'Message not found.' });
        res.json({ ...context, messages: decorateDmMessages(state, context.messages), targetId: req.params.messageId });
    });

    app.post('/api/dms/:dmId/messages', requireUser, async (req, res) => {
        const state = store.getState();
        const dm = state.dms[req.params.dmId];
        const text = clean(req.body.text, 4000);
        if (!canAccessDm(state, dm, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
        const attachment = req.body.attachmentId && await attachmentRepository.findById(clean(req.body.attachmentId, 100));
        if (!text && !attachment) return res.status(400).json({ error: 'Message cannot be empty.' });
        if (attachment && (attachment.ownerId !== req.user.id || attachment.scope !== 'dm' || attachment.targetId !== dm.id)) return res.status(403).json({ error: 'This file cannot be used in this conversation.' });
        const replied = req.body.replyTo && await directMessageMessageRepository.findById(dm.id, clean(req.body.replyTo, 80));
        const replyTo = replied ? { id: replied.id, authorName: replied.authorName, text: replied.text.slice(0, 200) } : null;
        const mentions = resolveMentions(state, text, dm.memberIds);
        const created = await directMessageMessageRepository.create({ id: makeId('dmmsg'), dmId: dm.id, authorId: req.user.id, authorName: req.user.displayName || req.user.username, text, mentions, replyTo, createdAt: new Date().toISOString(), editedAt: null }, attachment?.id || null);
        const message = decorateDmMessages(state, [created])[0];
        io.to(`dm:${dm.id}`).emit('dmMessage', message);
        for (const memberId of dm.memberIds) if (memberId !== req.user.id) io.to(`user:${memberId}`).emit('unreadMessage', { kind: 'dm', targetId: dm.id, messageId: message.id, authorId: req.user.id });
        notifyMentions(io, state, mentions, { kind: 'dm', targetId: dm.id, messageId: message.id, authorId: req.user.id, authorName: message.authorName });
        res.status(201).json({ message });
    });

    app.post('/api/dms/:dmId/attachments', requireUser, async (req, res) => {
        const state = store.getState(); const dm = state.dms[req.params.dmId];
        if (!canAccessDm(state, dm, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
        const type = clean(req.body.contentType, 100).toLowerCase();
        const name = path.basename(clean(req.body.name, 180)).replace(/[\r\n\0]/g, '') || 'attachment';
        const encoded = String(req.body.data || '');
        if (!ATTACHMENT_TYPES.has(type)) return res.status(415).json({ error: 'This file type is not supported.' });
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length > 11_200_000) return res.status(413).json({ error: 'The file is invalid or too large.' });
        const data = Buffer.from(encoded, 'base64');
        if (!data.length || data.length > 8 * 1024 * 1024) return res.status(413).json({ error: 'Maximum file size is 8 MB.' });
        const attachment = { id: makeId('file'), ownerId: req.user.id, scope: 'dm', targetId: dm.id, name, contentType: type, size: data.length, storageKey: '', createdAt: new Date().toISOString() };
        attachment.storageKey = attachment.id;
        const filePath = path.join(ATTACHMENT_DIR, attachment.storageKey);
        try {
            await fs.mkdir(ATTACHMENT_DIR, { recursive: true });
            await fs.writeFile(filePath, data, { flag: 'wx' });
            await attachmentRepository.create(attachment);
            res.status(201).json({ attachment: publicAttachment(attachment) });
        } catch (error) {
            await fs.unlink(filePath).catch(() => {});
            res.status(error.status || 500).json({ error: error.message || 'Could not save the file.' });
        }
    });

    app.patch('/api/dms/:dmId/messages/:messageId', requireUser, async (req, res) => {
        const state = store.getState(); const dm = state.dms[req.params.dmId];
        const message = await directMessageMessageRepository.findById(req.params.dmId, req.params.messageId);
        if (!canAccessDm(state, dm, req.user.id) || !message) return res.status(404).json({ error: 'Message not found.' });
        if (message.authorId !== req.user.id) return res.status(403).json({ error: 'Only the author can edit this message.' });
        const text = clean(req.body.text, 4000);
        if (!text && !message.attachment) return res.status(400).json({ error: 'Message cannot be empty.' });
        const mentions = resolveMentions(state, text, dm.memberIds);
        const updated = await directMessageMessageRepository.edit(dm.id, message.id, { text, mentions });
        if (!updated) return res.status(404).json({ error: 'Message not found.' });
        const decorated = decorateDmMessages(state, [updated])[0];
        io.to(`dm:${dm.id}`).emit('dmMessageUpdated', decorated);
        notifyMentions(io, state, decorated.mentions, { kind: 'dm', targetId: dm.id, messageId: decorated.id, authorId: req.user.id, authorName: decorated.authorName });
        res.json({ message: decorated });
    });

    app.delete('/api/dms/:dmId/messages/:messageId', requireUser, async (req, res) => {
        const state = store.getState(); const dm = state.dms[req.params.dmId];
        const message = await directMessageMessageRepository.findById(req.params.dmId, req.params.messageId);
        if (!canAccessDm(state, dm, req.user.id) || !message) return res.status(404).json({ error: 'Message not found.' });
        if (message.authorId !== req.user.id) return res.status(403).json({ error: 'Only the author can delete this message.' });
        await directMessageMessageRepository.softDelete(dm.id, message.id);
        io.to(`dm:${dm.id}`).emit('dmMessageDeleted', { id: message.id, dmId: dm.id }); res.json({ ok: true });
    });

    app.post('/api/dms/:dmId/messages/:messageId/reactions', requireUser, async (req, res) => {
        const state = store.getState(); const dm = state.dms[req.params.dmId];
        const message = await directMessageMessageRepository.findById(req.params.dmId, req.params.messageId); const emoji = clean(req.body.emoji, 8);
        if (!canAccessDm(state, dm, req.user.id) || !message) return res.status(404).json({ error: 'Message not found.' });
        if (!emoji) return res.status(400).json({ error: 'Invalid reaction.' });
        if (!await directMessageMessageRepository.toggleReaction(message.id, req.user.id, emoji)) return res.status(404).json({ error: 'Message not found.' });
        const updated = decorateDmMessages(state, [await directMessageMessageRepository.findById(dm.id, message.id)])[0];
        io.to(`dm:${dm.id}`).emit('dmMessageUpdated', updated); res.json({ reactions: updated.reactions });
    });

    app.get('/api/search/users', requireUser, async (req, res) => {
        const q = clean(req.query.q, 32).toLowerCase();
        if (q.length < 2) return res.json({ users: [] });
        const users = (await userRepository.searchByUsername(q, 21)).filter(user => user.id !== req.user.id).slice(0, 20).map(safeUser);
        res.json({ users });
    });

    io.use(createSocketAuthMiddleware(authService, parseCookies, SESSION_COOKIE));

    io.on('connection', socket => {
        const connectedUser = socket.data.user;
        onlinePresence.set(socket.data.user.id, (onlinePresence.get(socket.data.user.id) || 0) + 1);
        socket.data.user = safeUser(connectedUser);
        io.emit('presenceUpdate', { userId: socket.data.user.id, status: socket.data.user.status });
        socket.data.joinedChannels = new Set();
        socket.data.joinedThreads = new Map();
        socket.join(`user:${socket.data.user.id}`);
        const voiceMemberList = async channelId => {
            const peers = await io.in(`voice:${channelId}`).fetchSockets();
            return peers.map(peer => ({ socketId: peer.id, user: peer.data.user, muted: Boolean(peer.data.voiceMuted), deafened: Boolean(peer.data.voiceDeafened), cameraOn: Boolean(peer.data.voiceCameraOn), screenSharing: Boolean(peer.data.voiceScreenSharing) }));
        };
        const publishVoiceMembers = async (channelId, serverId) => {
            if (!channelId || !serverId) return;
            io.to(`server:${serverId}`).emit('voiceMembersChanged', { channelId, members: await voiceMemberList(channelId) });
        };
        socket.on('joinChannel', async ({ channelId } = {}, ack = () => {}) => {
            const state = store.getState();
            const channel = state.channels[channelId];
            const requiredPermission = channel?.type === 'voice' ? 'connect' : 'viewChannel';
            if (!channel || !canAccessChannel(state, channel, socket.data.user.id, requiredPermission)) return ack({ error: 'You do not have permission to join this channel.' });
            socket.data.joinedChannels.add(channel.id);
            socket.join(`channel:${channel.id}`);
            socket.join(`server:${channel.serverId}`);
            let voicePeers = [];
            if (channel.type === 'voice') {
                if (socket.data.voiceChannel && socket.data.voiceChannel !== channel.id) {
                    const previousChannelId = socket.data.voiceChannel;
                    const previousServerId = socket.data.voiceServerId;
                    socket.to(`voice:${socket.data.voiceChannel}`).emit('voicePeerLeft', { socketId: socket.id });
                    socket.leave(`voice:${socket.data.voiceChannel}`);
                    await publishVoiceMembers(previousChannelId, previousServerId);
                }
                socket.data.voiceChannel = channel.id;
                socket.data.voiceServerId = channel.serverId;
                socket.data.voiceMuted = false;
                socket.data.voiceDeafened = false;
                socket.data.voiceCameraOn = false;
                socket.data.voiceScreenSharing = false;
                socket.join(`voice:${channel.id}`);
                const peers = await io.in(`voice:${channel.id}`).fetchSockets();
                voicePeers = peers.filter(peer => peer.id !== socket.id).map(peer => ({ socketId: peer.id, user: peer.data.user, muted: Boolean(peer.data.voiceMuted), deafened: Boolean(peer.data.voiceDeafened), cameraOn: Boolean(peer.data.voiceCameraOn), screenSharing: Boolean(peer.data.voiceScreenSharing) }));
                socket.to(`voice:${channel.id}`).emit('voicePeerJoined', { socketId: socket.id, user: socket.data.user, cameraOn: false, screenSharing: false });
                await publishVoiceMembers(channel.id, channel.serverId);
            }
            ack({ ok: true, channel, voicePeers, messages: channel.type === 'text' ? listMessages(state, channel.id, '', 50) : [] });
        });
        socket.on('leaveChannel', ({ channelId } = {}) => {
            if (!channelId) return;
            const wasVoice = socket.data.voiceChannel === channelId;
            const serverId = wasVoice ? socket.data.voiceServerId : null;
            socket.leave(`channel:${channelId}`);
            socket.leave(`voice:${channelId}`);
            socket.data.joinedChannels.delete(channelId);
            for (const [threadId, joinedChannelId] of socket.data.joinedThreads) if (joinedChannelId === channelId) { socket.leave(`thread:${threadId}`); socket.data.joinedThreads.delete(threadId); }
            if (socket.data.voiceChannel === channelId) {
                socket.to(`voice:${channelId}`).emit('voicePeerLeft', { socketId: socket.id });
                delete socket.data.voiceChannel;
                delete socket.data.voiceServerId;
                delete socket.data.voiceMuted;
                delete socket.data.voiceDeafened;
                delete socket.data.voiceCameraOn;
                delete socket.data.voiceScreenSharing;
                publishVoiceMembers(channelId, serverId).catch(() => {});
            }
        });
        socket.on('voiceStatus', ({ muted, deafened, cameraOn, screenSharing } = {}) => {
            const channelId = socket.data.voiceChannel;
            if (!channelId) {
                if (!socket.data.dmCallId) return;
                socket.data.dmMuted = Boolean(muted); socket.data.dmDeafened = Boolean(deafened);
                socket.data.dmCameraOn = Boolean(cameraOn); socket.data.dmScreenSharing = Boolean(screenSharing);
                socket.to(`dmcall:${socket.data.dmCallId}`).emit('voiceStatusChanged', { socketId: socket.id, muted: socket.data.dmMuted, deafened: socket.data.dmDeafened, cameraOn: socket.data.dmCameraOn, screenSharing: socket.data.dmScreenSharing });
                return;
            }
            socket.data.voiceMuted = Boolean(muted);
            socket.data.voiceDeafened = Boolean(deafened);
            socket.data.voiceCameraOn = Boolean(cameraOn);
            socket.data.voiceScreenSharing = Boolean(screenSharing);
            publishVoiceMembers(channelId, socket.data.voiceServerId).catch(() => {});
        });
        socket.on('joinDm', async ({ dmId } = {}, ack = () => {}) => {
            try {
                const state = store.getState(); const dm = state.dms[dmId];
                if (!canAccessDm(state, dm, socket.data.user.id)) return ack({ error: 'You do not have permission to join this conversation.' });
                const messages = await directMessageMessageRepository.listPage(dm.id, { limit: 50 });
                socket.join(`dm:${dm.id}`);
                ack({ ok: true, messages: decorateDmMessages(state, messages) });
            } catch {
                ack({ error: 'Could not load conversation messages.' });
            }
        });
        socket.on('inviteDmCall', ({ dmId, video = false } = {}, ack = () => {}) => {
            const state = store.getState(); const dm = state.dms[dmId];
            if (!canAccessDm(state, dm, socket.data.user.id)) return ack({ error: 'You do not have permission to call in this conversation.' });
            for (const memberId of dm.memberIds) if (memberId !== socket.data.user.id) io.to(`user:${memberId}`).emit('dmCallInvite', { dmId, video: Boolean(video), user: socket.data.user });
            ack({ ok: true });
        });
        socket.on('joinDmCall', async ({ dmId } = {}, ack = () => {}) => {
            const state = store.getState(); const dm = state.dms[dmId];
            if (!canAccessDm(state, dm, socket.data.user.id)) return ack({ error: 'You do not have permission to call in this conversation.' });
            if (socket.data.voiceChannel) return ack({ error: 'Leave the voice channel before joining a private call.' });
            if (socket.data.dmCallId && socket.data.dmCallId !== dm.id) {
                socket.to(`dmcall:${socket.data.dmCallId}`).emit('voicePeerLeft', { socketId: socket.id });
                socket.leave(`dmcall:${socket.data.dmCallId}`);
            }
            socket.data.dmCallId = dm.id; socket.join(`dmcall:${dm.id}`);
            const peers = await io.in(`dmcall:${dm.id}`).fetchSockets();
             const voicePeers = peers.filter(peer => peer.id !== socket.id).map(peer => ({ socketId: peer.id, user: peer.data.user, cameraOn: Boolean(peer.data.dmCameraOn), screenSharing: Boolean(peer.data.dmScreenSharing) }));
             socket.to(`dmcall:${dm.id}`).emit('voicePeerJoined', { socketId: socket.id, user: socket.data.user, cameraOn: Boolean(socket.data.dmCameraOn), screenSharing: Boolean(socket.data.dmScreenSharing) });
            ack({ ok: true, voicePeers });
        });
        socket.on('leaveDmCall', ({ dmId } = {}) => {
            if (!dmId || socket.data.dmCallId !== dmId) return;
            socket.to(`dmcall:${dmId}`).emit('voicePeerLeft', { socketId: socket.id });
            socket.leave(`dmcall:${dmId}`); delete socket.data.dmCallId; delete socket.data.dmMuted; delete socket.data.dmDeafened; delete socket.data.dmCameraOn; delete socket.data.dmScreenSharing;
        });
        socket.on('declineDmCall', ({ dmId } = {}) => {
            const dm = store.getState().dms[dmId];
            if (!canAccessDm(store.getState(), dm, socket.data.user.id)) return;
            for (const memberId of dm.memberIds) if (memberId !== socket.data.user.id) io.to(`user:${memberId}`).emit('dmCallDeclined', { dmId, user: socket.data.user });
        });
        socket.on('joinThread', ({ threadId } = {}, ack = () => {}) => {
            const state = store.getState(); const thread = state.threads[threadId]; const channel = thread && state.channels[thread.channelId];
            if (!thread || !channel || !canAccessChannel(state, channel, socket.data.user.id)) return ack({ error: 'You do not have permission to join this conversation.' });
            socket.join(`thread:${thread.id}`); socket.data.joinedThreads.set(thread.id, channel.id);
            ack({ ok: true });
        });
        socket.on('leaveThread', ({ threadId } = {}) => { if (!threadId) return; socket.leave(`thread:${threadId}`); socket.data.joinedThreads.delete(threadId); });
        socket.on('leaveDm', ({ dmId } = {}) => { if (dmId) socket.leave(`dm:${dmId}`); });
        socket.on('typing', ({ channelId } = {}) => {
            const channel = store.getState().channels[channelId];
            if (socket.data.joinedChannels.has(channelId) && canAccessChannel(store.getState(), channel, socket.data.user.id, 'sendMessages')) socket.to(`channel:${channelId}`).emit('typing', { channelId, user: socket.data.user.displayName || socket.data.user.username });
        });
        socket.on('dmTyping', ({ dmId } = {}) => {
            const dm = store.getState().dms[dmId];
            if (canAccessDm(store.getState(), dm, socket.data.user.id) && socket.rooms.has(`dm:${dmId}`)) socket.to(`dm:${dmId}`).emit('dmTyping', { dmId, user: socket.data.user.displayName || socket.data.user.username });
        });
        socket.on('offer', payload => {
            const target = io.sockets.sockets.get(payload?.target);
            const sameVoice = socket.data.voiceChannel && target?.data.voiceChannel === socket.data.voiceChannel;
            const sameDmCall = socket.data.dmCallId && target?.data.dmCallId === socket.data.dmCallId;
            if (target && (sameVoice || sameDmCall)) io.to(target.id).emit('offer', { ...payload, caller: socket.id, user: socket.data.user });
        });
        socket.on('answer', payload => {
            const target = io.sockets.sockets.get(payload?.target);
            const sameVoice = socket.data.voiceChannel && target?.data.voiceChannel === socket.data.voiceChannel;
            const sameDmCall = socket.data.dmCallId && target?.data.dmCallId === socket.data.dmCallId;
            if (target && (sameVoice || sameDmCall)) io.to(target.id).emit('answer', { ...payload, caller: socket.id });
        });
        socket.on('ice-candidate', payload => {
            const target = io.sockets.sockets.get(payload?.target);
            const sameVoice = socket.data.voiceChannel && target?.data.voiceChannel === socket.data.voiceChannel;
            const sameDmCall = socket.data.dmCallId && target?.data.dmCallId === socket.data.dmCallId;
            if (target && (sameVoice || sameDmCall)) io.to(target.id).emit('ice-candidate', payload.candidate, socket.id);
        });
        socket.on('voiceMediaTrack', ({ target, trackId, source, active } = {}) => {
            if (typeof trackId !== 'string' || trackId.length > 200 || !['camera', 'screen'].includes(source)) return;
            const destination = io.sockets.sockets.get(target);
            const sameVoice = socket.data.voiceChannel && destination?.data.voiceChannel === socket.data.voiceChannel;
            const sameDmCall = socket.data.dmCallId && destination?.data.dmCallId === socket.data.dmCallId;
            if (!destination || (!sameVoice && !sameDmCall)) return;
            if (sameDmCall) { if (source === 'camera') socket.data.dmCameraOn = active !== false; if (source === 'screen') socket.data.dmScreenSharing = active !== false; }
            io.to(destination.id).emit('voiceMediaTrack', { socketId: socket.id, trackId, source, active: active !== false });
        });
        socket.on('disconnect', () => {
            if (socket.data.voiceChannel) {
                const channelId = socket.data.voiceChannel; const serverId = socket.data.voiceServerId;
                socket.to(`voice:${channelId}`).emit('voicePeerLeft', { socketId: socket.id });
                publishVoiceMembers(channelId, serverId).catch(() => {});
            }
            if (socket.data.dmCallId) socket.to(`dmcall:${socket.data.dmCallId}`).emit('voicePeerLeft', { socketId: socket.id });
            const count = (onlinePresence.get(socket.data.user.id) || 1) - 1;
            if (count > 0) onlinePresence.set(socket.data.user.id, count); else onlinePresence.delete(socket.data.user.id);
            io.emit('presenceUpdate', { userId: socket.data.user.id, status: 'offline' });
        });
    });
}

module.exports = { installPlatform, seedDefaultServer };
