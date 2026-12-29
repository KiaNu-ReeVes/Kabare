const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { pool } = require('../lib/db');

const DATA_DIR = path.join(__dirname, '..', 'data');
const IMPORT_NAME = 'normalized-platform-v1';
const BACKUP_DIR = process.env.KAVARE_IMPORT_BACKUP_DIR;
const TABLES = [
    'users', 'sessions', 'servers', 'server_memberships', 'server_roles', 'role_permissions',
    'membership_roles', 'server_bans', 'channels', 'channel_permission_overrides',
    'channel_post_activity', 'direct_messages', 'dm_memberships', 'threads', 'messages',
    'message_mentions', 'message_reactions', 'attachments', 'message_attachments',
    'friendships', 'friend_requests', 'blocks', 'user_settings', 'server_notification_settings',
    'channel_notification_settings', 'channel_read_states', 'dm_read_states', 'server_events',
    'event_rsvps', 'invites', 'audit_logs'
];

function asIso(value, fallback = new Date().toISOString()) {
    if (value === null || value === undefined || value === '') return fallback;
    const date = typeof value === 'number' ? new Date(value) : new Date(value);
    return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

function obj(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function entries(value) { return Object.entries(obj(value)); }
function safeJson(value) { return JSON.stringify(value ?? {}); }

async function readJson(file, fallback) {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

async function importPlatform() {
    const [state, parsedLegacyMessages] = await Promise.all([
        readJson(path.join(DATA_DIR, 'platform.json'), {}),
        readJson(path.join(DATA_DIR, 'messages.json'), [])
    ]);
    const legacyMessages = Array.isArray(parsedLegacyMessages) ? parsedLegacyMessages : Object.values(obj(parsedLegacyMessages));
    if (!Array.isArray(legacyMessages)) throw new Error('data/messages.json must contain an array.');
    if ((await fs.stat(path.join(DATA_DIR, 'platform.json')).catch(() => null) || await fs.stat(path.join(DATA_DIR, 'messages.json')).catch(() => null)) && !BACKUP_DIR) {
        throw new Error('Set KAVARE_IMPORT_BACKUP_DIR to a completed backup directory before importing JSON data.');
    }
    if (BACKUP_DIR) {
        for (const name of ['platform.json', 'messages.json']) {
            if (await fs.stat(path.join(DATA_DIR, name)).catch(() => null) && !await fs.stat(path.join(BACKUP_DIR, name)).catch(() => null)) {
                throw new Error(`Backup is missing ${name}; refusing to import.`);
            }
        }
        if (await fs.stat(path.join(DATA_DIR, 'uploads')).catch(() => null) && !await fs.stat(path.join(BACKUP_DIR, 'uploads')).catch(() => null)) {
            throw new Error('Backup is missing uploads; refusing to import.');
        }
    }
    let verifiedUploadFiles = 0;
    for (const [id, attachment] of entries(state.attachments)) {
        const storageId = attachment.id || id;
        try { await fs.access(path.join(DATA_DIR, 'uploads', storageId)); verifiedUploadFiles += 1; }
        catch { throw new Error(`Attachment ${storageId} has no matching file in data/uploads; refusing to import.`); }
    }
    const digest = crypto.createHash('sha256')
        .update(JSON.stringify(state)).update('\0').update(JSON.stringify(legacyMessages)).digest('hex');
    const client = await pool.connect();
    const counts = Object.fromEntries(TABLES.map(table => [table, 0]));
    counts.legacy_room_messages = 0;
    counts.verified_upload_files = verifiedUploadFiles;
    const add = (table, result) => { counts[table] += result.rowCount; };

    try {
        await client.query('BEGIN');
        await client.query("SELECT pg_advisory_xact_lock(hashtext('kavare-normalized-platform-import'))");
        const existingImport = await client.query('SELECT source_sha256, counts FROM data_imports WHERE name = $1 FOR UPDATE', [IMPORT_NAME]);
        if (existingImport.rowCount) {
            if (existingImport.rows[0].source_sha256 !== digest) throw new Error('A prior import marker exists with a different source digest; refusing to overwrite imported data.');
            await client.query('COMMIT');
            console.log('Normalized platform import already completed for this exact source; no data was changed.');
            return existingImport.rows[0].counts;
        }

        for (const table of TABLES) {
            const result = await client.query(`SELECT count(*)::int AS count FROM ${table}`);
            if (result.rows[0].count !== 0) throw new Error(`Target table ${table} is not empty and has no import marker; refusing to overwrite existing data.`);
        }

        const users = obj(state.users);
        for (const [id, user] of entries(users)) {
            const result = await client.query(
                `INSERT INTO users (id, username, display_name, email, password_salt, password_hash, status, about, avatar_color, created_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                [user.id || id, user.username, user.displayName || user.username, user.email, user.passwordSalt, user.passwordHash,
                    user.status || 'online', user.about || '', user.avatarColor || null, asIso(user.createdAt)]
            );
            add('users', result);
        }

        for (const [id, session] of entries(state.sessions)) {
            add('sessions', await client.query('INSERT INTO sessions(id,user_id,expires_at) VALUES($1,$2,$3)', [id, session.userId, asIso(session.expiresAt)]));
        }

        for (const [id, server] of entries(state.servers)) {
            add('servers', await client.query(
                `INSERT INTO servers(id,name,owner_id,created_at,icon,description) VALUES($1,$2,$3,$4,$5,$6)`,
                [server.id || id, server.name, server.ownerId || null, asIso(server.createdAt), server.icon || '', server.description || '']
            ));
        }

        for (const [serverId, byUser] of entries(state.memberships)) {
            for (const [userId, membership] of entries(byUser)) {
                add('server_memberships', await client.query(
                    'INSERT INTO server_memberships(server_id,user_id,joined_at) VALUES($1,$2,$3)',
                    [serverId, membership.userId || userId, asIso(membership.joinedAt)]
                ));
            }
        }

        for (const [serverId, byRole] of entries(state.roles)) {
            for (const [roleId, role] of entries(byRole)) {
                add('server_roles', await client.query(
                    'INSERT INTO server_roles(id,server_id,name,color,position,created_at) VALUES($1,$2,$3,$4,$5,$6)',
                    [role.id || roleId, serverId, role.name, role.color || '', Number(role.position) || 0, asIso(role.createdAt)]
                ));
                for (const permission of new Set(role.permissions || [])) {
                    add('role_permissions', await client.query('INSERT INTO role_permissions(role_id,permission) VALUES($1,$2)', [role.id || roleId, permission]));
                }
            }
        }

        for (const [serverId, byUser] of entries(state.memberships)) {
            for (const [userId, membership] of entries(byUser)) {
                for (const roleId of new Set(membership.roleIds || [])) {
                    add('membership_roles', await client.query(
                        'INSERT INTO membership_roles(server_id,user_id,role_id) VALUES($1,$2,$3)', [serverId, userId, roleId]
                    ));
                }
            }
        }

        for (const [serverId, byUser] of entries(state.bans)) {
            for (const [userId, ban] of entries(byUser)) {
                const row = typeof ban === 'object' ? ban : {};
                add('server_bans', await client.query(
                    'INSERT INTO server_bans(server_id,user_id,actor_id,reason,created_at) VALUES($1,$2,$3,$4,$5)',
                    [serverId, row.userId || userId, row.actorId || row.moderatorId || null, row.reason || '', asIso(row.createdAt)]
                ));
            }
        }

        const channels = obj(state.channels);
        for (const [id, channel] of entries(channels)) {
            add('channels', await client.query(
                `INSERT INTO channels(id,server_id,category_id,name,kind,channel_type,topic,position,slow_mode_seconds,created_at)
                 VALUES($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9)`,
                [channel.id || id, channel.serverId, channel.name, channel.type, channel.channelType || '', channel.topic || '',
                    Number(channel.position) || 0, Number(channel.slowModeSeconds) || 0, asIso(channel.createdAt)]
            ));
        }
        for (const [id, channel] of entries(channels)) {
            if (channel.categoryId) await client.query('UPDATE channels SET category_id=$2 WHERE id=$1', [channel.id || id, channel.categoryId]);
            for (const [roleId, override] of entries(channel.permissionOverrides)) {
                for (const permission of new Set(override.allow || [])) add('channel_permission_overrides', await client.query(
                    "INSERT INTO channel_permission_overrides(server_id,channel_id,role_id,permission,effect) VALUES($1,$2,$3,$4,'allow')",
                    [channel.serverId, channel.id || id, roleId, permission]
                ));
                for (const permission of new Set(override.deny || [])) {
                    if ((override.allow || []).includes(permission)) continue;
                    add('channel_permission_overrides', await client.query(
                        "INSERT INTO channel_permission_overrides(server_id,channel_id,role_id,permission,effect) VALUES($1,$2,$3,$4,'deny')",
                        [channel.serverId, channel.id || id, roleId, permission]
                    ));
                }
            }
        }
        for (const [channelId, byUser] of entries(state.channelActivity)) {
            for (const [userId, lastPostAt] of entries(byUser)) add('channel_post_activity', await client.query(
                'INSERT INTO channel_post_activity(channel_id,user_id,last_post_at) VALUES($1,$2,$3)', [channelId, userId, asIso(lastPostAt)]
            ));
        }

        for (const [id, dm] of entries(state.dms)) {
            const memberIds = [...new Set(dm.memberIds || [])].sort();
            const directKey = dm.type === 'direct' && memberIds.length === 2 ? memberIds.join(':') : null;
            add('direct_messages', await client.query(
                'INSERT INTO direct_messages(id,kind,name,created_by,created_at,direct_key) VALUES($1,$2,$3,$4,$5,$6)',
                [dm.id || id, dm.type || (memberIds.length > 2 ? 'group' : 'direct'), dm.name || '', dm.createdBy || null, asIso(dm.createdAt), directKey]
            ));
            for (const userId of memberIds) add('dm_memberships', await client.query(
                'INSERT INTO dm_memberships(dm_id,user_id,joined_at) VALUES($1,$2,$3)', [dm.id || id, userId, asIso(dm.createdAt)]
            ));
        }

        const allMessages = [];
        for (const [id, message] of entries(state.messages)) allMessages.push({ ...message, id: message.id || id, _kind: 'channel' });
        for (const [threadId, thread] of entries(state.threads)) {
            for (const [id, message] of entries(thread.messages)) allMessages.push({ ...message, id: message.id || id, threadId: thread.id || threadId, _kind: 'thread' });
        }
        for (const [dmId, byMessage] of entries(state.dmMessages)) {
            for (const [id, message] of entries(byMessage)) allMessages.push({ ...message, id: message.id || id, dmId: message.dmId || dmId, _kind: 'dm' });
        }

        for (const message of allMessages.filter(item => item._kind !== 'thread')) {
            const parent = message.replyTo || null;
            add('messages', await client.query(
                `INSERT INTO messages(id,channel_id,dm_id,author_id,author_name,text,created_at,edited_at,reply_to_id,reply_author_name,reply_text,pinned)
                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [message.id, message.channelId || null, message.dmId || null, message.authorId || null, message.authorName || '', message.text || '',
                    asIso(message.createdAt), asIso(message.editedAt, null), parent?.id || null, parent?.authorName || null, parent?.text || null, Boolean(message.pinned)]
            ));
        }

        for (const [threadId, thread] of entries(state.threads)) {
            const id = thread.id || threadId;
            if (!thread.parentMessageId || !thread.channelId) throw new Error(`Thread ${id} is missing its parent message or channel.`);
            add('threads', await client.query(
                'INSERT INTO threads(id,parent_message_id,channel_id,archived,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6)',
                [id, thread.parentMessageId, thread.channelId, Boolean(thread.archived), thread.createdBy || thread.creatorId || null, asIso(thread.createdAt)]
            ));
        }

        for (const message of allMessages.filter(item => item._kind === 'thread')) {
            add('messages', await client.query(
                `INSERT INTO messages(id,thread_id,author_id,author_name,text,created_at,edited_at,reply_to_id,reply_author_name,reply_text,pinned)
                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [message.id, message.threadId, message.authorId || null, message.authorName || '', message.text || '', asIso(message.createdAt),
                    asIso(message.editedAt, null), message.replyTo?.id || null, message.replyTo?.authorName || null, message.replyTo?.text || null, Boolean(message.pinned)]
            ));
        }

        for (const message of allMessages) {
            for (const mention of message.mentions || []) {
                if (!mention.userId) continue;
                add('message_mentions', await client.query(
                    'INSERT INTO message_mentions(message_id,user_id,username_snapshot) VALUES($1,$2,$3)',
                    [message.id, mention.userId, mention.username || '']
                ));
            }
            for (const [emoji, userIds] of entries(message.reactions)) {
                for (const userId of new Set(userIds || [])) add('message_reactions', await client.query(
                    'INSERT INTO message_reactions(message_id,user_id,emoji) VALUES($1,$2,$3)', [message.id, userId, emoji]
                ));
            }
        }

        for (const [id, attachment] of entries(state.attachments)) add('attachments', await client.query(
            `INSERT INTO attachments(id,owner_id,scope,target_id,name,content_type,size,storage_key,created_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$1,$8)`,
            [attachment.id || id, attachment.ownerId || null, attachment.scope || 'unknown', attachment.targetId || null,
                attachment.name || 'attachment', attachment.contentType || 'application/octet-stream', Number(attachment.size) || 0, asIso(attachment.createdAt)]
        ));
        for (const [id, user] of entries(users)) if (user.avatarAttachmentId) {
            await client.query('UPDATE users SET avatar_attachment_id=$2 WHERE id=$1', [user.id || id, user.avatarAttachmentId]);
        }
        for (const [id, server] of entries(state.servers)) if (server.iconAttachmentId) {
            await client.query('UPDATE servers SET icon_attachment_id=$2 WHERE id=$1', [server.id || id, server.iconAttachmentId]);
        }
        for (const message of allMessages) {
            const attachmentId = message.attachment?.id || message.attachmentId;
            if (attachmentId) add('message_attachments', await client.query(
                'INSERT INTO message_attachments(message_id,attachment_id,position) VALUES($1,$2,0)', [message.id, attachmentId]
            ));
        }

        const friendshipPairs = new Set();
        for (const [userId, friends] of entries(state.friends)) for (const otherId of friends || []) {
            const [low, high] = [userId, otherId].sort();
            if (low === high) continue;
            const key = `${low}\0${high}`;
            if (friendshipPairs.has(key)) continue;
            friendshipPairs.add(key);
            add('friendships', await client.query('INSERT INTO friendships(user_low_id,user_high_id) VALUES($1,$2)', [low, high]));
        }
        for (const [toUserId, requests] of entries(state.friendRequests)) for (const request of requests || []) {
            if (!request.fromId) continue;
            add('friend_requests', await client.query(
                'INSERT INTO friend_requests(from_user_id,to_user_id,created_at) VALUES($1,$2,$3)', [request.fromId, toUserId, asIso(request.createdAt)]
            ));
        }
        for (const [blockerId, blockedIds] of entries(state.blocks)) for (const blockedId of blockedIds || []) add('blocks', await client.query(
            'INSERT INTO blocks(blocker_id,blocked_id) VALUES($1,$2)', [blockerId, blockedId]
        ));

        for (const [userId, settings] of entries(state.userSettings)) {
            const notification = obj(settings.notifications);
            add('user_settings', await client.query(
                'INSERT INTO user_settings(user_id,mention_toasts,call_toasts,desktop_notifications) VALUES($1,$2,$3,$4)',
                [userId, notification.mentionToasts !== false, notification.callToasts !== false, notification.desktopNotifications === true]
            ));
            for (const [serverId, mute] of entries(settings.serverMutes)) add('server_notification_settings', await client.query(
                'INSERT INTO server_notification_settings(server_id,user_id,muted_until) VALUES($1,$2,$3)', [serverId, userId, asIso(mute.mutedUntil)]
            ));
            for (const [channelId, mute] of entries(settings.channelMutes)) add('channel_notification_settings', await client.query(
                'INSERT INTO channel_notification_settings(channel_id,user_id,muted_until) VALUES($1,$2,$3)', [channelId, userId, asIso(mute.mutedUntil)]
            ));
        }
        for (const [userId, readState] of entries(state.readStates)) {
            for (const [channelId, cursor] of entries(readState.channels)) add('channel_read_states', await client.query(
                'INSERT INTO channel_read_states(channel_id,user_id,last_read_at,last_read_message_id) VALUES($1,$2,$3,$4)',
                [channelId, userId, asIso(cursor.at), cursor.messageId || null]
            ));
            for (const [dmId, cursor] of entries(readState.dms)) add('dm_read_states', await client.query(
                'INSERT INTO dm_read_states(dm_id,user_id,last_read_at,last_read_message_id) VALUES($1,$2,$3,$4)',
                [dmId, userId, asIso(cursor.at), cursor.messageId || null]
            ));
        }

        for (const [serverId, events] of entries(state.events)) {
            for (const event of events || []) {
                add('server_events', await client.query(
                    `INSERT INTO server_events(id,server_id,creator_id,name,description,starts_at,ends_at,location,created_at)
                     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                    [event.id, event.serverId || serverId, event.creatorId || null, event.name || '', event.description || '',
                        asIso(event.startAt, null), asIso(event.endAt, null), event.location || '', asIso(event.createdAt)]
                ));
                for (const userId of new Set(event.attendeeIds || [])) add('event_rsvps', await client.query(
                    'INSERT INTO event_rsvps(event_id,user_id) VALUES($1,$2)', [event.id, userId]
                ));
            }
        }
        for (const [code, invite] of entries(state.invites)) add('invites', await client.query(
            'INSERT INTO invites(code,server_id,creator_id,created_at,expires_at) VALUES($1,$2,$3,$4,$5)',
            [invite.code || code, invite.serverId, invite.creatorId || null, asIso(invite.createdAt), asIso(invite.expiresAt, null)]
        ));
        for (const [serverId, logs] of entries(state.auditLogs)) for (const log of logs || []) add('audit_logs', await client.query(
            `INSERT INTO audit_logs(id,server_id,actor_id,actor_name,action,target_id,target_name,reason,created_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [log.id, serverId, log.actorId || null, log.actorName || '', log.action || '', log.targetId || null, log.targetName || '', log.reason || '', asIso(log.createdAt)]
        ));

        for (const message of legacyMessages) {
            if (!message?.id || !message?.room || !message?.text) continue;
            const existing = await client.query('SELECT room,username,text,created_at FROM legacy_room_messages WHERE id=$1', [String(message.id)]);
            if (existing.rowCount) {
                const row = existing.rows[0];
                if (row.room !== String(message.room) || row.username !== String(message.username || 'User') || row.text !== String(message.text) || new Date(row.created_at).getTime() !== new Date(asIso(message.created_at)).getTime()) {
                    throw new Error(`Legacy room message ${message.id} already exists with different content; refusing to overwrite it.`);
                }
            }
            const result = await client.query(
                `INSERT INTO legacy_room_messages(id,room,username,text,created_at) VALUES($1,$2,$3,$4,$5)
                 ON CONFLICT (id) DO NOTHING`,
                [String(message.id), String(message.room), String(message.username || 'User'), String(message.text), asIso(message.created_at)]
            );
            counts.legacy_room_messages += result.rowCount;
        }

        await client.query('INSERT INTO data_imports(name,source_sha256,counts) VALUES($1,$2,$3::jsonb)', [IMPORT_NAME, digest, safeJson(counts)]);
        await client.query('COMMIT');
        console.log('Normalized platform import committed.');
        console.log(JSON.stringify(counts, null, 2));
        return counts;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

if (require.main === module) {
    importPlatform().then(() => pool.end()).catch(async error => {
        console.error('Platform import failed:', error.message);
        await pool.end();
        process.exitCode = 1;
    });
}

module.exports = { importPlatform };
