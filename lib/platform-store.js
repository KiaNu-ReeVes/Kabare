const fs = require('fs/promises');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'platform.json');

let state = null;
let writeQueue = Promise.resolve();

function emptyState() {
    return {
        version: 1,
        users: {},
        sessions: {},
        servers: {},
        memberships: {},
        roles: {},
        bans: {},
        auditLogs: {},
        channelActivity: {},
        events: {},
        channels: {},
        invites: {},
        messages: {},
        threads: {},
        attachments: {},
        friends: {},
        blocks: {},
        friendRequests: {},
        dms: {},
        dmMessages: {},
        readStates: {},
        userSettings: {}
    };
}

async function load() {
    await fs.mkdir(DATA_DIR, { recursive: true });
    try {
        const parsed = JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
        state = { ...emptyState(), ...parsed };
        for (const key of Object.keys(emptyState())) {
            if (key !== 'version' && (!state[key] || typeof state[key] !== 'object')) state[key] = {};
        }
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        state = emptyState();
        await save();
    }
    return state;
}

function getState() {
    if (!state) throw new Error('Platform store has not been loaded');
    return state;
}

function save() {
    const snapshot = JSON.stringify(state, null, 2);
    writeQueue = writeQueue.then(async () => {
        const temp = `${STATE_FILE}.tmp`;
        await fs.writeFile(temp, snapshot, 'utf8');
        await fs.rename(temp, STATE_FILE);
    });
    return writeQueue;
}

async function update(mutator) {
    const result = await mutator(getState());
    await save();
    return result;
}

module.exports = { load, getState, save, update };
