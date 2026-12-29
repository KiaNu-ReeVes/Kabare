const { pool } = require('../db');

const DEFAULTS = Object.freeze({ mentionToasts: true, callToasts: true, desktopNotifications: false });

function fromRow(row) {
    if (!row) return { ...DEFAULTS };
    return {
        mentionToasts: row.mention_toasts,
        callToasts: row.call_toasts,
        desktopNotifications: row.desktop_notifications
    };
}

async function findNotifications(userId, db = pool) {
    const result = await db.query(
        `SELECT mention_toasts, call_toasts, desktop_notifications
         FROM user_settings WHERE user_id = $1`, [userId]
    );
    return fromRow(result.rows[0]);
}

async function updateNotifications(userId, patch, db = pool) {
    await db.query(
        `INSERT INTO user_settings (user_id, mention_toasts, call_toasts, desktop_notifications)
         VALUES ($1, COALESCE($2, true), COALESCE($3, true), COALESCE($4, false))
         ON CONFLICT (user_id) DO UPDATE SET
            mention_toasts = COALESCE($2, user_settings.mention_toasts),
            call_toasts = COALESCE($3, user_settings.call_toasts),
            desktop_notifications = COALESCE($4, user_settings.desktop_notifications)`,
        [userId, patch.mentionToasts ?? null, patch.callToasts ?? null, patch.desktopNotifications ?? null]
    );
    return findNotifications(userId, db);
}

module.exports = { DEFAULTS, findNotifications, updateNotifications, fromRow };
