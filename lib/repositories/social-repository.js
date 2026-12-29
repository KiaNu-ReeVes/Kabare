const { pool, withTransaction } = require('../db');

function pairLock(client, firstId, secondId) {
    const [low, high] = [firstId, secondId].sort();
    return client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [low, high]);
}

async function loadProjection(db) {
    if (!db) return withTransaction(client => loadProjection(client), { isolation: 'REPEATABLE READ', readOnly: true });
    const friendRows = await db.query('SELECT user_low_id, user_high_id FROM friendships ORDER BY user_low_id, user_high_id');
    const requestRows = await db.query('SELECT from_user_id, to_user_id, created_at FROM friend_requests ORDER BY created_at, from_user_id');
    const blockRows = await db.query('SELECT blocker_id, blocked_id FROM blocks ORDER BY blocker_id, blocked_id');
    const friends = {}; const friendRequests = {}; const blocks = {};
    for (const row of friendRows.rows) {
        friends[row.user_low_id] ||= []; friends[row.user_high_id] ||= [];
        friends[row.user_low_id].push(row.user_high_id);
        friends[row.user_high_id].push(row.user_low_id);
    }
    for (const row of requestRows.rows) {
        friendRequests[row.to_user_id] ||= [];
        friendRequests[row.to_user_id].push({ fromId: row.from_user_id, createdAt: new Date(row.created_at).toISOString() });
    }
    for (const row of blockRows.rows) {
        blocks[row.blocker_id] ||= [];
        blocks[row.blocker_id].push(row.blocked_id);
    }
    return { friends, friendRequests, blocks };
}

async function isFriend(firstId, secondId, db = pool) {
    const [low, high] = [firstId, secondId].sort();
    const result = await db.query('SELECT 1 FROM friendships WHERE user_low_id = $1 AND user_high_id = $2', [low, high]);
    return result.rowCount > 0;
}

async function isBlocked(firstId, secondId, db = pool) {
    const result = await db.query(
        'SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1',
        [firstId, secondId]
    );
    return result.rowCount > 0;
}

async function hasRequest(fromId, toId, db = pool) {
    const result = await db.query('SELECT 1 FROM friend_requests WHERE from_user_id = $1 AND to_user_id = $2', [fromId, toId]);
    return result.rowCount > 0;
}

async function sendRequest(fromId, toId, createdAt = new Date()) {
    return withTransaction(async client => {
        await pairLock(client, fromId, toId);
        if (await isBlocked(fromId, toId, client)) return 'blocked';
        if (await isFriend(fromId, toId, client)) return 'friend';
        await client.query(
            `INSERT INTO friend_requests (from_user_id, to_user_id, created_at)
             VALUES ($1,$2,$3) ON CONFLICT (from_user_id,to_user_id) DO NOTHING`,
            [fromId, toId, createdAt]
        );
        return 'pending';
    });
}

async function acceptRequest(toId, fromId) {
    return withTransaction(async client => {
        await pairLock(client, toId, fromId);
        if (await isBlocked(toId, fromId, client)) return 'blocked';
        const request = await client.query(
            'DELETE FROM friend_requests WHERE from_user_id = $1 AND to_user_id = $2 RETURNING from_user_id',
            [fromId, toId]
        );
        if (!request.rowCount) return 'missing';
        const [low, high] = [toId, fromId].sort();
        await client.query(
            'INSERT INTO friendships (user_low_id, user_high_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
            [low, high]
        );
        return 'accepted';
    });
}

async function rejectRequest(toId, fromId, db = pool) {
    await db.query('DELETE FROM friend_requests WHERE from_user_id = $1 AND to_user_id = $2', [fromId, toId]);
}

async function removeFriend(firstId, secondId) {
    return withTransaction(async client => {
        await pairLock(client, firstId, secondId);
        const [low, high] = [firstId, secondId].sort();
        await client.query('DELETE FROM friendships WHERE user_low_id = $1 AND user_high_id = $2', [low, high]);
    });
}

async function block(blockerId, blockedId) {
    return withTransaction(async client => {
        await pairLock(client, blockerId, blockedId);
        await client.query('INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [blockerId, blockedId]);
        const [low, high] = [blockerId, blockedId].sort();
        await client.query('DELETE FROM friendships WHERE user_low_id = $1 AND user_high_id = $2', [low, high]);
        await client.query(
            'DELETE FROM friend_requests WHERE (from_user_id = $1 AND to_user_id = $2) OR (from_user_id = $2 AND to_user_id = $1)',
            [blockerId, blockedId]
        );
    });
}

async function unblock(blockerId, blockedId, db = pool) {
    if (db !== pool) return db.query('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [blockerId, blockedId]);
    return withTransaction(async client => {
        await pairLock(client, blockerId, blockedId);
        await client.query('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [blockerId, blockedId]);
    });
}

module.exports = { loadProjection, isFriend, isBlocked, hasRequest, sendRequest, acceptRequest, rejectRequest, removeFriend, block, unblock };
