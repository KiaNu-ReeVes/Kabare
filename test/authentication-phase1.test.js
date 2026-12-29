const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { pool } = require('../lib/db');
const auth = require('../lib/services/auth-service');
const users = require('../lib/repositories/user-repository');
const sessions = require('../lib/repositories/session-repository');
const { createSessionMiddleware } = require('../lib/http/session-middleware');
const { createSocketAuthMiddleware } = require('../lib/realtime/socket-auth');

const scrypt = promisify(crypto.scrypt);
const parseCookies = header => Object.fromEntries(String(header || '').split(';').map(part => {
    const index = part.indexOf('=');
    return index < 0 ? ['', ''] : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
}).filter(([key]) => key));

test('phase 1 PostgreSQL authentication boundaries', async t => {
    const createdUserIds = new Set();
    const unique = crypto.randomBytes(8).toString('hex');
    const username = `auth_${unique}`;
    const email = `auth_${unique}@example.invalid`;
    let registered;
    try {
        await t.test('registration persists user and session; duplicate account checks remain distinct', async () => {
            registered = await auth.register({ username, email, password: 'phase1-test-password' });
            createdUserIds.add(registered.user.id);
            assert.equal(registered.user.username, username);
            assert.equal(await auth.validateSession(registered.sessionId).then(Boolean), true);
            const persistedSession = await pool.query('SELECT user_id, expires_at > now() AS active FROM sessions WHERE id = $1', [registered.sessionId]);
            assert.equal(persistedSession.rows[0].user_id, registered.user.id);
            assert.equal(persistedSession.rows[0].active, true);
            await assert.rejects(auth.register({ username: `different_${unique}`, email, password: 'phase1-test-password' }), { status: 409, message: 'This email is already registered.' });
            await assert.rejects(auth.register({ username: username.toUpperCase(), email: `other_${unique}@example.invalid`, password: 'phase1-test-password' }), { status: 409, message: 'This username is already taken.' });
        });

        await t.test('login accepts username or email and rejects incorrect credentials', async () => {
            const byUsername = await auth.login({ identifier: username, password: 'phase1-test-password' });
            const byEmail = await auth.login({ identifier: email, password: 'phase1-test-password' });
            assert.equal(byUsername.user.id, registered.user.id);
            assert.equal(byEmail.user.id, registered.user.id);
            assert.notEqual(byUsername.sessionId, byEmail.sessionId);
            await assert.rejects(auth.login({ identifier: username, password: 'incorrect-password' }), { status: 401 });
            await assert.rejects(auth.login({ identifier: `missing_${unique}`, password: 'incorrect-password' }), { status: 401 });
        });

        await t.test('HTTP session middleware resolves a valid cookie and leaves anonymous requests unauthenticated', async () => {
            const middleware = createSessionMiddleware(auth, parseCookies, 'kavare_sid');
            const run = headers => new Promise((resolve, reject) => {
                const req = { headers };
                middleware(req, {}, error => error ? reject(error) : resolve(req));
            });
            const authenticated = await run({ cookie: `other=x; kavare_sid=${encodeURIComponent(registered.sessionId)}` });
            assert.equal(authenticated.currentUser.id, registered.user.id);
            assert.equal(authenticated.user.id, registered.user.id);
            const anonymous = await run({ cookie: '' });
            assert.equal(anonymous.currentUser, null);
        });

        await t.test('HTTP login, current-user, and logout endpoints preserve the cookie and response contract', async () => {
            const express = require('express');
            const http = require('node:http');
            const { Server } = require('socket.io');
            const platformStore = require('../lib/platform-store');
            const { installPlatform } = require('../lib/platform');
            const fs = require('node:fs/promises');
            const path = require('node:path');
            let avatarStorageKey;
            await platformStore.load();
            platformStore.replaceUsersProjection(await users.listIdentityProjection());
            const app = express();
            app.use(express.json());
            const server = http.createServer(app);
            const io = new Server(server);
            installPlatform(app, io);
            try {
                await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
                const base = `http://127.0.0.1:${server.address().port}`;
                const registrationStoreHooks = {
                    recordRegisteredUser: platformStore.recordRegisteredUser,
                    save: platformStore.save
                };
                platformStore.recordRegisteredUser = () => {};
                platformStore.save = async () => {};
                try {
                    const routeUsername = `route_${unique}`;
                    const routeEmail = `route_${unique}@example.invalid`;
                    const registerResponse = await fetch(`${base}/api/auth/register`, {
                        method: 'POST', headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ username: routeUsername, email: routeEmail, password: 'phase1-test-password' })
                    });
                    assert.equal(registerResponse.status, 201);
                    const registerBody = await registerResponse.json();
                    assert.equal(registerBody.user.username, routeUsername);
                    assert.equal(Object.hasOwn(registerBody.user, 'passwordHash'), false);
                    createdUserIds.add(registerBody.user.id);
                    const registerCookie = registerResponse.headers.get('set-cookie');
                    assert.match(registerCookie, /^kavare_sid=/);
                    assert.match(registerCookie, /HttpOnly/i);
                    assert.match(registerCookie, /SameSite=Lax/i);
                } finally {
                    platformStore.recordRegisteredUser = registrationStoreHooks.recordRegisteredUser;
                    platformStore.save = registrationStoreHooks.save;
                }
                const loginResponse = await fetch(`${base}/api/auth/login`, {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ identifier: email, password: 'phase1-test-password' })
                });
                assert.equal(loginResponse.status, 200);
                const loginBody = await loginResponse.json();
                assert.equal(loginBody.user.id, registered.user.id);
                assert.equal(Object.hasOwn(loginBody.user, 'passwordHash'), false);
                const setCookie = loginResponse.headers.get('set-cookie');
                assert.match(setCookie, /^kavare_sid=/);
                assert.match(setCookie, /HttpOnly/i);
                assert.match(setCookie, /SameSite=Lax/i);
                assert.match(setCookie, /Path=\//i);
                const cookie = setCookie.split(';')[0];
                const meResponse = await fetch(`${base}/api/me`, { headers: { cookie } });
                assert.equal(meResponse.status, 200);
                const currentUser = (await meResponse.json()).user;
                assert.equal(currentUser.id, registered.user.id);
                assert.equal(Object.hasOwn(currentUser, 'passwordHash'), false);
                const preferencesResponse = await fetch(`${base}/api/me`, {
                    method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
                    body: JSON.stringify({ settings: { notifications: { mentionToasts: false, callToasts: true, desktopNotifications: true } } })
                });
                assert.equal(preferencesResponse.status, 200);
                const preferencesBody = await preferencesResponse.json();
                assert.deepEqual(preferencesBody.settings.notifications, { mentionToasts: false, callToasts: true, desktopNotifications: true });
                const bootstrapResponse = await fetch(`${base}/api/bootstrap`, { headers: { cookie } });
                assert.equal(bootstrapResponse.status, 200);
                assert.deepEqual((await bootstrapResponse.json()).settings.notifications, preferencesBody.settings.notifications);
                const persistedPreferences = await pool.query('SELECT mention_toasts, call_toasts, desktop_notifications FROM user_settings WHERE user_id = $1', [registered.user.id]);
                assert.deepEqual(persistedPreferences.rows[0], { mention_toasts: false, call_toasts: true, desktop_notifications: true });
                const legacyPreferences = await pool.query("SELECT state #> ARRAY['userSettings',$1,'notifications'] AS value FROM platform_state WHERE id = 1", [registered.user.id]);
                assert.equal(legacyPreferences.rows[0]?.value ?? null, null);
                const avatarBytes = Buffer.from('phase1-avatar-fixture');
                const avatarResponse = await fetch(`${base}/api/me/avatar`, {
                    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
                    body: JSON.stringify({ contentType: 'image/png', name: 'avatar.png', data: avatarBytes.toString('base64') })
                });
                assert.equal(avatarResponse.status, 200);
                const avatarUser = (await avatarResponse.json()).user;
                assert.match(avatarUser.avatarUrl, /^\/api\/avatars\//);
                const avatarRecord = await pool.query('SELECT id, storage_key FROM attachments WHERE owner_id = $1 AND scope = $2', [registered.user.id, 'avatar']);
                assert.equal(avatarRecord.rowCount, 1);
                avatarStorageKey = avatarRecord.rows[0].storage_key;
                const avatarFetch = await fetch(`${base}${avatarUser.avatarUrl}`, { headers: { cookie } });
                assert.equal(avatarFetch.status, 200);
                assert.deepEqual(Buffer.from(await avatarFetch.arrayBuffer()), avatarBytes);
                const logoutResponse = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie } });
                assert.equal(logoutResponse.status, 200);
                assert.deepEqual(await logoutResponse.json(), { ok: true });
                assert.match(logoutResponse.headers.get('set-cookie'), /kavare_sid=;/);
                const afterLogout = await fetch(`${base}/api/me`, { headers: { cookie } });
                assert.equal((await afterLogout.json()).user, null);
            } finally {
                await new Promise(resolve => io.close(resolve));
                if (avatarStorageKey) {
                    await pool.query('DELETE FROM attachments WHERE storage_key = $1', [avatarStorageKey]);
                    await fs.unlink(path.join(__dirname, '..', 'data', 'uploads', avatarStorageKey)).catch(() => {});
                }
            }
        });

        await t.test('socket middleware authenticates only active persisted sessions', async () => {
            const middleware = createSocketAuthMiddleware(auth, parseCookies, 'kavare_sid');
            const authenticate = cookie => new Promise((resolve, reject) => {
                const socket = { handshake: { headers: { cookie } }, data: {} };
                middleware(socket, error => error ? reject(error) : resolve(socket));
            });
            const socket = await authenticate(`kavare_sid=${registered.sessionId}`);
            assert.equal(socket.data.user.id, registered.user.id);
            assert.equal(socket.data.sessionId, registered.sessionId);
            assert.equal(Object.hasOwn(socket.data.user, 'passwordHash'), false);
            assert.equal(Object.hasOwn(socket.data.user, 'passwordSalt'), false);
            const anonymous = await authenticate('');
            assert.equal(anonymous.data.user, undefined);
            const invalid = await authenticate('kavare_sid=missing-session');
            assert.equal(invalid.data.user, undefined);
        });

        await t.test('expired and revoked sessions cannot validate or authenticate a socket', async () => {
            const expiredId = `session_test_${crypto.randomBytes(9).toString('hex')}`;
            await sessions.create({ id: expiredId, userId: registered.user.id, expiresAt: Date.now() - 1000 });
            assert.equal(await auth.validateSession(expiredId), null);
            const middleware = createSocketAuthMiddleware(auth, parseCookies, 'kavare_sid');
            const socket = { handshake: { headers: { cookie: `kavare_sid=${expiredId}` } }, data: {} };
            await new Promise((resolve, reject) => middleware(socket, error => error ? reject(error) : resolve()));
            assert.equal(socket.data.user, undefined);
            assert.equal(await auth.logout(registered.sessionId), true);
            assert.equal(await auth.validateSession(registered.sessionId), null);
            assert.equal(await auth.logout(registered.sessionId), false);
        });

        await t.test('concurrent logins persist independent sessions and concurrent revocation is safe', async () => {
            const loggedIn = await Promise.all(Array.from({ length: 6 }, () => auth.login({ identifier: email, password: 'phase1-test-password' })));
            const ids = loggedIn.map(item => item.sessionId);
            assert.equal(new Set(ids).size, ids.length);
            assert.deepEqual((await Promise.all(ids.map(id => auth.validateSession(id)))).map(Boolean), ids.map(() => true));
            const revoked = await Promise.all(ids.map(id => auth.logout(id)));
            assert.deepEqual(revoked, ids.map(() => true));
            assert.deepEqual((await Promise.all(ids.map(id => auth.validateSession(id)))).map(Boolean), ids.map(() => false));
        });

        await t.test('simultaneous duplicate registrations create exactly one account', async () => {
            const parallelName = `race_${unique}`;
            const parallelEmail = `race_${unique}@example.invalid`;
            const results = await Promise.allSettled([
                auth.register({ username: parallelName, email: parallelEmail, password: 'phase1-test-password' }),
                auth.register({ username: parallelName, email: parallelEmail, password: 'phase1-test-password' })
            ]);
            const successes = results.filter(result => result.status === 'fulfilled');
            const failures = results.filter(result => result.status === 'rejected');
            assert.equal(successes.length, 1);
            assert.equal(failures.length, 1);
            assert.equal(failures[0].reason.status, 409);
            createdUserIds.add(successes[0].value.user.id);
            const count = await pool.query('SELECT count(*)::int AS count FROM users WHERE username_key = lower($1)', [parallelName]);
            assert.equal(count.rows[0].count, 1);
        });
    } finally {
        for (const id of createdUserIds) await pool.query('DELETE FROM users WHERE id = $1', [id]);
        await pool.end();
    }
});
