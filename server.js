const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('node:fs/promises');
const platformStore = require('./lib/platform-store');
const { installPlatform } = require('./lib/platform');
const database = require('./lib/db');
const legacyRoomMessages = require('./lib/repositories/legacy-room-message-repository');
const userRepository = require('./lib/repositories/user-repository');
const socialRepository = require('./lib/repositories/social-repository');
const directMessageRepository = require('./lib/repositories/direct-message-repository');
const directMessageMessageRepository = require('./lib/repositories/direct-message-message-repository');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json({ limit: '12mb' }));
const noCacheStaticFiles = new Set([
    'index.html', 'sw.js', 'app.js', 'room.js', 'app.css', 'design-system.css', 'landing.css',
    'room.css', 'app-shell.html', 'room-template.html', 'manifest.webmanifest', 'offline.html'
]);
function setStaticCacheHeaders(res, filePath) {
    if (!noCacheStaticFiles.has(path.basename(filePath))) return;
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
}
// HTML entry points, the service worker, and fixed-name bootstrap files must
// be revalidated on every deployment. Vite's generated assets remain safely
// cacheable because their filenames contain content hashes.
app.use((req, res, next) => {
    const pathname = req.path;
    const mutableAppFile = pathname === '/' || pathname === '/app' || pathname === '/index.html' ||
        pathname === '/sw.js' || pathname === '/app.js' || pathname === '/room.js' ||
        pathname === '/app.css' || pathname === '/design-system.css' || pathname === '/landing.css' || pathname === '/room.css' ||
        pathname === '/app-shell.html' || pathname === '/room-template.html' ||
        pathname === '/manifest.webmanifest' || pathname === '/offline.html' ||
        pathname.startsWith('/room/') || pathname.startsWith('/invite/');
    const fingerprintedAsset = /^\/dist\/assets\/.+-[\w-]+\.(?:js|css|woff2?|ttf|svg)$/.test(pathname);
    if (req.method === 'GET' && fingerprintedAsset) {
        res.set('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (req.method === 'GET' && mutableAppFile) {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
    }
    next();
});
app.get('/sw.js', async (req, res, next) => {
    try {
        const index = await fs.readFile(path.join(__dirname, 'public', 'dist', 'index.html'), 'utf8');
        const buildId = index.match(/\/dist\/assets\/index-([\w-]+)\.js/)?.[1] || 'development';
        const worker = await fs.readFile(path.join(__dirname, 'public', 'sw.js'), 'utf8');
        res.type('application/javascript').send(worker.replaceAll('__KAVARE_BUILD_ID__', buildId));
    } catch (error) {
        next(error);
    }
});
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: setStaticCacheHeaders }));
app.use('/dist', express.static(path.join(__dirname, 'public'), { setHeaders: setStaticCacheHeaders }));
app.use('/dist', express.static(path.join(__dirname, 'public', 'dist'), { setHeaders: setStaticCacheHeaders }));

const roomUsers = {};
const roomStatuses = {};

async function initStorage() {
    await database.migrate();
    await platformStore.load();
    const legacyState = platformStore.getState();
    const legacyDmMessages = legacyState.dmMessages;
    const hasLegacyDmAttachments = Object.values(legacyState.attachments || {}).some(attachment => attachment?.scope === 'dm');
    const hasLegacyDmReadStates = Object.values(legacyState.readStates || {}).some(readState => Object.keys(readState?.dms || {}).length);
    if (Object.keys(legacyDmMessages || {}).length || hasLegacyDmAttachments || hasLegacyDmReadStates) {
        await directMessageMessageRepository.importLegacyAttachments(legacyState.attachments);
        await directMessageMessageRepository.importLegacyMessages(legacyDmMessages);
        await directMessageMessageRepository.importLegacyReadStates(legacyState.readStates);
        platformStore.clearLegacyDirectMessageMessages();
        platformStore.clearLegacyDirectMessageAttachments();
        platformStore.clearLegacyDirectMessageReadStates();
        await platformStore.save();
    }
    platformStore.replaceUsersProjection(await userRepository.listIdentityProjection());
    platformStore.replaceSocialProjection(await socialRepository.loadProjection());
    platformStore.replaceDirectMessagesProjection(await directMessageRepository.listAll());
}

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'dist', 'index.html'));
});

// The client handles authentication after it opens the same app shell.
// Keep nested application paths directly reachable after refresh.
app.get(/^\/app(?:\/.*)?$/, (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'dist', 'index.html'));
});

// Existing invite URLs continue to use the in-app authentication gateway.
app.get('/invite/:code', (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'dist', 'index.html'));
});

app.get('/room/:id', (req, res) => {
    const username = String(
        req.query.user || 'user_' + Math.floor(Math.random() * 1000)
    ).trim().slice(0, 50);

    const roomId = String(req.params.id).trim().slice(0, 100);

    if (!roomId) return res.redirect('/');

    res.sendFile(path.join(__dirname, 'public', 'dist', 'index.html'));
});

installPlatform(app, io);

io.on('connection', (socket) => {
    socket.on('joinRoom', async ({ username, room }) => {
        username = String(username || 'User').trim().slice(0, 50);
        room = String(room || 'room1').trim().slice(0, 100);

        const alreadyJoined = socket.room === room && roomUsers[room]?.some(user => user.id === socket.id);
        if (socket.room && socket.room !== room) {
            const previousRoom = socket.room;
            roomUsers[previousRoom] = (roomUsers[previousRoom] || []).filter(user => user.id !== socket.id);
            if (roomStatuses[previousRoom]) delete roomStatuses[previousRoom][socket.id];
            socket.leave(previousRoom);
            io.to(previousRoom).emit('roomUsers', roomUsers[previousRoom]);
            socket.broadcast.to(previousRoom).emit('user-disconnected', socket.id);
        }

        socket.join(room);
        socket.username = username;
        socket.room = room;

        if (!roomUsers[room]) roomUsers[room] = [];
        if (!roomStatuses[room]) roomStatuses[room] = {};

        if (!alreadyJoined) roomUsers[room].push({ id: socket.id, username });
        roomStatuses[room][socket.id] = {
            muted: false,
            deafened: false
        };

        io.to(room).emit('roomUsers', roomUsers[room]);
        io.to(room).emit('roomMediaState', {
            statuses: roomStatuses[room]
        });

        if (!alreadyJoined) socket.broadcast.to(room).emit('user-joined', socket.id);

        const history = await legacyRoomMessages.listPage(room, { limit: 25 });

        socket.emit('chatHistory', {
            messages: history.messages,
            hasMore: history.hasMore
        });

        if (!alreadyJoined) {
            io.to(room).emit('chatMessage', {
                user: 'System',
                text: `${username} joined the room.`,
                type: 'system'
            });
        }
    });

    socket.on('loadChatHistory', async ({ room, beforeCreatedAt, beforeId, limit = 25 } = {}) => {
        if (room !== socket.room) return;

        limit = Math.min(Math.max(Number(limit) || 25, 1), 50);
        try {
            const page = await legacyRoomMessages.listPage(room, { beforeCreatedAt, beforeId, limit });
            socket.emit('chatHistoryPage', page);
        } catch (error) {
            console.error('Could not load legacy room history:', error.message);
        }
    });

    socket.on('chatMessage', async (msg) => {
        if (!socket.room || !socket.username) return;

        msg = String(msg ?? '').trim();
        if (!msg || msg.length > 2000) return;

        const message = {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2),
            room: socket.room,
            username: socket.username,
            text: msg,
            created_at: new Date().toISOString()
        };

        try {
            await legacyRoomMessages.insert(message);
        } catch (error) {
            console.error('Could not persist legacy room message:', error.message);
            return;
        }

        io.to(socket.room).emit('chatMessage', {
            user: socket.username,
            username: socket.username,
            text: msg,
            type: 'user',
            created_at: message.created_at,
            id: message.id
        });
    });

    socket.on('status-changed', (data = {}) => {
        if (!socket.room) return;

        const status = {
            muted: Boolean(data.muted),
            deafened: Boolean(data.deafened)
        };

        if (!roomStatuses[socket.room]) roomStatuses[socket.room] = {};

        roomStatuses[socket.room][socket.id] = status;

        io.to(socket.room).emit('user-status-changed', {
            userId: socket.id,
            ...status
        });
    });

    socket.on('screen-share-started', (data) => {
        if (socket.room) {
            socket.to(socket.room).emit('screen-share-started', data);
        }
    });

    socket.on('screen-share-stopped', (data) => {
        if (socket.room) {
            socket.to(socket.room).emit('screen-share-stopped', data);
        }
    });

    socket.on('webcam-enabled', (data) => {
        if (socket.room) {
            socket.to(socket.room).emit('webcam-enabled', data);
        }
    });

    socket.on('webcam-disabled', (data) => {
        if (socket.room) {
            socket.to(socket.room).emit('webcam-disabled', data);
        }
    });

    // WebRTC signaling
    socket.on('offer', payload => {
        const target = payload?.target && io.sockets.sockets.get(payload.target);
        const sameLegacyRoom = socket.room && target?.room === socket.room;
        const samePlatformVoice = socket.data?.voiceChannel && target?.data?.voiceChannel === socket.data.voiceChannel;
        if (target && (sameLegacyRoom || samePlatformVoice)) {
            io.to(payload.target).emit('offer', payload);
        }
    });

    socket.on('answer', payload => {
        const target = payload?.target && io.sockets.sockets.get(payload.target);
        const sameLegacyRoom = socket.room && target?.room === socket.room;
        const samePlatformVoice = socket.data?.voiceChannel && target?.data?.voiceChannel === socket.data.voiceChannel;
        if (target && (sameLegacyRoom || samePlatformVoice)) {
            io.to(payload.target).emit('answer', payload);
        }
    });

    socket.on('ice-candidate', incoming => {
        const target = incoming?.target && io.sockets.sockets.get(incoming.target);
        const sameLegacyRoom = socket.room && target?.room === socket.room;
        const samePlatformVoice = socket.data?.voiceChannel && target?.data?.voiceChannel === socket.data.voiceChannel;
        if (target && (sameLegacyRoom || samePlatformVoice)) {
            io.to(incoming.target).emit(
                'ice-candidate',
                incoming.candidate,
                socket.id
            );
        }
    });

    socket.on('disconnect', () => {
        const room = socket.room;
        if (!room) return;

        if (roomUsers[room]) {
            roomUsers[room] = roomUsers[room].filter(
                user => user.id !== socket.id
            );

            io.to(room).emit('roomUsers', roomUsers[room]);
            socket.broadcast.to(room).emit(
                'user-disconnected',
                socket.id
            );
        }

        if (roomStatuses[room]) {
            delete roomStatuses[room][socket.id];

            io.to(room).emit('roomMediaState', {
                statuses: roomStatuses[room]
            });
        }

        if (roomUsers[room]?.length === 0) {
            delete roomUsers[room];
            delete roomStatuses[room];
        }

        if (socket.username) {
            io.to(room).emit('chatMessage', {
                user: 'System',
                text: `${socket.username} left the room.`,
                type: 'system'
            });
        }
    });
});

const PORT = Number(process.env.PORT || 3002);

initStorage()
    .then(() => {
        server.listen(PORT, () => {
            console.log(`Server is running on http://localhost:${PORT}`);
            console.log('PostgreSQL storage: connected through DATABASE_URL');
        });
    })
    .catch(error => {
        console.error('Error initializing storage:', error);
        process.exit(1);
    });
