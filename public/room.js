
        const socket = io();
const roomId = document.body.dataset.roomId || "room1";
const username = document.body.dataset.username || "User";

let localStream;
let localVideoStream = null;
let screenStream = null;
let isScreenSharing = false;
let isWebcamEnabled = false;

const peers = {};
const screenSharers = new Map();
const audioContainer = document.getElementById('audio-container');
const videoContainer = document.getElementById('video-container');
const fullscreenBtn = document.getElementById('fullscreenBtn');

let currentUsers = [];
const userStatuses = {};
let chatPageSize = 25;
let isLoadingHistory = false;
let hasMoreHistory = true;
let earliestChatCreatedAt = null;

const configuration = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
const iceConfigurationReady = fetch('/api/rtc-config', { credentials: 'same-origin' })
    .then(async response => response.ok ? response.json() : null)
    .then(config => {
        if (Array.isArray(config?.iceServers) && config.iceServers.length) configuration.iceServers = config.iceServers;
    })
    .catch(() => {});

const roomStatus = document.getElementById('roomStatus');

function setRoomStatus(message) {
    if (roomStatus) roomStatus.textContent = message;
}

function setControlButton(button, iconName, label) {
    if (!button) return;
    button.innerHTML = `<svg class="ui-icon" aria-hidden="true" focusable="false"><use href="/icons.svg#${iconName}"></use></svg><span>${label}</span>`;
    button.setAttribute('aria-label', label);
    button.title = label;
}

socket.on('connect', async () => {
    await iceConfigurationReady;
    socket.emit('joinRoom', { username, room: roomId });
    setRoomStatus(localStream ? 'Voice is ready' : 'Joined · microphone optional');
});

socket.on('disconnect', () => setRoomStatus('Reconnecting…'));
socket.on('connect_error', () => setRoomStatus('Connection failed · retrying…'));

if (navigator.mediaDevices?.getUserMedia) {
    navigator.mediaDevices.getUserMedia({ video: false, audio: true }).then(async stream => {
        localStream = stream;
        setRoomStatus('Voice is ready');
        for (const peer of Object.values(peers)) attachAudioTracks(peer);
        await negotiateAllPeers();
    }).catch(() => {
        setRoomStatus('Joined · allow microphone access to speak');
    });
} else {
    setRoomStatus('Joined · microphone unavailable');
}

socket.on('roomUsers', (users) => {
    currentUsers = users;
    renderUserList(users);
    const count = new Intl.NumberFormat('en-US').format(users.length);
    document.getElementById('onlineCount').textContent = `${count} online`;
});

socket.on('roomMediaState', (state) => {
    if (state && state.statuses) {
        Object.keys(state.statuses).forEach(id => {
            userStatuses[id] = state.statuses[id];
        });
        renderUserList(currentUsers);
    }
});

socket.on('user-status-changed', (data) => {
    userStatuses[data.userId] = { muted: data.muted, deafened: data.deafened };
    renderUserList(currentUsers);
});

function handleKeyPress(e) {
    if (e.key === 'Enter' && e.target.value.trim() !== '') {
        socket.emit('chatMessage', e.target.value);
        e.target.value = '';
    }
}

document.getElementById('chatForm').addEventListener('submit', event => {
    event.preventDefault();
    const input = document.getElementById('chatInput');
    if (!input.value.trim()) return;
    socket.emit('chatMessage', input.value);
    input.value = '';
    input.focus();
});

socket.on('chatMessage', (data) => {
    const chatBox = document.getElementById('chat-messages');
    const atBottom = chatBox.scrollHeight - chatBox.scrollTop <= chatBox.clientHeight + 80;
    document.dispatchEvent(new CustomEvent('kavare:room-message', { detail: { message: data, stickToBottom: atBottom } }));
});

let isMuted = false;
let isDeafened = false;

function setMuteState(state, notify = false) {
    if (!localStream) return;
    if (!state && isDeafened) return;
    isMuted = state;
    localStream.getAudioTracks()[0].enabled = !isMuted;
    const btn = document.getElementById('muteBtn');
    setControlButton(btn, isMuted ? 'mic-off' : 'mic', isMuted ? 'Mic muted' : 'Mic on');
    btn.classList.toggle('active', isMuted);
    if (notify) {
        sendStatusUpdate();
    }
}

function setDeafenState(state) {
    isDeafened = state;
    const audios = audioContainer.querySelectorAll('audio');
    audios.forEach(audio => audio.muted = isDeafened);

    const btn = document.getElementById('deafenBtn');
    setControlButton(btn, isDeafened ? 'headphones-off' : 'headphones', isDeafened ? 'Audio off' : 'Audio on');
    btn.classList.toggle('active', isDeafened);

    if (isDeafened) {
        setMuteState(true, false);
    } else {
        setMuteState(false, false);
    }
    sendStatusUpdate();
}

function toggleMute() {
    if (localStream) {
        setMuteState(!isMuted, true);
    }
}

function toggleDeafen() {
    setDeafenState(!isDeafened);
}

function sendStatusUpdate() {
    userStatuses[socket.id] = { muted: isMuted, deafened: isDeafened };
    renderUserList(currentUsers);
    socket.emit('status-changed', { userId: socket.id, muted: isMuted, deafened: isDeafened });
}

function renderUserList(users) {
    document.dispatchEvent(new CustomEvent('kavare:room-users', { detail: users.map(user => ({ ...user, isSelf: user.id === socket.id, status: userStatuses[user.id] || {} })) }));
}

// Toggle the webcam.
async function toggleWebcam() {
    if (!isWebcamEnabled) {
        try {
            localVideoStream = await navigator.mediaDevices.getUserMedia({
    video: {
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        aspectRatio: 16/9
    },
    audio: false
});
            isWebcamEnabled = true;

            // Show the local video.
            displayLocalVideo();

            // Send video to other users.
            addVideoTracks();
            await negotiateAllPeers();

            const btn = document.getElementById('webcamBtn');
            setControlButton(btn, 'video', 'Camera on');
            btn.classList.add('active');

            localVideoStream.getVideoTracks()[0].onended = () => {
                stopWebcam();
            };

            socket.emit('webcam-enabled', { userId: socket.id, username: username });

        } catch (error) {
            alert('Could not access the camera.');
            console.error(error);
        }
    } else {
        await stopWebcam();
    }
}

async function stopWebcam() {
    if (!isWebcamEnabled) return;

    const stream = localVideoStream;
    localVideoStream = null;
    isWebcamEnabled = false;
    if (stream) stream.getTracks().forEach(track => track.stop());
    removeVideoTracks();

    const btn = document.getElementById('webcamBtn');
    setControlButton(btn, 'video', 'Camera off');
    btn.classList.remove('active');

    document.dispatchEvent(new CustomEvent('kavare:room-video', { detail: { action: 'remove', id: 'local-video' } }));

    await negotiateAllPeers();
    socket.emit('webcam-disabled', { userId: socket.id });
}

function displayLocalVideo() {
    document.dispatchEvent(new CustomEvent('kavare:room-video', { detail: { tile: { id: 'local-video', userId: socket.id, mediaType: 'webcam', className: 'local-video', label: `${username} (you)`, stream: localVideoStream, local: true } } }));
}

function addVideoTracks() {
    for (let peerId in peers) {
        if (localVideoStream && localVideoStream.getVideoTracks().length > 0) {
            const videoTrack = localVideoStream.getVideoTracks()[0];
            peers[peerId].addTrack(videoTrack, localVideoStream);
        }
    }
}

function removeVideoTracks() {
    for (let peerId in peers) {
        const senders = peers[peerId].getSenders();
        const videoSender = senders.find(s => s.track && s.track.kind === 'video');
        if (videoSender) {
            if (peerId && peers[peerId].removeTrack) {
                peers[peerId].removeTrack(videoSender);
            } else {
                videoSender.replaceTrack(null).catch(e => console.error(e));
            }
        }
    }
}

async function negotiatePeer(peerId) {
    const peer = peers[peerId];
    if (!peer) return;
    try {
        if (peer.signalingState !== 'stable') {
            await new Promise(resolve => {
                const timeout = setTimeout(finish, 10000);
                function finish() {
                    clearTimeout(timeout);
                    peer.removeEventListener('signalingstatechange', onStateChange);
                    resolve();
                }
                function onStateChange() {
                    if (peer.signalingState === 'stable' || peer.signalingState === 'closed') finish();
                }
                peer.addEventListener('signalingstatechange', onStateChange);
                onStateChange();
            });
        }
        if (peer.signalingState !== 'stable') return;
        const offer = await peer.createOffer();
        await peer.setLocalDescription(offer);
        socket.emit('offer', { target: peerId, caller: socket.id, sdp: peer.localDescription });
    } catch (error) {
        console.error('Could not renegotiate with peer:', error);
    }
}

async function negotiateAllPeers() {
    await Promise.all(Object.keys(peers).map(negotiatePeer));
}

function attachAudioTracks(peer) {
    if (!localStream || !peer || peer.signalingState === 'closed') return;
    const attachedTracks = new Set(peer.getSenders().map(sender => sender.track?.id).filter(Boolean));
    localStream.getAudioTracks().forEach(track => {
        if (!attachedTracks.has(track.id)) peer.addTrack(track, localStream);
    });
}
async function toggleScreenShare() {
    if (!isScreenSharing) {
        try {

            screenStream = await navigator.mediaDevices.getDisplayMedia({
                video: true,
                audio: false
            });

            isScreenSharing = true;

            const btn = document.getElementById('shareScreenBtn');
            setControlButton(btn, 'monitor-up', 'Stop screen sharing');
            btn.classList.add('active');

            const track = screenStream.getVideoTracks()[0];

            track.onended = () => {
                stopScreenShare();
            };

            // Show the local stream in the grid.
            displayLocalScreen(screenStream);
            socket.emit('screen-share-started', { userId: socket.id, username, streamId: screenStream.id });

            replaceVideoTracks(screenStream);
            await negotiateAllPeers();

        } catch (err) {
            alert("Screen sharing permission was denied");
            console.error(err);
        }
    } else {
        stopScreenShare();
    }
}
function displayLocalScreen(stream) {
    document.dispatchEvent(new CustomEvent('kavare:room-video', { detail: { tile: { id: 'local-screen', userId: socket.id, mediaType: 'screen', label: `${username} (screen share)`, stream, local: true } } }));
}

async function stopScreenShare() {

    if (!isScreenSharing) return;

    const stream = screenStream;
    screenStream = null;
    isScreenSharing = false;
    if (stream) stream.getTracks().forEach(track => track.stop());
    document.dispatchEvent(new CustomEvent('kavare:room-video', { detail: { action: 'remove', id: 'local-screen' } }));

    replaceVideoTracks(null);
    await negotiateAllPeers();
    socket.emit('screen-share-stopped', { userId: socket.id });

    const btn = document.getElementById('shareScreenBtn');
    setControlButton(btn, 'monitor-up', 'Screen share');
    btn.classList.remove('active');
}


function replaceVideoTracks(newStream) {
    for (let peerId in peers) {
        const senders = peers[peerId].getSenders();
        const videoSender = senders.find(s => s.track && s.track.kind === 'video');
        if (videoSender) {
            if (newStream && newStream.getVideoTracks().length > 0) {
                videoSender.replaceTrack(newStream.getVideoTracks()[0]).catch(e => console.error(e));
            } else {
                videoSender.replaceTrack(null).catch(e => console.error(e));
            }
        } else {
            if (newStream && newStream.getVideoTracks().length > 0) {
                peers[peerId].addTrack(newStream.getVideoTracks()[0]);
            }
        }
    }
}

socket.on('user-joined', async (newUserId) => {
    const peer = createPeerConnection(newUserId);
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    socket.emit('offer', { target: newUserId, caller: socket.id, sdp: peer.localDescription });
});

function loadOlderChatMessages() {
    if (!hasMoreHistory || isLoadingHistory || !earliestChatCreatedAt) return;
    isLoadingHistory = true;
    socket.emit('loadChatHistory', { room: roomId, beforeCreatedAt: earliestChatCreatedAt, limit: chatPageSize });
}

socket.on('chatHistory', ({ messages, hasMore }) => {
    const chatBox = document.getElementById('chat-messages');
    document.dispatchEvent(new CustomEvent('kavare:room-history', { detail: { messages } }));
    earliestChatCreatedAt = messages.length ? messages[0].created_at : null;
    hasMoreHistory = hasMore;
    isLoadingHistory = false;

    if (!chatBox.dataset.historyScrollBound) {
        chatBox.dataset.historyScrollBound = 'true';
        chatBox.addEventListener('scroll', () => {
            if (chatBox.scrollTop <= 100 && hasMoreHistory && !isLoadingHistory) {
                loadOlderChatMessages();
            }
        });
    }
});

socket.on('chatHistoryPage', ({ messages, hasMore }) => {
    if (messages && messages.length) {
        document.dispatchEvent(new CustomEvent('kavare:room-history-page', { detail: { messages } }));
        earliestChatCreatedAt = messages[0].created_at;
    }
    hasMoreHistory = hasMore;
    isLoadingHistory = false;
});

socket.on('offer', async (incoming) => {
    const peer = createPeerConnection(incoming.caller);
    await peer.setRemoteDescription(new RTCSessionDescription(incoming.sdp));
    const answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    socket.emit('answer', { target: incoming.caller, caller: socket.id, sdp: peer.localDescription });
});

socket.on('answer', async (incoming) => {
    const peer = peers[incoming.caller];
    if (peer) {
        await peer.setRemoteDescription(new RTCSessionDescription(incoming.sdp));
    }
});

socket.on('ice-candidate', (candidate, callerId) => {
    if (peers[callerId]) {
        peers[callerId].addIceCandidate(new RTCIceCandidate(candidate)).catch(e => console.error(e));
    }
});

socket.on('user-disconnected', (userId) => {
    if (peers[userId]) {
        peers[userId].close();
        delete peers[userId];
    }
    const audioElement = document.getElementById(`audio-${userId}`);
    if (audioElement) audioElement.remove();

    document.dispatchEvent(new CustomEvent('kavare:room-video', { detail: { action: 'remove-user', userId } }));
    screenSharers.delete(userId);
});

function createPeerConnection(userId) {
    const peer = new RTCPeerConnection(configuration);
    peers[userId] = peer;

    attachAudioTracks(peer);

    // Add video when enabled.
    if (isWebcamEnabled && localVideoStream) {
        localVideoStream.getVideoTracks().forEach(track => peer.addTrack(track, localVideoStream));
    }

    if (isScreenSharing && screenStream) {
        screenStream.getVideoTracks().forEach(track => peer.addTrack(track, screenStream));
    }

    peer.onicecandidate = (event) => {
        if (event.candidate) {
            socket.emit('ice-candidate', { target: userId, candidate: event.candidate });
        }
    };

    peer.ontrack = (event) => {
        if (event.track.kind === 'video') {
            const isScreenShare = /screen|window|monitor|display/i.test(event.track.label || '');
            displayRemoteVideo(event.streams[0], userId, isScreenShare);
        } else if (event.track.kind === 'audio') {
            let audioElement = document.getElementById(`audio-${userId}`);
            if (!audioElement) {
                audioElement = document.createElement('audio');
                audioElement.id = `audio-${userId}`;
                audioElement.autoplay = true;
                audioElement.muted = isDeafened;
                audioContainer.appendChild(audioElement);
            }
            audioElement.srcObject = event.streams[0];
        }
    };

    return peer;
}

function displayRemoteVideo(stream, userId, isScreenShare) {
    const streamId = stream.id || Math.random().toString(36).slice(2);
    const itemId = `video-${userId}-${streamId}`;
    isScreenShare = isScreenShare || Boolean(screenSharers.get(userId) && screenSharers.get(userId) === stream.id);
    const member = currentUsers.find(user => user.id === userId);
    const mediaType = isScreenShare ? 'screen' : 'webcam';
    document.dispatchEvent(new CustomEvent('kavare:room-video', { detail: { tile: { id: itemId, userId, mediaType, className: isScreenShare ? 'screen-share' : 'webcam', label: `${member?.username || 'Unknown user'}${isScreenShare ? ' (screen share)' : ''}`, stream, local: false } } }));
}

socket.on('webcam-enabled', (data) => {
    if (data.userId === socket.id) return;
});

socket.on('webcam-disabled', (data) => {
    removeRemoteVideoItems(data.userId, 'webcam');
});

socket.on('screen-share-started', data => {
    if (!data?.userId || data.userId === socket.id) return;
    screenSharers.set(data.userId, data.streamId || '');
});

socket.on('screen-share-stopped', data => {
    if (!data?.userId) return;
    screenSharers.delete(data.userId);
    removeRemoteVideoItems(data.userId, 'screen');
});

function removeRemoteVideoItems(userId, type) {
    document.dispatchEvent(new CustomEvent('kavare:room-video', { detail: { action: 'remove-user', userId, mediaType: type } }));
}

fullscreenBtn.addEventListener('click', () => {
    // Request fullscreen for the container when not already fullscreen.
    if (!document.fullscreenElement) {
        if (videoContainer.requestFullscreen) {
            videoContainer.requestFullscreen();
        }
    } else {
        // Exit fullscreen when currently active.
        if (document.exitFullscreen) {
            document.exitFullscreen();
        }
    }
});

document.addEventListener('fullscreenchange', () => {
    setControlButton(fullscreenBtn, 'maximize', 'Toggle fullscreen');
});
    
