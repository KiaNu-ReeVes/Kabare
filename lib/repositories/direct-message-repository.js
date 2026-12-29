const { pool, withTransaction } = require('../db');

function fromRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        memberIds: row.member_ids || [],
        type: row.kind,
        name: row.name,
        createdBy: row.created_by,
        createdAt: new Date(row.created_at).toISOString()
    };
}

const selectProjection = `
    SELECT d.id, d.kind, d.name, d.created_by, d.created_at,
           COALESCE(array_agg(m.user_id ORDER BY m.user_id) FILTER (WHERE m.user_id IS NOT NULL), ARRAY[]::text[]) AS member_ids
    FROM direct_messages d LEFT JOIN dm_memberships m ON m.dm_id = d.id`;

async function findById(id, db = pool) {
    const result = await db.query(`${selectProjection} WHERE d.id = $1 GROUP BY d.id`, [id]);
    return fromRow(result.rows[0]);
}

async function listAll(db) {
    db ||= pool;
    const result = await db.query(`${selectProjection} GROUP BY d.id ORDER BY d.created_at, d.id`);
    return Object.fromEntries(result.rows.map(row => [row.id, fromRow(row)]));
}

async function findExisting(memberIds, kind, db) {
    if (kind === 'direct') {
        const key = memberIds.join(':');
        const result = await db.query(`${selectProjection} WHERE d.direct_key = $1 GROUP BY d.id`, [key]);
        return fromRow(result.rows[0]);
    }
    const result = await db.query(
        `${selectProjection} WHERE d.kind = 'group' GROUP BY d.id HAVING
         COALESCE(array_agg(m.user_id ORDER BY m.user_id) FILTER (WHERE m.user_id IS NOT NULL), ARRAY[]::text[]) = $1::text[]
         ORDER BY d.created_at, d.id LIMIT 1`, [memberIds]
    );
    return fromRow(result.rows[0]);
}

async function createOrFind({ id, memberIds, type, name, createdBy, createdAt }) {
    const normalizedMembers = [...new Set(memberIds)].sort();
    return withTransaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dm:${normalizedMembers.join(',')}`]);
        const existing = await findExisting(normalizedMembers, type, client);
        if (existing) return { dm: existing, isNew: false };
        const directKey = type === 'direct' ? normalizedMembers.join(':') : null;
        await client.query(
            `INSERT INTO direct_messages (id, kind, name, created_by, created_at, direct_key)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [id, type, name || '', createdBy || null, createdAt, directKey]
        );
        for (const userId of normalizedMembers) {
            await client.query('INSERT INTO dm_memberships (dm_id, user_id, joined_at) VALUES ($1,$2,$3)', [id, userId, createdAt]);
        }
        return { dm: { id, memberIds: normalizedMembers, type, name: name || '', createdBy: createdBy || null, createdAt: new Date(createdAt).toISOString() }, isNew: true };
    });
}

async function renameGroup(id, name, db = pool) {
    const result = await db.query(
        "UPDATE direct_messages SET name = $2 WHERE id = $1 AND kind = 'group' RETURNING id",
        [id, name]
    );
    return result.rowCount ? findById(id, db) : null;
}

async function addMember(dmId, userId, joinedAt = new Date(), db = pool) {
    const result = await db.query(
        'INSERT INTO dm_memberships (dm_id, user_id, joined_at) VALUES ($1,$2,$3) ON CONFLICT (dm_id,user_id) DO NOTHING',
        [dmId, userId, joinedAt]
    );
    return result.rowCount > 0;
}

async function removeMember(dmId, userId, db = pool) {
    const result = await db.query('DELETE FROM dm_memberships WHERE dm_id = $1 AND user_id = $2', [dmId, userId]);
    return result.rowCount > 0;
}

module.exports = { findById, listAll, createOrFind, renameGroup, addMember, removeMember, fromRow };
