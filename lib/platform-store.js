const fs = require('fs/promises');
const path = require('path');
const { pool } = require('./db');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'platform.json');

let state = null;
let writeQueue = Promise.resolve();

function emptyState() {
    return {
        version: 1,
        users: {}, sessions: {}, servers: {}, memberships: {}, roles: {}, bans: {},
        auditLogs: {}, channelActivity: {}, events: {}, channels: {}, invites: {},
        messages: {}, threads: {}, attachments: {}, friends: {}, blocks: {},
        friendRequests: {}, dms: {}, dmMessages: {}, readStates: {}, userSettings: {}
    };
}

function normalizeState(parsed) {
    const result = { ...emptyState(), ...parsed };
    for (const key of Object.keys(emptyState())) {
        if (key !== 'version' && (!result[key] || typeof result[key] !== 'object')) result[key] = {};
    }
    return result;
}

function identityFreeSnapshot(source) {
    const snapshot = { ...source };
    // Identity and session data are owned by the normalized PostgreSQL tables.
    delete snapshot.users;
    delete snapshot.sessions;
    delete snapshot.events;
    delete snapshot.friends;
    delete snapshot.friendRequests;
    delete snapshot.blocks;
    delete snapshot.dms;
    delete snapshot.dmMessages;
    snapshot.userSettings = withoutNotificationPreferences(source.userSettings || {});
    snapshot.readStates = withoutDirectMessageReadStates(source.readStates || {});
    return snapshot;
}

function withoutNotificationPreferences(settingsByUser) {
    return Object.fromEntries(Object.entries(settingsByUser).flatMap(([userId, settings]) => {
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return [];
        const { notifications, ...legacySettings } = settings;
        return Object.keys(legacySettings).length ? [[userId, legacySettings]] : [];
    }));
}

function withoutDirectMessageReadStates(readStatesByUser) {
    return Object.fromEntries(Object.entries(readStatesByUser || {}).flatMap(([userId, readState]) => {
        if (!readState || typeof readState !== 'object' || Array.isArray(readState)) return [];
        const { dms, ...channelReadState } = readState;
        return Object.keys(channelReadState).length ? [[userId, channelReadState]] : [];
    }));
}

async function load() {
    const existing = await pool.query('SELECT state FROM platform_state WHERE id = 1');
    if (existing.rowCount) {
        state = normalizeState(existing.rows[0].state);
        state.events = {};
        state.friends = {};
        state.friendRequests = {};
        state.blocks = {};
        state.dms = {};
        state.userSettings = withoutNotificationPreferences(state.userSettings);
        return state;
    }

    let imported = emptyState();
    try {
        const normalized = normalizeState(JSON.parse(await fs.readFile(STATE_FILE, 'utf8')));
        const legacyDmMessages = normalized.dmMessages;
        const legacyReadStates = normalized.readStates;
        imported = identityFreeSnapshot(normalized);
        // Keep legacy DM history available until server startup has copied it into messages.
        imported.dmMessages = legacyDmMessages;
        imported.readStates = legacyReadStates;
        console.log('Importing existing platform JSON into PostgreSQL.');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    imported.events = {};
    imported.friends = {};
    imported.friendRequests = {};
    imported.blocks = {};
    imported.dms = {};
    imported.userSettings = withoutNotificationPreferences(imported.userSettings);

    const inserted = await pool.query(
        `INSERT INTO platform_state (id, state) VALUES (1, $1::jsonb)
         ON CONFLICT (id) DO NOTHING RETURNING state`,
        [JSON.stringify(imported)]
    );
    if (inserted.rowCount) state = normalizeState(inserted.rows[0].state);
    else {
        const latest = await pool.query('SELECT state FROM platform_state WHERE id = 1');
        state = normalizeState(latest.rows[0].state);
    }
    return state;
}

function getState() {
    if (!state) throw new Error('Platform store has not been loaded');
    return state;
}

function save() {
    const snapshot = JSON.stringify(identityFreeSnapshot(state));
    writeQueue = writeQueue.then(() => pool.query(
        `INSERT INTO platform_state (id, state, updated_at) VALUES (1, $1::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
        [snapshot]
    ));
    return writeQueue;
}

function replaceUsersProjection(users) {
    const target = getState();
    target.users = Object.fromEntries(users.map(user => [user.id, user]));
    target.sessions = {};
}

function replaceSocialProjection({ friends, friendRequests, blocks }) {
    const target = getState();
    target.friends = friends;
    target.friendRequests = friendRequests;
    target.blocks = blocks;
}

function replaceDirectMessagesProjection(dms) {
    getState().dms = dms;
}

function clearLegacyDirectMessageMessages() {
    getState().dmMessages = {};
}

function clearLegacyDirectMessageAttachments() {
    const target = getState();
    target.attachments = Object.fromEntries(Object.entries(target.attachments).filter(([, attachment]) => attachment?.scope !== 'dm'));
}

function clearLegacyDirectMessageReadStates() {
    const target = getState();
    target.readStates = withoutDirectMessageReadStates(target.readStates || {});
}

function recordRegisteredUser(user) {
    const target = getState();
    target.users[user.id] = user;
    const defaultServer = target.servers.server_kavare;
    if (defaultServer && !defaultServer.ownerId) defaultServer.ownerId = user.id;
    if (defaultServer) {
        target.memberships[defaultServer.id] ||= {};
        target.memberships[defaultServer.id][user.id] = {
            userId: user.id,
            roleIds: ['role_everyone'],
            joinedAt: new Date().toISOString()
        };
    }
}

async function update(mutator) {
    const result = await mutator(getState());
    await save();
    return result;
}

module.exports = { load, getState, save, update, replaceUsersProjection, replaceSocialProjection, replaceDirectMessagesProjection, clearLegacyDirectMessageMessages, clearLegacyDirectMessageAttachments, clearLegacyDirectMessageReadStates, recordRegisteredUser };
