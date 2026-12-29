const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { pool } = require('../lib/db');
const events = require('../lib/repositories/server-event-repository');

test('normalized server event repository persists event fields and RSVP state', async () => {
    const token = crypto.randomBytes(10).toString('hex');
    const userIds = [`event_user_a_${token}`, `event_user_b_${token}`];
    const serverId = `event_server_${token}`;
    const eventId = `event_${token}`;
    try {
        for (const [index, id] of userIds.entries()) {
            await pool.query(
                `INSERT INTO users (id, username, display_name, email, password_salt, password_hash, created_at)
                 VALUES ($1,$2,$2,$3,'test-only-salt','test-only-hash',now())`,
                [id, `eventuser${index}_${token}`, `eventuser${index}_${token}@example.invalid`]
            );
        }
        await pool.query('INSERT INTO servers (id, name, owner_id, created_at) VALUES ($1,$2,$3,now())', [serverId, 'Test server', userIds[0]]);

        const event = await events.create({
            id: eventId, serverId, creatorId: userIds[0], name: 'Test gathering',
            description: 'Created by an isolated integration test', location: 'Test room',
            startAt: new Date(Date.now() + 60_000).toISOString(), endAt: null, createdAt: new Date().toISOString()
        });
        assert.equal(event.id, eventId);
        assert.deepEqual(event.attendeeIds, []);
        assert.equal((await events.findById(eventId)).location, 'Test room');

        const updated = await events.update(eventId, { name: 'Updated gathering', description: 'Updated details' });
        assert.equal(updated.name, 'Updated gathering');
        assert.equal(updated.description, 'Updated details');
        assert.equal((await events.listByServer(serverId)).length, 1);

        const attended = await events.setAttendance(eventId, userIds[1], true);
        assert.deepEqual(attended.attendeeIds, [userIds[1]]);
        const duplicateAttend = await events.setAttendance(eventId, userIds[1], true);
        assert.deepEqual(duplicateAttend.attendeeIds, [userIds[1]]);
        const cancelled = await events.setAttendance(eventId, userIds[1], false);
        assert.deepEqual(cancelled.attendeeIds, []);

        assert.equal(await events.deleteById(eventId), true);
        assert.equal(await events.findById(eventId), null);
        assert.equal(await events.deleteByServer(serverId), 0);

        const express = require('express');
        const http = require('node:http');
        const { Server } = require('socket.io');
        const platformStore = require('../lib/platform-store');
        const sessionRepository = require('../lib/repositories/session-repository');
        const { installPlatform } = require('../lib/platform');
        await platformStore.load();
        const state = platformStore.getState();
        state.users[userIds[0]] = {
            id: userIds[0], username: `eventuser0_${token}`, displayName: `eventuser0_${token}`,
            email: `eventuser0_${token}@example.invalid`, passwordSalt: 'test-only-salt',
            passwordHash: 'test-only-hash', status: 'online', about: '', createdAt: new Date().toISOString()
        };
        state.servers[serverId] = { id: serverId, name: 'Test server', ownerId: userIds[0], createdAt: new Date().toISOString() };
        state.memberships[serverId] = { [userIds[0]]: { userId: userIds[0], roleIds: [], joinedAt: new Date().toISOString() } };
        state.roles[serverId] = {};
        state.bans[serverId] = {};
        const sessionId = `session_event_${token}`;
        await sessionRepository.create({ id: sessionId, userId: userIds[0], expiresAt: Date.now() + 60_000 });
        const originalSave = platformStore.save;
        platformStore.save = async () => {};
        const app = express();
        app.use(express.json());
        const httpServer = http.createServer(app);
        const io = new Server(httpServer);
        installPlatform(app, io);
        try {
            await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
            const base = `http://127.0.0.1:${httpServer.address().port}`;
            const headers = { cookie: `kavare_sid=${sessionId}`, 'content-type': 'application/json' };
            const startAt = new Date(Date.now() + 120_000).toISOString();
            const createResponse = await fetch(`${base}/api/servers/${serverId}/events`, {
                method: 'POST', headers,
                body: JSON.stringify({ name: 'HTTP gathering', description: 'Route contract', location: 'Voice lounge', startAt })
            });
            assert.equal(createResponse.status, 201);
            let body = await createResponse.json();
            const createdId = body.event.id;
            assert.equal(body.event.name, 'HTTP gathering');
            assert.equal(body.event.attendeeCount, 0);
            const listResponse = await fetch(`${base}/api/servers/${serverId}/events`, { headers });
            assert.equal(listResponse.status, 200);
            assert.equal((await listResponse.json()).events.some(item => item.id === createdId), true);
            const patchResponse = await fetch(`${base}/api/events/${createdId}`, {
                method: 'PATCH', headers,
                body: JSON.stringify({ name: 'Edited gathering', description: 'Edited route contract' })
            });
            assert.equal(patchResponse.status, 200);
            body = await patchResponse.json();
            assert.equal(body.event.name, 'Edited gathering');
            assert.equal(body.event.description, 'Edited route contract');
            const rsvpResponse = await fetch(`${base}/api/events/${createdId}/rsvp`, {
                method: 'POST', headers, body: JSON.stringify({ attending: true })
            });
            assert.equal(rsvpResponse.status, 200);
            body = await rsvpResponse.json();
            assert.equal(body.event.attending, true);
            assert.equal(body.event.attendeeCount, 1);
            const deleteResponse = await fetch(`${base}/api/events/${createdId}`, { method: 'DELETE', headers });
            assert.equal(deleteResponse.status, 200);
            assert.deepEqual(await deleteResponse.json(), { ok: true });
        } finally {
            platformStore.save = originalSave;
            await new Promise(resolve => io.close(resolve));
        }
    } finally {
        await pool.query('DELETE FROM servers WHERE id = $1', [serverId]);
        for (const id of userIds) await pool.query('DELETE FROM users WHERE id = $1', [id]);
        await pool.end();
    }
});
