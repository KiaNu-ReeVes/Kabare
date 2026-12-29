const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { pool } = require('../lib/db');
const platformStore = require('../lib/platform-store');
const users = require('../lib/repositories/user-repository');
const sessions = require('../lib/repositories/session-repository');
const social = require('../lib/repositories/social-repository');
const { installPlatform } = require('../lib/platform');

test('social API persists friendships, requests, and blocks in PostgreSQL', async () => {
    const token = crypto.randomBytes(10).toString('hex');
    const people = [0, 1, 2].map(index => ({
        id: `social_user_${index}_${token}`,
        username: `socialuser${index}_${token}`,
        email: `socialuser${index}_${token}@example.invalid`
    }));
    const sessionIds = people.map((_, index) => `session_social_${index}_${token}`);
    const express = require('express');
    const http = require('node:http');
    const { Server } = require('socket.io');
    let io;
    let httpServer;
    try {
        for (const person of people) {
            await pool.query(
                `INSERT INTO users (id, username, display_name, email, password_salt, password_hash, created_at)
                 VALUES ($1,$2,$2,$3,'test-only-salt','test-only-hash',now())`,
                [person.id, person.username, person.email]
            );
        }
        for (let index = 0; index < people.length; index += 1) {
            await sessions.create({ id: sessionIds[index], userId: people[index].id, expiresAt: Date.now() + 60_000 });
        }
        await platformStore.load();
        platformStore.replaceUsersProjection(await users.listIdentityProjection());
        platformStore.replaceSocialProjection(await social.loadProjection());

        const app = express();
        app.use(express.json());
        httpServer = http.createServer(app);
        io = new Server(httpServer);
        installPlatform(app, io);
        await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${httpServer.address().port}`;
        const request = (index, route, options = {}) => fetch(`${base}${route}`, {
            ...options,
            headers: {
                cookie: `kavare_sid=${sessionIds[index]}`,
                ...(options.body ? { 'content-type': 'application/json' } : {}),
                ...(options.headers || {})
            }
        });

        const send = () => request(0, '/api/friends', { method: 'POST', body: JSON.stringify({ username: people[1].username }) });
        const sent = await send();
        assert.equal(sent.status, 201);
        assert.equal((await sent.json()).request.user.id, people[1].id);
        assert.equal((await send()).status, 201);
        const requestCount = await pool.query(
            'SELECT count(*)::int AS count FROM friend_requests WHERE from_user_id = $1 AND to_user_id = $2',
            [people[0].id, people[1].id]
        );
        assert.equal(requestCount.rows[0].count, 1);

        const beforeAccept = await request(1, '/api/bootstrap');
        assert.equal((await beforeAccept.json()).requests.some(item => item.user.id === people[0].id), true);
        const accepted = await request(1, `/api/friends/${people[0].id}/accept`, { method: 'POST', body: '{}' });
        assert.equal(accepted.status, 200);
        assert.deepEqual(await accepted.json(), { ok: true });
        const afterAccept = await request(0, '/api/bootstrap');
        assert.equal((await afterAccept.json()).friends.some(user => user.id === people[1].id), true);
        assert.equal(await social.isFriend(people[0].id, people[1].id), true);

        const secondRequest = await request(0, '/api/friends', { method: 'POST', body: JSON.stringify({ username: people[2].username }) });
        assert.equal(secondRequest.status, 201);
        const rejected = await request(2, `/api/friends/requests/${people[0].id}`, { method: 'DELETE' });
        assert.equal(rejected.status, 200);
        assert.equal(await social.hasRequest(people[0].id, people[2].id), false);

        const blocked = await request(0, `/api/blocks/${people[1].id}`, { method: 'POST', body: '{}' });
        assert.equal(blocked.status, 200);
        assert.equal(await social.isBlocked(people[0].id, people[1].id), true);
        assert.equal(await social.isFriend(people[0].id, people[1].id), false);
        const blockedDm = await request(0, '/api/dms', { method: 'POST', body: JSON.stringify({ userId: people[1].id }) });
        assert.equal(blockedDm.status, 403);
        const blockedView = await request(0, '/api/bootstrap');
        assert.equal((await blockedView.json()).blockedUsers.some(user => user.id === people[1].id), true);

        const unblocked = await request(0, `/api/blocks/${people[1].id}`, { method: 'DELETE' });
        assert.equal(unblocked.status, 200);
        assert.equal(await social.isBlocked(people[0].id, people[1].id), false);
        const dm = await request(0, '/api/dms', { method: 'POST', body: JSON.stringify({ userId: people[1].id }) });
        assert.equal(dm.status, 201);
    } finally {
        if (io) await new Promise(resolve => io.close(resolve));
        else if (httpServer?.listening) await new Promise(resolve => httpServer.close(resolve));
        for (const person of people) await pool.query('DELETE FROM users WHERE id = $1', [person.id]);
        await pool.end();
    }
});
