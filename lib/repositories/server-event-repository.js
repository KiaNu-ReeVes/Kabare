const { pool, withTransaction } = require('../db');

function fromRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        serverId: row.server_id,
        name: row.name,
        description: row.description,
        location: row.location,
        startAt: row.starts_at ? new Date(row.starts_at).toISOString() : null,
        endAt: row.ends_at ? new Date(row.ends_at).toISOString() : null,
        creatorId: row.creator_id,
        attendeeIds: row.attendee_ids || [],
        createdAt: new Date(row.created_at).toISOString()
    };
}

const eventSelect = `SELECT e.id, e.server_id, e.creator_id, e.name, e.description, e.location,
                            e.starts_at, e.ends_at, e.created_at,
                            COALESCE(array_agg(r.user_id ORDER BY r.created_at, r.user_id)
                                FILTER (WHERE r.user_id IS NOT NULL), ARRAY[]::text[]) AS attendee_ids
                     FROM server_events e
                     LEFT JOIN event_rsvps r ON r.event_id = e.id`;

async function findById(id, db = pool) {
    const result = await db.query(`${eventSelect} WHERE e.id = $1 GROUP BY e.id`, [id]);
    return fromRow(result.rows[0]);
}

async function listByServer(serverId, db = pool) {
    const result = await db.query(
        `${eventSelect} WHERE e.server_id = $1 GROUP BY e.id ORDER BY e.starts_at ASC NULLS LAST, e.id`,
        [serverId]
    );
    return result.rows.map(fromRow);
}

async function create(event, db = pool) {
    const result = await db.query(
        `INSERT INTO server_events (id, server_id, creator_id, name, description, location, starts_at, ends_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING id, server_id, creator_id, name, description, location, starts_at, ends_at, created_at`,
        [event.id, event.serverId, event.creatorId, event.name, event.description, event.location,
            event.startAt, event.endAt, event.createdAt]
    );
    return fromRow({ ...result.rows[0], attendee_ids: [] });
}

async function update(id, updates, db = pool) {
    const columns = { name: 'name', description: 'description', location: 'location', startAt: 'starts_at', endAt: 'ends_at' };
    const fields = Object.keys(updates).filter(key => columns[key]);
    if (!fields.length) return findById(id, db);
    const values = [id];
    const assignments = fields.map(key => {
        values.push(updates[key]);
        return `${columns[key]} = $${values.length}`;
    });
    const result = await db.query(
        `UPDATE server_events SET ${assignments.join(', ')} WHERE id = $1 RETURNING id`, values
    );
    return result.rowCount ? findById(id, db) : null;
}

async function setAttendance(id, userId, attending) {
    return withTransaction(async client => {
        const event = await client.query('SELECT id FROM server_events WHERE id = $1 FOR UPDATE', [id]);
        if (!event.rowCount) return null;
        if (attending) {
            await client.query(
                'INSERT INTO event_rsvps (event_id, user_id) VALUES ($1,$2) ON CONFLICT (event_id,user_id) DO NOTHING',
                [id, userId]
            );
        } else {
            await client.query('DELETE FROM event_rsvps WHERE event_id = $1 AND user_id = $2', [id, userId]);
        }
        return findById(id, client);
    });
}

async function deleteById(id, db = pool) {
    const result = await db.query('DELETE FROM server_events WHERE id = $1', [id]);
    return result.rowCount > 0;
}

async function deleteByServer(serverId, db = pool) {
    const result = await db.query('DELETE FROM server_events WHERE server_id = $1', [serverId]);
    return result.rowCount;
}

module.exports = { findById, listByServer, create, update, setAttendance, deleteById, deleteByServer, fromRow };
