
        const socket = io();
const roomId = document.body.dataset.roomId || "room1";
const username = document.body.dataset.username || "User";

let localStream;
let localVideoStream = null;
let screenStream = null;
let isScreenSharing = false;
let isWebcamEnabled = false;

const peers = {};
const audioContainer = document.getElementById('audio-container');
const videoContainer = document.getElementById('video-container');
const fullscreenBtn = document.getElementById('fullscreenBtn');
const videoGrid = document.getElementById('videoGrid');

let currentUsers = [];
const userStatuses = {};
let chatPageSize = 25;
let isLoadingHistory = false;
let hasMoreHistory = true;
let earliestChatCreatedAt = null;

const configuration = {
    iceServers: [
        { urls: 'stun:185.221.193.42:3478' },
        { urls: 'turn:185.221.193.42:3478', username: 'myuser', credential: 'mypassword' }
    ]
};

navigator.mediaDevices.getUserMedia({ video: false, audio: true }).then(stream => {
    localStream = stream;
    socket.emit('joinRoom', { username, room: roomId });
}).catch(err => {
    alert('Please allow microphone access.');
    console.error(err);
});

socket.on('roomUsers', (users) => {
    currentUsers = users;
    renderUserList(users);
    const count = new Intl.NumberFormat('fa-IR').format(users.length);
    document.getElementById('memberCount').textContent = count;
    document.getElementById('membersOnlineCount').textContent = count;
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
    const div = document.createElement('div');

    if (data.type === 'system') {
        div.className = 'msg-system';
        div.innerText = data.text;
    } else {
        div.className = 'message';
        const author = document.createElement('span');
        author.className = 'msg-header';
        author.textContent = data.username || data.user || 'User';
        const text = document.createElement('span');
        text.textContent = data.text;
        div.append(author, text);
    }

    chatBox.appendChild(div);
    if (atBottom) {
        chatBox.scrollTop = chatBox.scrollHeight;
    }
});

let isMuted = false;
let isDeafened = false;

function setMuteState(state, notify = false) {
    if (!localStream) return;
    if (!state && isDeafened) return;
    isMuted = state;
    localStream.getAudioTracks()[0].enabled = !isMuted;
    const btn = document.getElementById('muteBtn');
    btn.innerText = isMuted ? "Mic (muted)" : "Mic (on)";
    btn.setAttribute('aria-label', isMuted ? 'Mic muted' : 'Mic on');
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
    btn.innerText = isDeafened ? "Audio (off)" : "Audio (on)";
    btn.setAttribute('aria-label', isDeafened ? 'Audio off' : 'Audio on');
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
    const usersList = document.getElementById('users');
    usersList.replaceChildren();
    users.forEach(u => {
        const status = userStatuses[u.id] || {};
        const row = document.createElement('li');
        row.dataset.id = u.id;
        const avatar = document.createElement('div');
        avatar.className = 'avatar';
        const name = document.createElement('span');
        name.className = 'user-name';
        name.textContent = `${u.username}${u.id === socket.id ? ' (you)' : ''}`;
        row.append(avatar, name);
        if (status.deafened || status.muted) {
            const badge = document.createElement('span');
            badge.className = `user-status ${status.deafened ? 'deafened' : 'muted'}`;
            badge.title = status.deafened ? 'Audio off' : 'Mic muted';
            badge.textContent = status.deafened ? '⊘' : '◖';
            row.appendChild(badge);
        }
        usersList.appendChild(row);
    });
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
            btn.innerText = "Camera (on)";
            btn.setAttribute('aria-label', 'Camera on');
            btn.classList.add('active');

            localVideoStream.getVideoTracks()[0].onended = () => {
                stopWebcam();
            };

            videoContainer.classList.add('active');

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

    if (localVideoStream) {
        localVideoStream.getTracks().forEach(track => track.stop());
        localVideoStream = null;
    }

    isWebcamEnabled = false;
    removeVideoTracks();

    const btn = document.getElementById('webcamBtn');
    btn.innerText = "Camera (off)";
    btn.setAttribute('aria-label', 'Camera off');
    btn.classList.remove('active');

    const localVideo = document.getElementById('local-video');
    if (localVideo) localVideo.remove();

    if (videoGrid.children.length === 0) {
        videoContainer.classList.remove('active');
    }

    await negotiateAllPeers();
    socket.emit('webcam-disabled', { userId: socket.id });
}

function displayLocalVideo() {
    // Remove the previous video if one exists.
    const oldVideo = document.getElementById('local-video');
    if (oldVideo) oldVideo.remove();

    const videoItem = document.createElement('div');
    videoItem.className = 'video-item local-video';
    videoItem.id = 'local-video';

    const video = document.createElement('video');
    video.srcObject = localVideoStream;
    video.autoplay = true;
    video.muted = true;
    video.playsinline = true;

    const username_label = document.createElement('div');
    username_label.className = 'video-username';
    username_label.innerText = username + ' (you)';

    videoItem.appendChild(video);
    videoItem.appendChild(username_label);
    videoGrid.insertBefore(videoItem, videoGrid.firstChild);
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
async function toggleScreenShare() {
    if (!isScreenSharing) {
        try {

            screenStream = await navigator.mediaDevices.getDisplayMedia({
                video: true,
                audio: false
            });

            isScreenSharing = true;

            const btn = document.getElementById('shareScreenBtn');
            btn.innerText = "Stop screen sharing";
            btn.setAttribute('aria-label', 'Stop screen sharing');
            btn.classList.add('active');

            const track = screenStream.getVideoTracks()[0];

            track.onended = () => {
                stopScreenShare();
            };

            // Show the local stream in the grid.
            displayLocalScreen(screenStream);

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

    const old = document.getElementById("local-screen");
    if (old) old.remove();

    const videoItem = document.createElement("div");
    videoItem.className = "video-item";
    videoItem.id = "local-screen";
    videoItem.dataset.user = socket.id;
    videoItem.dataset.type = "screen";

    const video = document.createElement("video");
    video.srcObject = stream;
    video.autoplay = true;
    video.muted = true;
    video.playsinline = true;

    const label = document.createElement("div");
    label.className = "video-username";
    label.innerText = username + " (screen share)";

    videoItem.appendChild(video);
    videoItem.appendChild(label);

    videoGrid.appendChild(videoItem);
    videoContainer.classList.add("active");
}

async function stopScreenShare() {

    if (!isScreenSharing) return;

    if (screenStream) {
        screenStream.getTracks().forEach(t => t.stop());
        screenStream = null;
    }

    const item = document.getElementById("local-screen");
    if (item) item.remove();

    replaceVideoTracks(null);
    await negotiateAllPeers();

    isScreenSharing = false;

    const btn = document.getElementById('shareScreenBtn');
    btn.innerText = "Screen share";
    btn.setAttribute('aria-label', 'Screen share');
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

function createChatMessageElement(data) {
    const div = document.createElement('div');
    div.className = data.type === 'system' ? 'msg-system' : 'message';

    if (data.type === 'system') {
        div.innerText = data.text;
    } else {
        const author = document.createElement('span');
        author.className = 'msg-header';
        author.textContent = data.username || data.user || 'User';
        const text = document.createElement('span');
        text.textContent = data.text;
        div.append(author, text);
    }
    return div;
}

function appendChatMessages(messages) {
    const chatBox = document.getElementById('chat-messages');
    messages.forEach(data => {
        const div = createChatMessageElement(data);
        chatBox.appendChild(div);
    });
    chatBox.scrollTop = chatBox.scrollHeight;
}

function prependChatMessages(messages) {
    const chatBox = document.getElementById('chat-messages');
    const previousScrollHeight = chatBox.scrollHeight;
    messages.forEach(data => {
        const div = createChatMessageElement(data);
        chatBox.insertBefore(div, chatBox.firstChild);
    });
    chatBox.scrollTop = chatBox.scrollHeight - previousScrollHeight;
}

function loadOlderChatMessages() {
    if (!hasMoreHistory || isLoadingHistory || !earliestChatCreatedAt) return;
    isLoadingHistory = true;
    socket.emit('loadChatHistory', { room: roomId, beforeCreatedAt: earliestChatCreatedAt, limit: chatPageSize });
}

socket.on('chatHistory', ({ messages, hasMore }) => {
    const chatBox = document.getElementById('chat-messages');
    chatBox.innerHTML = '';
    appendChatMessages(messages);
    earliestChatCreatedAt = messages.length ? messages[0].created_at : null;
    hasMoreHistory = hasMore;
    isLoadingHistory = false;

    chatBox.addEventListener('scroll', () => {
        if (chatBox.scrollTop <= 100 && hasMoreHistory && !isLoadingHistory) {
            loadOlderChatMessages();
        }
    });
});

socket.on('chatHistoryPage', ({ messages, hasMore }) => {
    if (messages && messages.length) {
        prependChatMessages(messages);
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

    const videoItems = videoGrid.querySelectorAll(`[data-user="${userId}"]`);
    videoItems.forEach(item => item.remove());

    if (videoGrid.children.length === 0) {
        videoContainer.classList.remove('active');
    }

    if (userId === currentScreenSharerId) {
        clearScreenShare();
    }
});

function createPeerConnection(userId) {
    const peer = new RTCPeerConnection(configuration);
    peers[userId] = peer;

    if(localStream) {
        localStream.getAudioTracks().forEach(track => peer.addTrack(track, localStream));
    }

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
            const isScreenShare = /screen/i.test(event.track.label || '');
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
    let videoItem = document.getElementById(itemId);

    if (!videoItem) {
        videoItem = document.createElement('div');
        videoItem.className = `video-item ${isScreenShare ? 'screen-share' : 'webcam'}`;
        videoItem.id = itemId;
        videoItem.dataset.user = userId;
        videoItem.dataset.type = isScreenShare ? 'screen-share' : 'webcam';

        const video = document.createElement('video');
        video.autoplay = true;
        video.playsinline = true;
        video.srcObject = stream;

        const username_label = document.createElement('div');
        username_label.className = 'video-username';
        username_label.id = `video-${userId}-${streamId}-name`;
        username_label.innerText = 'Unknown user';

        videoItem.appendChild(video);
        videoItem.appendChild(username_label);
        videoGrid.appendChild(videoItem);

        updateRemoteUsername(userId, itemId, isScreenShare);
        videoContainer.classList.add('active');
    } else {
        const video = videoItem.querySelector('video');
        if (video) {
            video.srcObject = stream;
        }
    }
}

function updateRemoteUsername(userId, itemId, isScreenShare) {
    const usersList = document.getElementById('users').children;
    let usernameLabel = 'Unknown user';

    for (let li of usersList) {
        if (li.dataset.id === userId) {
            usernameLabel = li.textContent.replace('(you)', '').trim();
            break;
        }
    }

    const nameLabel = document.getElementById(itemId ? `${itemId}-name` : `video-${userId}-name`);
    if (nameLabel) {
        nameLabel.innerText = `${usernameLabel}${isScreenShare ? ' (screen share)' : ''}`;
    }
}

let currentScreenSharerId = null;


socket.on('webcam-enabled', (data) => {
    if (data.userId === socket.id) return;
});

socket.on('webcam-disabled', (data) => {
    removeRemoteVideoItems(data.userId, 'webcam');
});

function removeRemoteVideoItems(userId, type) {
    const videoItems = videoGrid.querySelectorAll(`[data-user="${userId}"][data-type="${type}"]`);
    videoItems.forEach(item => item.remove());
    if (videoGrid.children.length === 0) {
        videoContainer.classList.remove('active');
    }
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
    if (document.fullscreenElement) {
        fullscreenBtn.innerText = "⛶";
    } else {
        fullscreenBtn.innerText = "⛶";
    }
});
    
