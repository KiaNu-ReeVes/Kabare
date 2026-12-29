const { pool } = require('../db');
const users = require('./user-repository');

async function create({ id, userId, expiresAt }, db = pool) {
    await db.query(
        'INSERT INTO sessions (id, user_id, expires_at) VALUES ($1,$2,$3)',
        [id, userId, expiresAt instanceof Date ? expiresAt : new Date(expiresAt)]
    );
    return { id, userId, expiresAt: new Date(expiresAt).getTime() };
}

async function findActiveWithUser(id, db = pool) {
    const result = await db.query(
        `SELECT u.id, u.username, u.display_name, u.email,
                u.status, u.about, u.avatar_color, u.avatar_attachment_id, u.created_at
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id = $1 AND s.expires_at > now()`,
        [id]
    );
    const user = users.fromRow(result.rows[0]);
    if (user) {
        delete user.passwordSalt;
        delete user.passwordHash;
    }
    return user;
}

async function revoke(id, db = pool) {
    const result = await db.query('DELETE FROM sessions WHERE id = $1', [id]);
    return result.rowCount > 0;
}

module.exports = { create, findActiveWithUser, revoke };
