const crypto = require('crypto');
const { promisify } = require('util');
const { withTransaction } = require('../db');
const users = require('../repositories/user-repository');
const sessions = require('../repositories/session-repository');

const scrypt = promisify(crypto.scrypt);
const SESSION_AGE = 1000 * 60 * 60 * 24 * 30;

function makeId(prefix) {
    return `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;
}

function validationError(message) {
    return Object.assign(new Error(message), { status: 400 });
}

function accountConflict(error) {
    if (error.code !== '23505') return null;
    if (error.constraint === 'users_email_key_unique') return 'This email is already registered.';
    if (error.constraint === 'users_username_key_unique') return 'This username is already taken.';
    return null;
}

async function register({ username, email, password }) {
    username = String(username ?? '').trim().slice(0, 32);
    email = String(email ?? '').trim().slice(0, 254).toLowerCase();
    password = String(password ?? '');
    if (!/^[\p{L}\p{N}_.-]{2,32}$/u.test(username)) throw validationError('Username must be 2–32 characters.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw validationError('Enter a valid email address.');
    if (password.length < 8 || password.length > 200) throw validationError('Password must be at least 8 characters.');

    const passwordSalt = crypto.randomBytes(16).toString('hex');
    const passwordHash = (await scrypt(password, passwordSalt, 64)).toString('hex');
    const user = {
        id: makeId('user'), username, displayName: username, email, passwordSalt, passwordHash,
        status: 'online', about: '', createdAt: new Date().toISOString()
    };
    const session = { id: makeId('session'), userId: user.id, expiresAt: Date.now() + SESSION_AGE };
    try {
        const created = await withTransaction(async client => {
            const persisted = await users.create(user, client);
            await sessions.create(session, client);
            return { user: persisted, sessionId: session.id };
        });
        return created;
    } catch (error) {
        const message = accountConflict(error);
        if (message) throw Object.assign(new Error(message), { status: 409 });
        throw error;
    }
}

async function login({ identifier, password }) {
    identifier = String(identifier ?? '').trim().slice(0, 254).toLowerCase();
    password = String(password ?? '');
    const user = await users.findByLogin(identifier);
    if (!user) throw Object.assign(new Error('Username, email, or password is incorrect.'), { status: 401 });
    const candidate = (await scrypt(password, user.passwordSalt, 64)).toString('hex');
    const left = Buffer.from(candidate, 'hex');
    const right = Buffer.from(user.passwordHash, 'hex');
    if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) {
        throw Object.assign(new Error('Username, email, or password is incorrect.'), { status: 401 });
    }
    const session = { id: makeId('session'), userId: user.id, expiresAt: Date.now() + SESSION_AGE };
    await sessions.create(session);
    return { user, sessionId: session.id };
}

async function validateSession(sessionId) {
    if (!sessionId) return null;
    return sessions.findActiveWithUser(sessionId);
}

async function logout(sessionId) {
    if (!sessionId) return false;
    return sessions.revoke(sessionId);
}

module.exports = { SESSION_AGE, register, login, validateSession, logout, currentUser: validateSession };
