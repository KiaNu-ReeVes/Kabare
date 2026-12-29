const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pool } = require('../lib/db');
const platformStore = require('../lib/platform-store');
const users = require('../lib/repositories/user-repository');
const sessions = require('../lib/repositories/session-repository');
const social = require('../lib/repositories/social-repository');
const directMessages = require('../lib/repositories/direct-message-repository');
const dmMessageRepository = require('../lib/repositories/direct-message-message-repository');
const attachments = require('../lib/repositories/attachment-repository');
const { installPlatform } = require('../lib/platform');

test('direct-message API persists conversations and member changes in PostgreSQL', async () => {
    const token = crypto.randomBytes(10).toString('hex');
    const people = [0, 1, 2, 3].map(index => ({
        id: `dm_user_${index}_${token}`,
        username: `dmuser${index}_${token}`,
        email: `dmuser${index}_${token}@example.invalid`
    }));
    const sessionIds = people.map((_, index) => `session_dm_${index}_${token}`);
    let io;
    let httpServer;
    const dmIds = new Set();
    const attachmentIds = new Set();
    try {
        for (const person of people) {
            await pool.query(
                `INSERT INTO users (id, username, display_name, email, password_salt, password_hash, created_at)
                 VALUES ($1,$2,$2,$3,'test-only-salt','test-only-hash',now())`,
                [person.id, person.username, person.email]
            );
        }
        const pairs = [[people[0].id, people[1].id], [people[0].id, people[2].id], [people[0].id, people[3].id]];
        for (const [first, second] of pairs) {
            const [low, high] = [first, second].sort();
            await pool.query('INSERT INTO friendships (user_low_id, user_high_id) VALUES ($1,$2)', [low, high]);
        }
        for (let index = 0; index < people.length; index += 1) {
            await sessions.create({ id: sessionIds[index], userId: people[index].id, expiresAt: Date.now() + 60_000 });
        }
        await platformStore.load();
        const legacyDmMessages = platformStore.getState().dmMessages;
        if (Object.keys(legacyDmMessages || {}).length) {
            await dmMessageRepository.importLegacyMessages(legacyDmMessages);
            platformStore.clearLegacyDirectMessageMessages();
            await platformStore.save();
        }
        platformStore.replaceUsersProjection(await users.listIdentityProjection());
        platformStore.replaceSocialProjection(await social.loadProjection());
        platformStore.replaceDirectMessagesProjection(await directMessages.listAll());

        const express = require('express');
        const http = require('node:http');
        const { Server } = require('socket.io');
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

        const directResponse = await request(0, '/api/dms', { method: 'POST', body: JSON.stringify({ userId: people[1].id }) });
        assert.equal(directResponse.status, 201);
        const direct = (await directResponse.json()).dm;
        dmIds.add(direct.id);
        assert.deepEqual(direct.memberIds, [people[0].id, people[1].id].sort());
        assert.equal(direct.type, 'direct');
        const legacyMessageId = `dmmsg_legacy_${token}`;
        const legacyAttachmentId = `file_legacy_${token}`;
        attachmentIds.add(legacyAttachmentId);
        assert.equal(await dmMessageRepository.importLegacyAttachments({ [legacyAttachmentId]: {
            id: legacyAttachmentId, ownerId: people[0].id, scope: 'dm', targetId: direct.id,
            name: 'legacy.txt', contentType: 'text/plain', size: 12, storageKey: legacyAttachmentId,
            createdAt: new Date(Date.now() - 10_000).toISOString()
        } }), 1);
        const legacyMessage = {
            id: legacyMessageId, authorId: people[0].id, authorName: people[0].username,
            text: 'Preserved legacy message', createdAt: new Date(Date.now() - 10_000).toISOString(),
            replyTo: { id: `missing_${token}`, authorName: 'Former member', text: 'Reply snapshot retained' },
            attachment: { id: legacyAttachmentId, name: 'legacy.txt', contentType: 'text/plain', size: 12 },
            mentions: [{ userId: people[1].id, username: people[1].username }], reactions: { '👋': [people[1].id] }
        };
        assert.equal(await dmMessageRepository.importLegacyMessages({ [direct.id]: { [legacyMessageId]: legacyMessage } }), 1);
        assert.equal(await dmMessageRepository.importLegacyMessages({ [direct.id]: { [legacyMessageId]: legacyMessage } }), 0);
        assert.equal(await dmMessageRepository.importLegacyReadStates({ [people[1].id]: {
            dms: { [direct.id]: { messageId: legacyMessageId, at: legacyMessage.createdAt } }
        } }), 1);
        const preservedLegacy = await dmMessageRepository.findById(direct.id, legacyMessageId);
        assert.equal(preservedLegacy.text, legacyMessage.text);
        assert.equal(preservedLegacy.replyTo.authorName, 'Former member');
        assert.equal(preservedLegacy.replyTo.text, 'Reply snapshot retained');
        assert.equal(preservedLegacy.attachment.id, legacyAttachmentId);
        assert.equal(preservedLegacy.mentions[0].userId, people[1].id);
        assert.deepEqual(preservedLegacy.reactions['👋'], [people[1].id]);
        const sameDirect = await request(0, '/api/dms', { method: 'POST', body: JSON.stringify({ userId: people[1].id }) });
        assert.equal(sameDirect.status, 200);
        assert.equal((await sameDirect.json()).dm.id, direct.id);

        const firstMessageResponse = await request(0, `/api/dms/${direct.id}/messages`, {
            method: 'POST', body: JSON.stringify({ text: `Hello @${people[1].username}` })
        });
        assert.equal(firstMessageResponse.status, 201);
        const firstMessage = (await firstMessageResponse.json()).message;
        assert.equal(firstMessage.dmId, direct.id);
        assert.equal(firstMessage.mentions.some(mention => mention.userId === people[1].id), true);
        assert.equal(firstMessage.readBy.length, 0);
        await new Promise(resolve => setTimeout(resolve, 3));

        const fileBytes = Buffer.from('dm attachment fixture');
        const uploadResponse = await request(0, `/api/dms/${direct.id}/attachments`, {
            method: 'POST', body: JSON.stringify({ name: 'note.txt', contentType: 'text/plain', data: fileBytes.toString('base64') })
        });
        assert.equal(uploadResponse.status, 201);
        const uploaded = (await uploadResponse.json()).attachment;
        attachmentIds.add(uploaded.id);
        const secondMessageResponse = await request(0, `/api/dms/${direct.id}/messages`, {
            method: 'POST', body: JSON.stringify({ text: 'Reply with a file', replyTo: firstMessage.id, attachmentId: uploaded.id })
        });
        assert.equal(secondMessageResponse.status, 201);
        const secondMessage = (await secondMessageResponse.json()).message;
        assert.equal(secondMessage.replyTo.id, firstMessage.id);
        assert.equal(secondMessage.attachment.id, uploaded.id);

        const page = await request(1, `/api/dms/${direct.id}/messages?limit=1`);
        assert.equal(page.status, 200);
        assert.equal((await page.json()).messages[0].id, secondMessage.id);
        const context = await request(1, `/api/dms/${direct.id}/messages/${secondMessage.id}/context`);
        const contextBody = await context.json();
        assert.deepEqual(contextBody.messages.map(message => message.id), [legacyMessageId, firstMessage.id, secondMessage.id]);

        const messageSearch = await request(1, `/api/search?q=Reply+with+a+file`);
        assert.equal((await messageSearch.json()).results.some(message => message.id === secondMessage.id), true);
        const fileResponse = await request(1, `/api/attachments/${uploaded.id}`);
        assert.equal(fileResponse.status, 200);
        assert.deepEqual(Buffer.from(await fileResponse.arrayBuffer()), fileBytes);

        const editResponse = await request(0, `/api/dms/${direct.id}/messages/${firstMessage.id}`, {
            method: 'PATCH', body: JSON.stringify({ text: 'Edited message' })
        });
        assert.equal((await editResponse.json()).message.text, 'Edited message');
        const reactionResponse = await request(1, `/api/dms/${direct.id}/messages/${firstMessage.id}/reactions`, {
            method: 'POST', body: JSON.stringify({ emoji: '✨' })
        });
        assert.deepEqual((await reactionResponse.json()).reactions['✨'], [people[1].id]);

        const unreadBefore = (await request(1, '/api/bootstrap').then(response => response.json())).dms.find(dm => dm.id === direct.id).unreadCount;
        assert.equal(unreadBefore, 2);
        const markRead = await request(1, `/api/dms/${direct.id}/read`, {
            method: 'POST', body: JSON.stringify({ lastMessageId: secondMessage.id })
        });
        assert.deepEqual(await markRead.json(), { unreadCount: 0 });
        assert.equal((await dmMessageRepository.findById(direct.id, firstMessage.id)).text, 'Edited message');
        const readMessage = await dmMessageRepository.findById(direct.id, secondMessage.id);
        assert.equal(readMessage.readBy.includes(people[1].id), true);

        const deleted = await request(0, `/api/dms/${direct.id}/messages/${secondMessage.id}`, { method: 'DELETE' });
        assert.deepEqual(await deleted.json(), { ok: true });
        assert.equal(await dmMessageRepository.findById(direct.id, secondMessage.id), null);

        const groupResponse = await request(0, '/api/dms', {
            method: 'POST', body: JSON.stringify({ memberIds: [people[1].id, people[2].id], name: 'Project room' })
        });
        assert.equal(groupResponse.status, 201);
        let group = (await groupResponse.json()).dm;
        dmIds.add(group.id);
        assert.equal(group.type, 'group');
        assert.equal(group.name, 'Project room');
        assert.equal(group.memberIds.length, 3);
        const sameGroup = await request(0, '/api/dms', {
            method: 'POST', body: JSON.stringify({ memberIds: [people[2].id, people[1].id], name: 'Ignored duplicate name' })
        });
        assert.equal(sameGroup.status, 200);
        assert.equal((await sameGroup.json()).dm.id, group.id);

        const rename = await request(0, `/api/dms/${group.id}`, { method: 'PATCH', body: JSON.stringify({ name: 'Design room' }) });
        assert.equal(rename.status, 200);
        group = (await rename.json()).dm;
        assert.equal(group.name, 'Design room');
        const addMember = await request(0, `/api/dms/${group.id}/members`, { method: 'POST', body: JSON.stringify({ userId: people[3].id }) });
        assert.equal(addMember.status, 200);
        group = (await addMember.json()).dm;
        assert.equal(group.memberIds.includes(people[3].id), true);
        const leave = await request(3, `/api/dms/${group.id}/leave`, { method: 'POST', body: '{}' });
        assert.equal(leave.status, 200);
        const persistedGroup = await directMessages.findById(group.id);
        assert.equal(persistedGroup.name, 'Design room');
        assert.equal(persistedGroup.memberIds.includes(people[3].id), false);
        const bootstrap = await request(0, '/api/bootstrap');
        assert.equal((await bootstrap.json()).dms.some(dm => dm.id === group.id), true);
        await platformStore.save();
        const legacyDm = await pool.query("SELECT state #> ARRAY['dms',$1] AS value FROM platform_state WHERE id = 1", [group.id]);
        assert.equal(legacyDm.rows[0]?.value ?? null, null);
        const legacyMessages = await pool.query("SELECT state #> '{dmMessages}' AS value FROM platform_state WHERE id = 1");
        assert.equal(legacyMessages.rows[0]?.value ?? null, null);
    } finally {
        if (io) await new Promise(resolve => io.close(resolve));
        else if (httpServer?.listening) await new Promise(resolve => httpServer.close(resolve));
        for (const dmId of dmIds) await pool.query('DELETE FROM direct_messages WHERE id = $1', [dmId]);
        for (const attachmentId of attachmentIds) {
            const attachment = await attachments.findById(attachmentId);
            await pool.query('DELETE FROM attachments WHERE id = $1', [attachmentId]);
            if (attachment?.storageKey) await fs.unlink(path.join(__dirname, '..', 'data', 'uploads', attachment.storageKey)).catch(() => {});
        }
        for (const person of people) await pool.query('DELETE FROM users WHERE id = $1', [person.id]);
        await pool.end();
    }
});
