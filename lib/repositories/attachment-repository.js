const { pool } = require('../db');

function fromRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        ownerId: row.owner_id,
        scope: row.scope,
        targetId: row.target_id,
        name: row.name,
        contentType: row.content_type,
        size: Number(row.size),
        storageKey: row.storage_key,
        createdAt: new Date(row.created_at).toISOString()
    };
}

async function create(attachment, db = pool) {
    const result = await db.query(
        `INSERT INTO attachments (id, owner_id, scope, target_id, name, content_type, size, storage_key, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, owner_id, scope, target_id, name, content_type, size, storage_key, created_at`,
        [attachment.id, attachment.ownerId, attachment.scope, attachment.targetId, attachment.name,
            attachment.contentType, attachment.size, attachment.storageKey, attachment.createdAt]
    );
    return fromRow(result.rows[0]);
}

async function findById(id, db = pool) {
    const result = await db.query(
        `SELECT id, owner_id, scope, target_id, name, content_type, size, storage_key, created_at
         FROM attachments WHERE id = $1`, [id]
    );
    return fromRow(result.rows[0]);
}

async function deleteById(id, db = pool) {
    const result = await db.query('DELETE FROM attachments WHERE id = $1 RETURNING id', [id]);
    return result.rowCount > 0;
}

module.exports = { create, findById, deleteById, fromRow };
