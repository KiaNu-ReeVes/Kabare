const { pool } = require('../db');

function fromRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        username: row.username,
        displayName: row.display_name,
        email: row.email,
        passwordSalt: row.password_salt,
        passwordHash: row.password_hash,
        status: row.status,
        about: row.about,
        avatarColor: row.avatar_color || undefined,
        avatarAttachmentId: row.avatar_attachment_id || undefined,
        createdAt: new Date(row.created_at).toISOString()
    };
}

const columns = `id, username, display_name, email, password_salt, password_hash,
                 status, about, avatar_color, avatar_attachment_id, created_at`;

async function findById(id, db = pool) {
    const result = await db.query(`SELECT ${columns} FROM users WHERE id = $1`, [id]);
    return fromRow(result.rows[0]);
}

async function findByLogin(identifier, db = pool) {
    const result = await db.query(
        `SELECT ${columns} FROM users WHERE username_key = lower($1) OR email_key = lower($1)
         ORDER BY CASE WHEN email_key = lower($1) THEN 0 ELSE 1 END LIMIT 1`,
        [identifier]
    );
    return fromRow(result.rows[0]);
}

async function findByUsername(username, db = pool) {
    const result = await db.query(`SELECT ${columns} FROM users WHERE username_key = lower($1)`, [username]);
    return fromRow(result.rows[0]);
}

async function listIdentityProjection(db = pool) {
    const result = await db.query(`SELECT ${columns} FROM users ORDER BY id`);
    return result.rows.map(fromRow);
}

async function create(user, db = pool) {
    const result = await db.query(
        `INSERT INTO users (id, username, display_name, email, password_salt, password_hash,
                            status, about, avatar_color, avatar_attachment_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING ${columns}`,
        [user.id, user.username, user.displayName, user.email, user.passwordSalt, user.passwordHash,
            user.status, user.about || '', user.avatarColor || null, user.avatarAttachmentId || null, user.createdAt]
    );
    return fromRow(result.rows[0]);
}

async function updateProfile(id, updates, db = pool) {
    const allowed = {
        displayName: 'display_name',
        about: 'about',
        status: 'status',
        avatarColor: 'avatar_color',
        avatarAttachmentId: 'avatar_attachment_id'
    };
    const fields = Object.keys(updates).filter(key => allowed[key]);
    if (!fields.length) return findById(id, db);
    const values = [id];
    const assignments = fields.map(key => {
        values.push(updates[key] ?? null);
        return `${allowed[key]} = $${values.length}`;
    });
    const result = await db.query(
        `UPDATE users SET ${assignments.join(', ')} WHERE id = $1 RETURNING ${columns}`,
        values
    );
    return fromRow(result.rows[0]);
}

async function searchByUsername(query, limit = 20, db = pool) {
    const result = await db.query(
        `SELECT ${columns} FROM users
         WHERE username_key LIKE '%' || lower($1) || '%'
         ORDER BY username_key, id LIMIT $2`,
        [query, Math.max(1, Math.min(Number(limit) || 20, 50))]
    );
    return result.rows.map(fromRow);
}

module.exports = { findById, findByLogin, findByUsername, listIdentityProjection, create, updateProfile, searchByUsername, fromRow };
