const { pool, withTransaction } = require('../db');

function fromRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        dmId: row.dm_id,
        authorId: row.author_id,
        authorName: row.author_name,
        text: row.text,
        createdAt: new Date(row.created_at).toISOString(),
        editedAt: row.edited_at ? new Date(row.edited_at).toISOString() : null,
        replyTo: row.reply_to_id || row.reply_author_name || row.reply_text
            ? { id: row.reply_to_id, authorName: row.reply_author_name || '', text: row.reply_text || '' }
            : null,
        attachment: row.attachment_id ? {
            id: row.attachment_id,
            name: row.attachment_name,
            contentType: row.attachment_content_type,
            size: Number(row.attachment_size)
        } : null,
        mentions: [],
        reactions: {},
        readBy: []
    };
}

const baseSelect = `
    SELECT m.id, m.dm_id, m.author_id, m.author_name, m.text, m.created_at, m.edited_at,
           m.reply_to_id, m.reply_author_name, m.reply_text,
           a.id AS attachment_id, a.name AS attachment_name,
           a.content_type AS attachment_content_type, a.size AS attachment_size
    FROM messages m
    LEFT JOIN message_attachments ma ON ma.message_id = m.id AND ma.position = 0
    LEFT JOIN attachments a ON a.id = ma.attachment_id`;

async function hydrate(messages, dmId, db = pool) {
    if (!messages.length) return messages;
    const ids = messages.map(message => message.id);
    const mentionRows = await db.query(
        `SELECT message_id, user_id, username_snapshot FROM message_mentions WHERE message_id = ANY($1::text[]) ORDER BY message_id, username_snapshot`,
        [ids]
    );
    const reactionRows = await db.query(
        `SELECT message_id, user_id, emoji FROM message_reactions WHERE message_id = ANY($1::text[]) ORDER BY message_id, emoji, created_at, user_id`,
        [ids]
    );
    const readRows = await db.query(
        `SELECT r.user_id, r.last_read_at FROM dm_read_states r
         JOIN dm_memberships member ON member.dm_id = r.dm_id AND member.user_id = r.user_id
         WHERE r.dm_id = $1`,
        [dmId]
    );
    const byId = new Map(messages.map(message => [message.id, message]));
    for (const row of mentionRows.rows) byId.get(row.message_id)?.mentions.push({ userId: row.user_id, username: row.username_snapshot });
    for (const row of reactionRows.rows) {
        const message = byId.get(row.message_id);
        if (message) (message.reactions[row.emoji] ||= []).push(row.user_id);
    }
    for (const message of messages) {
        for (const row of readRows.rows) {
            if (row.user_id !== message.authorId && row.last_read_at && new Date(row.last_read_at).getTime() >= new Date(message.createdAt).getTime()) {
                message.readBy.push(row.user_id);
            }
        }
    }
    return messages;
}

function pageSize(value, fallback = 50) {
    return Math.max(1, Math.min(Number(value) || fallback, 100));
}

async function listPage(dmId, { before = '', beforeId = '', after = '', afterId = '', limit = 50 } = {}, db = pool) {
    const values = [dmId];
    const conditions = ['m.dm_id = $1', 'm.deleted_at IS NULL'];
    if (before) {
        values.push(before);
        const timeParam = `$${values.length}`;
        if (beforeId) {
            values.push(beforeId);
            conditions.push(`(m.created_at, m.id) < (${timeParam}::timestamptz, $${values.length})`);
        } else conditions.push(`m.created_at < ${timeParam}::timestamptz`);
    }
    if (after) {
        values.push(after);
        const timeParam = `$${values.length}`;
        if (afterId) {
            values.push(afterId);
            conditions.push(`(m.created_at, m.id) > (${timeParam}::timestamptz, $${values.length})`);
        } else conditions.push(`m.created_at > ${timeParam}::timestamptz`);
    }
    const limitParam = `$${values.push(pageSize(limit))}`;
    const ascending = Boolean(after && !before);
    const result = await db.query(
        `${baseSelect} WHERE ${conditions.join(' AND ')} ORDER BY m.created_at ${ascending ? 'ASC' : 'DESC'}, m.id ${ascending ? 'ASC' : 'DESC'} LIMIT ${limitParam}`,
        values
    );
    const messages = result.rows.map(fromRow);
    if (!ascending) messages.reverse();
    return hydrate(messages, dmId, db);
}

async function findById(dmId, messageId, db = pool) {
    const result = await db.query(`${baseSelect} WHERE m.dm_id = $1 AND m.id = $2 AND m.deleted_at IS NULL`, [dmId, messageId]);
    return (await hydrate(result.rows.map(fromRow), dmId, db))[0] || null;
}

async function findContext(dmId, messageId, db = pool) {
    const targetResult = await db.query(
        'SELECT id, created_at FROM messages WHERE dm_id = $1 AND id = $2 AND deleted_at IS NULL',
        [dmId, messageId]
    );
    const target = targetResult.rows[0];
    if (!target) return null;
    const [older, newer] = await Promise.all([
        db.query(`${baseSelect} WHERE m.dm_id = $1 AND m.deleted_at IS NULL AND (m.created_at, m.id) < ($2, $3) ORDER BY m.created_at DESC, m.id DESC LIMIT 26`, [dmId, target.created_at, target.id]),
        db.query(`${baseSelect} WHERE m.dm_id = $1 AND m.deleted_at IS NULL AND (m.created_at, m.id) > ($2, $3) ORDER BY m.created_at ASC, m.id ASC LIMIT 26`, [dmId, target.created_at, target.id])
    ]);
    const olderRows = older.rows.map(fromRow);
    const newerRows = newer.rows.map(fromRow);
    const targetRows = await db.query(`${baseSelect} WHERE m.dm_id = $1 AND m.id = $2 AND m.deleted_at IS NULL`, [dmId, messageId]);
    const targetMessage = fromRow(targetRows.rows[0]);
    const messages = [...olderRows.slice(0, 25).reverse(), targetMessage, ...newerRows.slice(0, 25)];
    await hydrate(messages.filter(Boolean), dmId, db);
    return {
        messages,
        hasMoreBefore: olderRows.length > 25,
        hasMoreAfter: newerRows.length > 25
    };
}

async function create(message, attachmentId = null) {
    return withTransaction(async client => {
        const result = await client.query(
            `INSERT INTO messages (id, dm_id, author_id, author_name, text, created_at, edited_at,
                                   reply_to_id, reply_author_name, reply_text)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
            [message.id, message.dmId, message.authorId, message.authorName, message.text, message.createdAt,
                message.editedAt, message.replyTo?.id || null, message.replyTo?.authorName || null,
                message.replyTo?.text || null]
        );
        if (attachmentId) {
            await client.query('INSERT INTO message_attachments (message_id, attachment_id, position) VALUES ($1,$2,0)', [message.id, attachmentId]);
        }
        for (const mention of message.mentions || []) {
            await client.query(
                'INSERT INTO message_mentions (message_id, user_id, username_snapshot) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
                [message.id, mention.userId, mention.username]
            );
        }
        return findById(message.dmId, result.rows[0].id, client);
    });
}

async function edit(dmId, messageId, { text, mentions }) {
    return withTransaction(async client => {
        const updated = await client.query(
            `UPDATE messages SET text = $3, edited_at = now()
             WHERE dm_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
            [dmId, messageId, text]
        );
        if (!updated.rowCount) return null;
        await client.query('DELETE FROM message_mentions WHERE message_id = $1', [messageId]);
        for (const mention of mentions || []) {
            await client.query(
                'INSERT INTO message_mentions (message_id, user_id, username_snapshot) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
                [messageId, mention.userId, mention.username]
            );
        }
        return findById(dmId, messageId, client);
    });
}

async function softDelete(dmId, messageId) {
    const result = await pool.query(
        'UPDATE messages SET deleted_at = now() WHERE dm_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id',
        [dmId, messageId]
    );
    return result.rowCount > 0;
}

async function toggleReaction(messageId, userId, emoji) {
    return withTransaction(async client => {
        const message = await client.query('SELECT id FROM messages WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [messageId]);
        if (!message.rowCount) return false;
        const removed = await client.query(
            'DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3 RETURNING message_id',
            [messageId, userId, emoji]
        );
        if (!removed.rowCount) {
            await client.query(
                'INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
                [messageId, userId, emoji]
            );
        }
        return true;
    });
}

async function markRead(dmId, userId, messageId) {
    return withTransaction(async client => {
        const message = await client.query(
            'SELECT created_at FROM messages WHERE dm_id = $1 AND id = $2 AND deleted_at IS NULL',
            [dmId, messageId]
        );
        if (!message.rowCount) return null;
        const result = await client.query(
            `INSERT INTO dm_read_states (dm_id, user_id, last_read_at, last_read_message_id)
             VALUES ($1,$2,$3,$4)
             ON CONFLICT (dm_id, user_id) DO UPDATE
               SET last_read_at = EXCLUDED.last_read_at, last_read_message_id = EXCLUDED.last_read_message_id
               WHERE dm_read_states.last_read_at IS NULL OR dm_read_states.last_read_at < EXCLUDED.last_read_at
             RETURNING last_read_at`,
            [dmId, userId, message.rows[0].created_at, messageId]
        );
        return { advanced: result.rowCount > 0, at: message.rows[0].created_at };
    });
}

async function unreadCount(dmId, userId, db = pool) {
    const result = await db.query(
        `SELECT count(*)::int AS count FROM messages m
         LEFT JOIN dm_read_states r ON r.dm_id = m.dm_id AND r.user_id = $2
         WHERE m.dm_id = $1 AND m.deleted_at IS NULL
           AND m.author_id IS DISTINCT FROM $2
           AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)`,
        [dmId, userId]
    );
    return result.rows[0].count;
}

async function unreadCounts(userId, dmIds, db = pool) {
    if (!dmIds.length) return new Map();
    const result = await db.query(
        `SELECT d.id AS dm_id, count(m.id)::int AS count
         FROM direct_messages d
         LEFT JOIN dm_read_states r ON r.dm_id = d.id AND r.user_id = $1
         LEFT JOIN messages m ON m.dm_id = d.id AND m.deleted_at IS NULL
           AND m.author_id IS DISTINCT FROM $1 AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)
         WHERE d.id = ANY($2::text[]) GROUP BY d.id`,
        [userId, dmIds]
    );
    return new Map(result.rows.map(row => [row.dm_id, row.count]));
}

async function search(query, dmIds, limit = 100, db = pool) {
    if (!dmIds.length) return [];
    const result = await db.query(
        `${baseSelect} WHERE m.dm_id = ANY($1::text[]) AND m.deleted_at IS NULL AND m.text ILIKE '%' || $2 || '%'
         ORDER BY m.created_at DESC, m.id DESC LIMIT $3`,
        [dmIds, query, pageSize(limit, 100)]
    );
    const grouped = new Map();
    for (const row of result.rows) {
        if (!grouped.has(row.dm_id)) grouped.set(row.dm_id, []);
        grouped.get(row.dm_id).push(fromRow(row));
    }
    const messages = [];
    for (const [dmId, rows] of grouped) messages.push(...await hydrate(rows, dmId, db));
    return messages.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id.localeCompare(a.id));
}

async function importLegacyMessages(messagesByDm, db = pool) {
    let imported = 0;
    const messages = Object.entries(messagesByDm || {}).flatMap(([dmId, byMessage]) =>
        Object.entries(byMessage || {}).map(([id, message]) => ({ ...message, id: message?.id || id, dmId: message?.dmId || dmId }))
    )
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
    for (const message of messages) {
        if (!message?.id || !message.dmId) continue;
        const inserted = await db.query(
            `INSERT INTO messages (id, dm_id, author_id, author_name, text, created_at, edited_at,
                                   reply_to_id, reply_author_name, reply_text, deleted_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,
                     CASE WHEN $8::text IS NOT NULL AND EXISTS (SELECT 1 FROM messages parent WHERE parent.id = $8::text AND parent.dm_id = $2) THEN $8::text ELSE NULL END,
                     $9,$10,$11) ON CONFLICT (id) DO NOTHING RETURNING id`,
            [message.id, message.dmId, message.authorId || null, message.authorName || '', message.text || '',
                message.createdAt || new Date().toISOString(), message.editedAt || null, message.replyTo?.id || null,
                message.replyTo?.authorName || null, message.replyTo?.text || null, message.deletedAt || null]
        );
        if (inserted.rowCount) imported += 1;
        if (message.attachment?.id) {
            await db.query(
                `INSERT INTO message_attachments (message_id, attachment_id, position)
                 SELECT $1, a.id, 0 FROM attachments a WHERE a.id = $2 ON CONFLICT DO NOTHING`,
                [message.id, message.attachment.id]
            );
        }
        for (const mention of message.mentions || []) {
            if (!mention.userId) continue;
            await db.query(
                `INSERT INTO message_mentions (message_id, user_id, username_snapshot)
                 SELECT $1, u.id, $3 FROM users u WHERE u.id = $2 ON CONFLICT DO NOTHING`,
                [message.id, mention.userId, mention.username || '']
            );
        }
        for (const [emoji, userIds] of Object.entries(message.reactions || {})) {
            for (const userId of userIds || []) {
                await db.query(
                    `INSERT INTO message_reactions (message_id, user_id, emoji)
                     SELECT $1, u.id, $3 FROM users u WHERE u.id = $2 ON CONFLICT DO NOTHING`,
                    [message.id, userId, emoji]
                );
            }
        }
    }
    return imported;
}

async function importLegacyAttachments(attachmentsById, db = pool) {
    let imported = 0;
    for (const [id, attachment] of Object.entries(attachmentsById || {})) {
        if (attachment?.scope !== 'dm' || !attachment.targetId) continue;
        const result = await db.query(
            `INSERT INTO attachments (id, owner_id, scope, target_id, name, content_type, size, storage_key, created_at)
             VALUES ($1,$2,'dm',$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING RETURNING id`,
            [attachment.id || id, attachment.ownerId || null, attachment.targetId, attachment.name || 'attachment',
                attachment.contentType || 'application/octet-stream', Number(attachment.size) || 0,
                attachment.storageKey || attachment.id || id, attachment.createdAt || new Date().toISOString()]
        );
        imported += result.rowCount;
    }
    return imported;
}

async function importLegacyReadStates(readStatesByUser, db = pool) {
    let imported = 0;
    for (const [userId, state] of Object.entries(readStatesByUser || {})) {
        for (const [dmId, cursor] of Object.entries(state?.dms || {})) {
            if (!cursor?.at) continue;
            const result = await db.query(
                `INSERT INTO dm_read_states (dm_id, user_id, last_read_at, last_read_message_id)
                 SELECT d.id, u.id, $3::timestamptz,
                        CASE WHEN EXISTS (SELECT 1 FROM messages m WHERE m.id = $4 AND m.dm_id = d.id) THEN $4 ELSE NULL END
                 FROM direct_messages d CROSS JOIN users u WHERE d.id = $1 AND u.id = $2
                 ON CONFLICT (dm_id, user_id) DO UPDATE
                   SET last_read_at = EXCLUDED.last_read_at, last_read_message_id = EXCLUDED.last_read_message_id
                   WHERE dm_read_states.last_read_at IS NULL OR dm_read_states.last_read_at < EXCLUDED.last_read_at
                 RETURNING dm_id`,
                [dmId, userId, cursor.at, cursor.messageId || null]
            );
            imported += result.rowCount;
        }
    }
    return imported;
}

module.exports = { listPage, findById, findContext, create, edit, softDelete, toggleReaction, markRead, unreadCount, unreadCounts, search, importLegacyMessages, importLegacyAttachments, importLegacyReadStates };
