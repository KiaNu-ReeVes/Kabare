import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

function Icon({ name, className = '' }) {
  return <svg className={`ui-icon ${className}`.trim()} aria-hidden="true" focusable="false"><use href={`/icons.svg#${name}`} /></svg>;
}

const api = async (url, options = {}) => {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
};

let socketClientReady;
function refreshServiceWorker() {
  if (import.meta.env.DEV) return;
  if (!('serviceWorker' in navigator)) return;
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  const handleUpdate = () => {
    if (!hadController) return;
    const stage = document.querySelector('#videoStage');
    if (stage && !stage.hidden) {
      window.dispatchEvent(new Event('kavare:update-ready'));
      return;
    }
    if (!reloading) { reloading = true; location.reload(); }
  };
  navigator.serviceWorker.addEventListener('controllerchange', handleUpdate);
  navigator.serviceWorker.addEventListener('message', event => {
    if (event.data?.type === 'KAVARE_UPDATE_READY') handleUpdate();
  });
  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
    .then(registration => registration.update())
    .catch(() => {});
}

function loadSocketClient() {
  if (window.io) return Promise.resolve();
  if (!socketClientReady) socketClientReady = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/socket.io/socket.io.js';
    script.onload = resolve;
    script.onerror = () => reject(new Error('Live connection failed to load.'));
    document.head.appendChild(script);
  });
  return socketClientReady;
}

function AuthPage() {
  const [mode, setMode] = useState('login');
  const [username, setUsername] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const registering = mode === 'register';

  async function submit(event) {
    event.preventDefault();
    setBusy(true); setError('');
    const payload = registering
      ? { username: username.trim(), email: identifier.trim(), password }
      : { identifier: identifier.trim(), password };
    try {
      await api(`/api/auth/${mode}`, { method: 'POST', body: JSON.stringify(payload) });
      const invite = new URLSearchParams(location.search).get('invite');
      const pathInvite = location.pathname.startsWith('/invite/') ? location.pathname.split('/').pop() : '';
      const returnPath = location.pathname.startsWith('/app/') ? location.pathname : '/app';
      location.assign(invite || pathInvite ? `/invite/${encodeURIComponent(invite || pathInvite)}` : returnPath);
    } catch (err) {
      setError(err.message || 'Could not connect to the server.'); setBusy(false);
    }
  }

  return <main className="auth-page">
    <a className="auth-brand" href="/" aria-label="KAVARE homepage"><span className="auth-mark">K</span><span>KAVARE</span></a>
    <section className="auth-card" aria-labelledby="join-title">
      <div className="auth-card-heading"><span className="auth-card-icon"><Icon name={registering ? 'users' : 'message-circle'} /></span><div><h1 id="join-title">{registering ? 'Your people are one step away.' : 'Welcome back.'}</h1><p>{registering ? 'Create your account and start your own space.' : 'Sign in to continue to your conversations.'}</p></div></div>
      <div className="auth-tabs" role="tablist" aria-label="Sign in or create an account"><button type="button" role="tab" aria-selected={!registering} className={`auth-tab ${!registering ? 'active' : ''}`} onClick={() => { setMode('login'); setError(''); }}>Sign in</button><button type="button" role="tab" aria-selected={registering} className={`auth-tab ${registering ? 'active' : ''}`} onClick={() => { setMode('register'); setError(''); }}>Create account</button></div>
      {error && <p className="auth-error visible" role="alert">{error}</p>}
      <form className="auth-form" onSubmit={submit}>
        {registering && <div><label htmlFor="username">Username</label><div className="input-wrap"><span className="symbol"><Icon name="user" /></span><input id="username" value={username} onChange={e => setUsername(e.target.value)} placeholder="Choose a username" maxLength="32" autoComplete="username" required /></div></div>}
        <div><label htmlFor="identifier">{registering ? 'Email' : 'Email or username'}</label><div className="input-wrap"><span className="symbol"><Icon name="mail" /></span><input id="identifier" value={identifier} onChange={e => setIdentifier(e.target.value)} type={registering ? 'email' : 'text'} placeholder={registering ? 'name@example.com' : 'Email or username'} maxLength="254" autoComplete={registering ? 'email' : 'username'} required /></div></div>
        <div><label htmlFor="password">Password</label><div className="input-wrap"><span className="symbol"><Icon name="lock" /></span><input id="password" value={password} onChange={e => setPassword(e.target.value)} type={showPassword ? 'text' : 'password'} placeholder={registering ? 'At least 8 characters' : 'Enter your password'} minLength="8" maxLength="200" autoComplete={registering ? 'new-password' : 'current-password'} required /><button className="password-toggle" type="button" onClick={() => setShowPassword(value => !value)} aria-label={showPassword ? 'Hide password' : 'Show password'} title={showPassword ? 'Hide password' : 'Show password'}>{showPassword ? 'Hide' : 'Show'}</button></div></div>
        <button className="join-button" type="submit" disabled={busy}><span>{busy ? 'Please wait…' : registering ? 'Create account' : 'Sign in'}</span><Icon name="arrow-up-right" /></button>
      </form>
      <p className="auth-alt">By continuing, you agree to keep your community welcoming.</p>
    </section>
    <a className="auth-back-link" href="/">Back to KAVARE homepage <Icon name="arrow-up-right" /></a>
  </main>;
}

function PublicHome() {
  return <div className="public-home">
    <header className="public-header"><a className="public-brand" href="/" aria-label="KAVARE home"><span className="auth-mark">K</span><span>KAVARE</span></a><a className="public-open-link" href="/app">Open KAVARE <Icon name="arrow-up-right" /></a></header>
    <main className="public-main">
      <section className="public-hero"><div className="public-copy"><span className="public-eyebrow"><i /> A place for your people</span><h1>Make room<br />for the <em>conversation.</em></h1><p>KAVARE brings your communities, messages, voice, and video together in a space you shape yourself.</p><div className="public-actions"><a className="public-primary" href="/app">Open KAVARE <Icon name="arrow-up-right" /></a><a className="public-secondary" href="#what-you-can-do">Learn more <Icon name="arrow-down" /></a></div></div>
        <div className="public-art" aria-hidden="true"><div className="public-orbit orbit-one" /><div className="public-orbit orbit-two" /><div className="public-core"><span>K</span></div><div className="public-note note-community"><Icon name="users" /><span>Communities</span></div><div className="public-note note-chat"><Icon name="message-circle" /><span>Messages</span></div><div className="public-note note-voice"><Icon name="headphones" /><span>Voice &amp; video</span></div></div>
      </section>
      <section id="what-you-can-do" className="public-features"><div><span>01</span><h2>Build a community</h2><p>Create a space around the people and interests you share.</p></div><div><span>02</span><h2>Keep talking</h2><p>Move between direct messages and organized text channels.</p></div><div><span>03</span><h2>Be there together</h2><p>Meet in voice and video, and share what is on your screen.</p></div></section>
    </main>
    <footer className="public-footer"><span>© KAVARE</span><span>Make room for the conversation.</span></footer>
  </div>;
}

function AppShell() {
  return <div className="app-shell">
    <nav className="server-rail" aria-label="Servers">
      <a className="brand-mark" href="/app" aria-label="Direct messages and friends" title="Direct messages and friends">K</a>
      <div className="rail-separator" />
      <div id="serverRail" className="server-list" />
      <button id="addServerButton" className="server-add" type="button" title="Create or join a server" aria-label="Create or join a server"><Icon name="plus" /></button>
      <button id="userSettingsButton" className="rail-settings" type="button" title="Account settings" aria-label="Account settings"><Icon name="settings" /></button>
    </nav>
    <aside className="channel-sidebar">
      <header className="workspace-heading">
        <button id="activeServerMenu" className="workspace-select" type="button">
          <span id="activeServerIcon" className="workspace-icon">K</span>
          <span className="workspace-copy"><strong id="activeServerName">Your spaces</strong><small>KAVARE community</small></span>
          <span className="chevron"><Icon name="chevron-down" /></span>
        </button>
      </header>
      <div className="side-scroll">
        <button id="friendsNav" className="main-nav active" type="button"><span className="nav-icon"><Icon name="users" /></span>Friends<span id="friendCount" className="nav-count" /></button>
        <div id="dmNavCaption" className="nav-caption"><span>Direct messages</span><span className="nav-tools"><button id="createGroupDmButton" type="button" className="tiny-action" title="New group chat" aria-label="New group chat"><Icon name="message-square" /></button><button id="addFriendButton" type="button" className="tiny-action" title="Add friend" aria-label="Add friend"><Icon name="user-plus" /></button></span></div>
        <div id="dmList" className="dm-list" />
        <div id="textChannelsCaption" className="nav-caption channel-caption"><span>Text channels</span><span className="nav-tools"><button id="addTextCategory" className="tiny-action manager-only" type="button" title="Add text category" aria-label="Add text category"><Icon name="folder-plus" /></button><button id="addTextChannel" className="tiny-action manager-only" type="button" title="Add text channel" aria-label="Add text channel"><Icon name="plus" /></button></span></div>
        <div id="textChannels" className="channel-list" />
        <div id="voiceChannelsCaption" className="nav-caption"><span>Voice channels</span><span className="nav-tools"><button id="addVoiceCategory" className="tiny-action manager-only" type="button" title="Add voice category" aria-label="Add voice category"><Icon name="folder-plus" /></button><button id="addVoiceChannel" className="tiny-action manager-only" type="button" title="Add voice channel" aria-label="Add voice channel"><Icon name="plus" /></button></span></div>
        <div id="voiceChannels" className="channel-list" />
      </div>
      <div className="voice-card" id="voiceCard" hidden>
        <div className="voice-card-top"><span className="voice-card-icon"><Icon name="headphones" /></span><div className="voice-card-heading"><span id="voiceCardLabel">VOICE CONNECTED</span><strong id="voiceChannelName">Lounge</strong></div><button id="leaveVoice" type="button" title="Disconnect from voice" aria-label="Disconnect from voice"><Icon name="arrow-up-right" /></button></div>
        <div id="voiceCardMembers" className="voice-card-members" aria-label="Other people in voice" />
        <div className="voice-card-controls"><button id="voiceCamera" type="button" title="Turn camera on" aria-label="Turn camera on"><Icon name="video" /></button><button id="voiceShare" type="button" title="Share screen" aria-label="Share screen"><Icon name="monitor-up" /></button></div>
      </div>
      <footer id="accountBar" className="account-bar">
        <div id="accountAvatar" className="avatar account-avatar" />
        <div className="account-copy"><strong id="accountName">KAVARE</strong><small id="accountStatus">Online</small></div>
        <button id="voiceMute" type="button" className="account-menu voice-control" title="Mute microphone" aria-label="Mute microphone"><Icon name="mic" /></button>
        <button id="voiceDeafen" type="button" className="account-menu voice-control" title="Deafen" aria-label="Deafen"><Icon name="headphones" /></button>
        <button id="accountMenuButton" type="button" className="account-menu" title="Account settings" aria-label="Account settings"><Icon name="settings" /></button>
      </footer>
    </aside>
    <main className="main-view">
      <header className="main-header">
        <div className="channel-heading"><span id="channelGlyph" className="channel-glyph">#</span><div><h1 id="viewTitle">Friends</h1><p id="viewSubtitle">Your people are right here.</p></div></div>
        <div className="header-actions">
          <button id="inviteButton" className="subtle-button manager-only" type="button">Invite to server</button>
          <button id="serverSettingsButton" className="icon-button manager-only" type="button" title="Server settings" aria-label="Server settings"><Icon name="settings" /></button>
          <button id="channelNotificationsButton" className="icon-button" type="button" title="Channel notifications" aria-label="Channel notifications" hidden><Icon name="bell" /></button>
          <button id="channelSettingsButton" className="icon-button manager-only" type="button" title="Channel settings" aria-label="Channel settings"><Icon name="more-horizontal" /></button>
          <button id="dmSettingsButton" className="icon-button" type="button" title="Group chat settings" aria-label="Group chat settings" hidden><Icon name="more-horizontal" /></button>
          <button id="dmVoiceCall" className="subtle-button" type="button" hidden>Voice call</button>
          <button id="dmVideoCall" className="icon-button" type="button" title="Video call" aria-label="Video call" hidden><Icon name="video" /></button>
          <label className="search-box"><Icon name="search" /><input id="searchInput" type="search" placeholder="Search KAVARE" autoComplete="off" /><kbd>Ctrl K</kbd></label>
        </div>
      </header>
      <section id="friendsView" className="friends-view" hidden>
        <div className="friends-toolbar"><div className="friends-tabs"><button className="friend-tab active" data-friend-tab="all">All</button><button className="friend-tab" data-friend-tab="online">Online</button><button className="friend-tab" data-friend-tab="pending">Pending</button><button className="friend-tab" data-friend-tab="blocked">Blocked</button></div><button id="friendsAddButton" className="primary-button small" type="button">Add friend</button></div>
        <div id="friendsContent" className="friends-content" />
      </section>
      <section id="channelView" className="channel-view">
        <div id="dmCallInvite" className="dm-call-invite" hidden><span id="dmCallInviteText">Incoming call</span><button id="acceptDmCall" className="modal-button primary" type="button">Join</button><button id="declineDmCall" className="modal-button danger" type="button">Decline</button></div>
        <section id="channelEmptyState" className="channel-empty-state" hidden><div className="channel-empty-mark"><Icon name="message-square" /></div><h2>This server is ready for its first channel.</h2><p>Create a text channel to start the conversation.</p><button id="emptyCreateChannel" className="primary-button" type="button"><Icon name="plus" />Create a text channel</button></section>
        <section id="videoStage" className="video-stage" aria-label="Voice room" hidden>
          <header className="voice-room-header">
            <div className="voice-room-heading"><span className="voice-room-live-dot" /><div><h2 id="voiceRoomTitle">Voice channel</h2><p><span id="voiceRoomCount">0 participants</span><span className="voice-room-separator">·</span><span id="voiceRoomStatus">Connected</span></p></div></div>
            <span className="voice-room-header-channel"><Icon name="headphones" /><span id="voiceRoomHeaderChannel">Voice</span></span>
          </header>
          <div className="voice-stage-content">
            <section id="voicePresentation" className="voice-presentation" aria-label="Screen shares" hidden><div id="voicePresentations" className="voice-presentations" /></section>
            <div id="videoGrid" className="video-grid" aria-label="Voice participants" />
          </div>
          <footer className="voice-control-dock" aria-label="Voice controls">
            <button id="stageMute" className="voice-dock-control" type="button" title="Mute microphone" aria-label="Mute microphone"><Icon name="mic" /><span>Mute</span></button>
            <button id="stageDeafen" className="voice-dock-control" type="button" title="Deafen" aria-label="Deafen"><Icon name="headphones" /><span>Deafen</span></button>
            <span className="voice-dock-divider" />
            <button id="stageCamera" className="voice-dock-control" type="button" title="Turn camera on" aria-label="Turn camera on"><Icon name="video" /><span>Camera</span></button>
            <button id="stageShare" className="voice-dock-control" type="button" title="Share screen" aria-label="Share screen"><Icon name="monitor-up" /><span>Share screen</span></button>
            <button id="stageVoiceSettings" className="voice-dock-control" type="button" title="Voice settings" aria-label="Voice settings"><Icon name="settings" /><span>Settings</span></button>
            <button id="stageLeave" className="voice-dock-control danger" type="button" title="Leave voice channel" aria-label="Leave voice channel"><Icon name="phone-off" /><span>Leave</span></button>
          </footer>
        </section>
        <div id="messages" className="messages" aria-live="polite" />
        <div id="typingIndicator" className="typing-indicator" hidden />
        <button id="pinnedWrap" className="pinned-wrap" type="button" hidden><span className="pinned-label"><Icon name="pin" /> Pinned messages</span><span id="pinnedMessages" className="pinned-messages" /></button>
        <div id="replyBanner" className="reply-banner" hidden><span id="replyText" /><button id="cancelReply" type="button" aria-label="Cancel reply"><Icon name="x" /></button></div>
        <form id="messageForm" className="composer">
          <button id="attachmentButton" className="composer-action" type="button" title="Attach file" aria-label="Attach file"><Icon name="paperclip" /></button>
          <input id="attachmentInput" type="file" hidden accept="image/png,image/jpeg,image/gif,image/webp,application/pdf,text/plain,audio/mpeg,audio/ogg,video/mp4" />
          <input id="messageInput" autoComplete="off" maxLength="4000" placeholder="Message… (@username to mention)" aria-label="Message" />
          <button id="emojiButton" className="composer-action" type="button" title="Add emoji" aria-label="Add emoji"><Icon name="smile" /></button>
          <button className="send-button" type="submit" aria-label="Send message"><Icon name="send" /></button>
        </form>
        <div className="chat-footer-line">Made for calm, clear conversation.</div>
      </section>
      <aside id="membersPanel" className="members-panel">
        <div className="members-title">Members <span id="memberCount">0</span></div>
        <div className="member-section-title">Online <span id="onlineCount">0</span></div>
        <div id="membersList" className="members-list" />
      </aside>
    </main>
    <dialog id="modal" className="modal"><div className="modal-shell"><button id="modalClose" className="modal-close" type="button" aria-label="Close"><Icon name="x" /></button><div id="modalContent" /></div></dialog>
    <dialog id="confirmationDialog" className="modal standard-dialog" aria-labelledby="decisionTitle"><div className="modal-shell"><button id="decisionClose" className="modal-close" type="button" aria-label="Close"><Icon name="x" /></button><div id="confirmationContent" /></div></dialog>
    <div id="toast" className="toast" role="status" aria-live="polite" />
    <div id="audioContainer" hidden />
  </div>;
}

function MainApp() {
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const invite = location.pathname.startsWith('/invite/') ? decodeURIComponent(location.pathname.split('/').pop()) : '';
    document.body.dataset.invite = invite;
    let script;
    loadSocketClient().then(() => {
      if (!active) return;
      script = document.createElement('script');
      script.src = `/app.js?v=${Date.now()}`; script.async = true; document.body.appendChild(script);
    }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; script?.remove(); delete document.body.dataset.invite; };
  }, []);
  return <><AppShell />{error && <div className="toast show error" role="alert">{error}</div>}</>;
}

function RoomVideoTile({ tile }) {
  const video = useRef(null);
  useEffect(() => {
    if (!video.current) return;
    video.current.srcObject = tile.stream;
    video.current.play().catch(() => {});
    return () => { if (video.current) video.current.srcObject = null; };
  }, [tile.stream]);
  return <div className={`video-item ${tile.className || ''}`} id={tile.id} data-user={tile.userId} data-type={tile.mediaType}>
    <video ref={video} autoPlay playsInline muted={tile.local} />
    <div className="video-username">{tile.label}</div>
  </div>;
}

function RoomShell({ roomId, username }) {
  const [members, setMembers] = useState([]);
  const [messages, setMessages] = useState([]);
  const [videoTiles, setVideoTiles] = useState([]);
  const chatList = useRef(null);
  const stickToBottom = useRef(true);
  const restoreScroll = useRef(null);
  useEffect(() => {
    const onUsers = event => {
      const nextMembers = event.detail || [];
      setMembers(nextMembers);
      setVideoTiles(previous => previous.map(tile => {
        if (!tile.userId || tile.local) return tile;
        const member = nextMembers.find(user => user.id === tile.userId);
        return { ...tile, label: `${member?.username || 'Unknown user'}${tile.mediaType === 'screen' ? ' (screen share)' : ''}` };
      }));
    };
    const onVideo = event => {
      const update = event.detail;
      if (!update) return;
      if (update.action === 'remove') setVideoTiles(previous => previous.filter(tile => tile.id !== update.id));
      else if (update.action === 'remove-user') setVideoTiles(previous => previous.filter(tile => tile.userId !== update.userId || (update.mediaType && tile.mediaType !== update.mediaType)));
      else if (update.tile) setVideoTiles(previous => [...previous.filter(tile => tile.id !== update.tile.id), update.tile]);
    };
    const onMessage = event => {
      stickToBottom.current = Boolean(event.detail?.stickToBottom);
      setMessages(previous => [...previous, event.detail.message]);
    };
    const onHistory = event => {
      stickToBottom.current = true;
      setMessages(event.detail?.messages || []);
    };
    const onHistoryPage = event => {
      const page = event.detail?.messages || [];
      const current = chatList.current;
      if (current) restoreScroll.current = { height: current.scrollHeight, top: current.scrollTop };
      setMessages(previous => {
        const known = new Set(previous.map(message => message.id).filter(Boolean));
        return [...page.filter(message => !message.id || !known.has(message.id)), ...previous];
      });
    };
    document.addEventListener('kavare:room-users', onUsers);
    document.addEventListener('kavare:room-message', onMessage);
    document.addEventListener('kavare:room-history', onHistory);
    document.addEventListener('kavare:room-history-page', onHistoryPage);
    document.addEventListener('kavare:room-video', onVideo);
    return () => {
      document.removeEventListener('kavare:room-users', onUsers);
      document.removeEventListener('kavare:room-message', onMessage);
      document.removeEventListener('kavare:room-history', onHistory);
      document.removeEventListener('kavare:room-history-page', onHistoryPage);
      document.removeEventListener('kavare:room-video', onVideo);
    };
  }, []);
  useLayoutEffect(() => {
    const current = chatList.current;
    if (!current) return;
    if (restoreScroll.current) {
      current.scrollTop = restoreScroll.current.top + current.scrollHeight - restoreScroll.current.height;
      restoreScroll.current = null;
    } else if (stickToBottom.current) {
      current.scrollTop = current.scrollHeight;
    }
  }, [messages]);
  return <>
    <nav className="server-rail" aria-label="Servers">
      <div className="rail-mark" title="KAVARE">K</div><div className="rail-divider" />
      <div className="rail-button active" title="Current space"><Icon name="sparkles" /></div>
      <div className="rail-button" title="Friends’ messages"><Icon name="users" /></div>
      <div className="rail-divider" /><div className="rail-button rail-add" title="Add a server"><Icon name="plus" /></div>
      <div className="rail-button" style={{ marginTop: 'auto' }} title="Settings"><Icon name="settings" /></div>
    </nav>
    <aside className="sidebar">
      <div className="room-header"><div className="workspace-switch"><div><h3>KAVARE<small>Friends community</small></h3></div><span className="switch-caret"><Icon name="chevron-down" /></span></div></div>
      <div className="channel-nav">
        <div className="nav-row"><span className="nav-glyph"><Icon name="users" /></span><span>Friends</span></div>
        <div className="nav-row"><span className="nav-glyph"><Icon name="globe" /></span><span>Discover spaces</span></div>
        <div className="nav-section"><span>Text channels</span><em><Icon name="plus" /></em></div>
        <div className="channel-current"><span className="hash">#</span><span>{roomId}</span></div>
        <div className="nav-section"><span>Voice channels</span><em><Icon name="plus" /></em></div>
        <div className="channel-current voice-link"><span className="nav-glyph"><Icon name="headphones" /></span><span>Lounge</span></div>
        <div className="member-heading"><span>Your spaces</span><Icon name="chevron-down" /></div>
        <div className="voice-connected"><span className="status">● VOICE CONNECTED</span><span className="room">Lounge</span><span className="meta">Mic · Audio · Leave</span></div>
      </div>
      <div className="control-panel">
        <div className="my-info"><div className="avatar" /><span>{username}</span></div>
        <div className="buttons">
          <button className="btn btn-webcam" id="webcamBtn" aria-label="Camera off" title="Camera" onClick={() => window.toggleWebcam?.()}><Icon name="video" /><span>Camera</span></button>
          <button className="btn btn-share" id="shareScreenBtn" aria-label="Share screen" title="Share screen" onClick={() => window.toggleScreenShare?.()}><Icon name="monitor-up" /><span>Share screen</span></button>
          <button className="btn btn-mute" id="muteBtn" aria-label="Mic on" title="Mic" onClick={() => window.toggleMute?.()}><Icon name="mic" /><span>Mic on</span></button>
          <button className="btn btn-deafen" id="deafenBtn" aria-label="Audio on" title="Audio" onClick={() => window.toggleDeafen?.()}><Icon name="headphones" /><span>Audio on</span></button>
        </div>
      </div>
    </aside>
    <main className="main-panel">
      <header className="room-topbar">
        <div className="room-title"><span className="topbar-channel-icon">#</span><span>{roomId}<small>A place for conversation</small></span></div>
        <div className="topbar-actions"><span className="topbar-pill"><i /><span id="onlineCount">1 online</span></span><span className="topbar-pill hide-small" id="roomStatus" role="status" aria-live="polite">Connecting…</span></div>
      </header>
      <div className="room-body">
        <div className="chat-area">
          <div id="video-container" className={videoTiles.length ? 'active' : ''}><div className="video-grid" id="videoGrid">{videoTiles.map(tile => <RoomVideoTile key={tile.id} tile={tile} />)}</div><button id="fullscreenBtn" title="Toggle fullscreen" aria-label="Toggle fullscreen"><Icon name="maximize" /></button></div>
          <div className="chat-messages" id="chat-messages" ref={chatList} aria-live="polite">
            {messages.map((message, index) => message.type === 'system'
              ? <div className="msg-system" key={message.id || `system-${index}`}>{message.text}</div>
              : <div className="message" key={message.id || `message-${index}`}><span className="msg-header">{message.username || message.user || 'User'}</span><span>{message.text}</span></div>)}
          </div>
          <div className="pinned-card"><strong><Icon name="pin" /> Pinned messages</strong><p>No pinned messages yet.</p></div>
          <div className="chat-input-wrapper"><form className="composer" id="chatForm"><span className="composer-tool" aria-hidden="true"><Icon name="plus" /></span><input type="text" id="chatInput" className="chat-input" placeholder={`Message #${roomId}`} autoComplete="off" /><span className="composer-tool" aria-hidden="true"><Icon name="smile" /></span><button className="send-button" type="submit" title="Send message" aria-label="Send message"><Icon name="send" /></button></form></div>
        </div>
        <aside className="members-panel">
          <div className="members-header">Members <span>· <span id="memberCount">{members.length.toLocaleString('en-US')}</span></span></div>
          <div className="member-group-label">Online — <span id="membersOnlineCount">{members.length.toLocaleString('en-US')}</span></div>
          <ul id="users" className="user-list members-list">{members.map(member => <li data-id={member.id} key={member.id}><div className="avatar" /><span className="user-name">{member.username}{member.isSelf ? ' (you)' : ''}</span>{member.status?.deafened || member.status?.muted ? <span className={`user-status ${member.status.deafened ? 'deafened' : 'muted'}`} title={member.status.deafened ? 'Audio off' : 'Mic muted'}><Icon name={member.status.deafened ? 'headphones-off' : 'mic-off'} /></span> : null}</li>)}</ul>
        </aside>
      </div>
    </main>
    <div id="audio-container" />
  </>;
}

function LegacyRoom() {
  const [roomId] = useState(() => decodeURIComponent(location.pathname.split('/').pop() || 'room1').slice(0, 100));
  const [username] = useState(() => (new URLSearchParams(location.search).get('user') || `user_${Math.floor(Math.random() * 1000)}`).slice(0, 50));
  const [error, setError] = useState('');
  useEffect(() => {
    document.body.dataset.roomId = roomId;
    document.body.dataset.username = username;
    document.body.classList.add('legacy-room-page');
    const stylesheet = document.createElement('link');
    stylesheet.rel = 'stylesheet'; stylesheet.href = '/room.css'; document.head.appendChild(stylesheet);
    const designStylesheet = document.createElement('link');
    designStylesheet.rel = 'stylesheet'; designStylesheet.href = '/design-system.css'; document.head.appendChild(designStylesheet);
    let active = true;
    let script;
    (async () => {
      await loadSocketClient();
      if (!active) return;
      script = document.createElement('script');
      script.src = `/room.js?v=${Date.now()}`; script.async = true; document.body.appendChild(script);
    })().catch(err => { if (active) setError(err.message); });
    return () => { active = false; script?.remove(); document.body.classList.remove('legacy-room-page'); delete document.body.dataset.roomId; delete document.body.dataset.username; stylesheet.remove(); designStylesheet.remove(); };
  }, [roomId, username]);
  return <><RoomShell roomId={roomId} username={username} />{error && <div className="toast show error" role="alert">{error}</div>}</>;
}

function App() {
  const isApp = location.pathname === '/app' || location.pathname.startsWith('/app/') || location.pathname.startsWith('/invite/');
  const isRoom = location.pathname.startsWith('/room/');
  const [page, setPage] = useState(isApp ? 'loading' : isRoom ? 'room' : 'home');
  const [updateReady, setUpdateReady] = useState(false);
  useEffect(() => { refreshServiceWorker(); }, []);
  useEffect(() => {
    const showUpdate = () => setUpdateReady(true);
    window.addEventListener('kavare:update-ready', showUpdate);
    return () => window.removeEventListener('kavare:update-ready', showUpdate);
  }, []);
  useEffect(() => {
    if (!isApp) return;
    api('/api/me').then(({ user }) => setPage(user ? 'app' : 'auth')).catch(() => setPage('auth'));
  }, [isApp]);
  return <>
    {updateReady && <button className="app-update-banner" type="button" onClick={() => location.reload()}>A new version is ready. Reload to update.</button>}
    {page === 'loading' ? <div className="react-loading">KAVARE</div> : page === 'app' ? <MainApp /> : page === 'room' ? <LegacyRoom /> : page === 'auth' ? <AuthPage /> : <PublicHome />}
  </>;
}

createRoot(document.getElementById('root')).render(<App />);
