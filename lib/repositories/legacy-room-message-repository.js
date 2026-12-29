const { pool } = require('../db');

const MAX_PAGE_SIZE = 50;

function normalize(row) {
    return { ...row, created_at: new Date(row.created_at).toISOString() };
}

async function listPage(room, { beforeCreatedAt = null, beforeId = null, limit = 25 } = {}) {
    const pageSize = Math.max(1, Math.min(Number(limit) || 25, MAX_PAGE_SIZE));
    const params = [room];
    let cursor = '';
    if (beforeCreatedAt) {
        params.push(beforeCreatedAt);
        if (beforeId) {
            params.push(beforeId);
            cursor = 'AND (created_at, id) < ($2::timestamptz, $3::text)';
        } else {
            cursor = 'AND created_at < $2::timestamptz';
        }
    }
    params.push(pageSize + 1);
    const limitParam = `$${params.length}`;
    const result = await pool.query(
        `SELECT id, room, username, text, created_at
         FROM legacy_room_messages
         WHERE room = $1 ${cursor}
         ORDER BY created_at DESC, id DESC
         LIMIT ${limitParam}`,
        params
    );
    const hasMore = result.rows.length > pageSize;
    const messages = result.rows.slice(0, pageSize).reverse().map(normalize);
    return { messages, hasMore };
}

async function insert(message) {
    const result = await pool.query(
        `INSERT INTO legacy_room_messages (id, room, username, text, created_at)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, room, username, text, created_at`,
        [message.id, message.room, message.username, message.text, message.created_at]
    );
    return normalize(result.rows[0]);
}

module.exports = { listPage, insert };
