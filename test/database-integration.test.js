const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { pool, withTransaction } = require('../lib/db');
const legacyRoomMessages = require('../lib/repositories/legacy-room-message-repository');

const prefix = `dbtest_${crypto.randomBytes(8).toString('hex')}`;

test.after(async () => { await pool.end(); });

test('normalized migration and import marker are present', async () => {
    const migrations = await pool.query('SELECT name FROM schema_migrations ORDER BY name');
    assert.deepEqual(migrations.rows.map(row => row.name), ['001_initial_storage.sql', '002_normalized_platform.sql']);
    const marker = await pool.query("SELECT source_sha256, counts FROM data_imports WHERE name='normalized-platform-v1'");
    assert.equal(marker.rowCount, 1);
    assert.match(marker.rows[0].source_sha256, /^[a-f0-9]{64}$/);
    assert.equal(Number(marker.rows[0].counts.users), 1);
});

test('legacy room repository returns indexed cursor pages in chronological order', async () => {
    const room = `${prefix}_room`;
    const ids = [`${prefix}_1`, `${prefix}_2`, `${prefix}_3`];
    const start = Date.now() - 10_000;
    try {
        for (let i = 0; i < ids.length; i += 1) {
            await legacyRoomMessages.insert({
                id: ids[i], room, username: 'Integration test', text: `message ${i + 1}`,
                created_at: new Date(start + i * 1000).toISOString()
            });
        }
        const recent = await legacyRoomMessages.listPage(room, { limit: 2 });
        assert.deepEqual(recent.messages.map(message => message.id), [ids[1], ids[2]]);
        assert.equal(recent.hasMore, true);
        const older = await legacyRoomMessages.listPage(room, {
            limit: 2,
            beforeCreatedAt: recent.messages[0].created_at,
            beforeId: recent.messages[0].id
        });
        assert.deepEqual(older.messages.map(message => message.id), [ids[0]]);
        assert.equal(older.hasMore, false);
    } finally {
        await pool.query('DELETE FROM legacy_room_messages WHERE id = ANY($1::text[])', [ids]);
    }
});

test('transaction helper rolls back a failed write', async () => {
    const id = `${prefix}_rollback`;
    await assert.rejects(withTransaction(async client => {
        await client.query(
            'INSERT INTO legacy_room_messages(id,room,username,text,created_at) VALUES($1,$2,$3,$4,now())',
            [id, `${prefix}_room`, 'Integration test', 'must roll back']
        );
        throw new Error('forced rollback');
    }), /forced rollback/);
    const result = await pool.query('SELECT 1 FROM legacy_room_messages WHERE id=$1', [id]);
    assert.equal(result.rowCount, 0);
});
