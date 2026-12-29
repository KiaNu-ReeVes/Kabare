const fs = require('fs/promises');
const path = require('path');
const { pool } = require('./db');

const LEGACY_FILE = path.join(__dirname, '..', 'data', 'messages.json');

async function loadMessages() {
    const marker = await pool.query('SELECT 1 FROM data_imports WHERE name = $1', ['legacy-room-messages-v1']);
    if (!marker.rowCount) {
        let legacy = [];
        try {
            const parsed = JSON.parse(await fs.readFile(LEGACY_FILE, 'utf8'));
            if (Array.isArray(parsed)) legacy = parsed;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const alreadyImported = await client.query('SELECT 1 FROM data_imports WHERE name = $1 FOR UPDATE', ['legacy-room-messages-v1']);
            if (!alreadyImported.rowCount) {
                for (let offset = 0; offset < legacy.length; offset += 500) {
                    const batch = legacy.slice(offset, offset + 500);
                    for (const message of batch) {
                        if (!message?.id || !message?.room || !message?.text) continue;
                        await client.query(
                            `INSERT INTO legacy_room_messages (id, room, username, text, created_at)
                             VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
                            [String(message.id), String(message.room), String(message.username || 'User'), String(message.text), message.created_at || new Date().toISOString()]
                        );
                    }
                }
                await client.query('INSERT INTO data_imports (name) VALUES ($1)', ['legacy-room-messages-v1']);
            }
            await client.query('COMMIT');
            if (legacy.length) console.log(`Imported ${legacy.length} legacy room messages into PostgreSQL.`);
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    }

    const result = await pool.query(
        'SELECT id, room, username, text, created_at FROM legacy_room_messages ORDER BY created_at ASC, id ASC'
    );
    return result.rows.map(row => ({ ...row, created_at: new Date(row.created_at).toISOString() }));
}

async function insertMessage(message) {
    await pool.query(
        `INSERT INTO legacy_room_messages (id, room, username, text, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [message.id, message.room, message.username, message.text, message.created_at]
    );
}

module.exports = { loadMessages, insertMessage };
