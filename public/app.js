(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const icon = (name, className = '') => `<svg class="ui-icon${className ? ` ${className}` : ''}" aria-hidden="true" focusable="false"><use href="/icons.svg#${name}"></use></svg>`;
  const shell = $('.app-shell');
  const modal = $('#modal');
  const modalContent = $('#modalContent');
  const confirmationDialog = $('#confirmationDialog');
  const confirmationContent = $('#confirmationContent');
  const state = { me: null, settings: {}, servers: [], friends: [], requests: [], blockedUsers: [], dms: [], server: null, channel: null, dm: null, mode: 'friends', socket: null, messages: [], pinnedMessages: [], history: null, openThreadId: null, thread: null, threadMessages: [], incomingDmCall: null, callDmId: null, friendTab: 'all', collapsedCategories: new Set(), voiceChannel: null, voiceMembersByChannel: new Map(), localStream: null, cameraStream: null, screenShareStream: null, peers: new Map(), iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], muted: false, deafened: false, cameraTrack: null, screenTrack: null, pendingTrackKinds: new Map(), presentationTiles: new Map(), speakingAnalyzers: new Map(), stageObserver: null, stageResizeHandler: null };
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  function renderMessageText(text, mentions = []) {
    let rendered = escapeHtml(text);
    const protectedHtml = [];
    const hold = html => { const index = protectedHtml.push(html) - 1; return `\uE000${index}\uE001`; };
    rendered = rendered.replace(/```([^]*?)```/g, (_match, code) => hold(`<pre class="message-code"><code>${code.replace(/^\n|\n$/g, '')}</code></pre>`));
    rendered = rendered.replace(/`([^`\n]+)`/g, (_match, code) => hold(`<code class="message-inline-code">${code}</code>`));
    for (const mention of mentions || []) {
      const username = String(mention.username || ''); if (!username) continue;
      const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const matcher = new RegExp(`(^|[^\\p{L}\\p{N}_.-])@(${escaped})(?=$|[^\\p{L}\\p{N}_.-])`, 'giu');
      rendered = rendered.replace(matcher, (_token, prefix, name) => `${prefix}${hold(`<span class="mention">@${name}</span>`)}`);
    }
    rendered = rendered.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_match, label, url) => hold(`<a class="message-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`));
    rendered = rendered.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    rendered = rendered.replace(/__([^_\n]+)__/g, '<u>$1</u>');
    rendered = rendered.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    rendered = rendered.replace(/\|\|([^|\n]+)\|\|/g, (_match, spoiler) => hold(`<span class="message-spoiler" role="button" tabindex="0" aria-label="Reveal spoiler" aria-expanded="false">${spoiler}</span>`));
    rendered = rendered.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    rendered = rendered.replace(/\uE000(\d+)\uE001/g, (_match, index) => protectedHtml[Number(index)] || '');
    return rendered;
  }
  const initials = value => [...String(value || '?').trim()][0]?.toUpperCase() || '?';
  const compareMessages = (a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id));
  const avatarFace = user => user?.avatarUrl ? `<img src="${escapeHtml(user.avatarUrl)}" alt="${escapeHtml(displayName(user))}" loading="lazy">` : escapeHtml(initials(user?.displayName || user?.username));
  const avatar = (user, cls = '') => `<span class="avatar ${cls}" style="background:${/^#[\da-f]{6}$/i.test(user?.avatarColor || '') ? user.avatarColor : '#1f514b'}">${avatarFace(user)}</span>`;
  const displayName = user => user?.displayName || user?.username || 'User';
  const dmLabel = dm => dm?.name || (dm?.isGroup ? (dm.users || []).map(displayName).join(' and ') : displayName(dm?.user));
  const dmAvatarUser = dm => dm?.isGroup ? { displayName: dm.name || 'Group', avatarColor: '#225850' } : dm?.user;
  let toastTimer;
  function rescheduleMuteExpiry() {
    clearTimeout(state.muteExpiryTimer);
    const expiries = [
      ...state.servers.filter(server => server.muted && server.mutedUntil > Date.now()).map(server => server.mutedUntil),
      ...state.servers.flatMap(server => server.channels).filter(channel => channel.muted && channel.mutedUntil > Date.now()).map(channel => channel.mutedUntil)
    ];
    if (expiries.length) state.muteExpiryTimer = setTimeout(() => refresh().catch(() => {}), Math.max(0, Math.min(...expiries) - Date.now() + 250));
  }
  function toast(message, error = false) { const el = $('#toast'); el.textContent = message; el.classList.toggle('error', error); el.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2600); }
  function notifyDesktop(title, body) {
    const prefs = state.settings.notifications || {};
    if (!prefs.desktopNotifications || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try { const notice = new Notification(title, { body, tag: `kavare-${Date.now()}` }); notice.onclick = () => { window.focus(); notice.close(); }; } catch { /* browser notifications can be unavailable in the current context */ }
  }
  async function api(url, options = {}) {
    const response = await fetch(url, { credentials: 'same-origin', ...options, headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) } });
    let data = {}; try { data = await response.json(); } catch { /* empty response */ }
    if (!response.ok) throw new Error(data.error || 'Request failed.');
    return data;
  }
  async function loadIceServers() {
    const config = await api('/api/rtc-config');
    if (!Array.isArray(config.iceServers) || !config.iceServers.length) throw new Error('Call connection settings are unavailable.');
    state.iceServers = config.iceServers;
  }
  const json = body => JSON.stringify(body);
  function releaseOpenThread() { if (state.openThreadId) state.socket?.emit('leaveThread', { threadId: state.openThreadId }); state.openThreadId = null; state.thread = null; state.threadMessages = []; }
  function openModal(title, description, body, submitLabel = 'Save', onSubmit = null) {
    releaseOpenThread();
    modal.classList.remove('thread-modal', 'settings-modal', 'standard-dialog', 'form-dialog');
    modal.classList.add(onSubmit ? 'form-dialog' : 'standard-dialog');
    if (modal.open) modal.close();
    modalContent.innerHTML = `<h2 class="modal-title">${escapeHtml(title)}</h2><p class="modal-description">${escapeHtml(description || '')}</p>${body}<div class="modal-error" hidden></div>${onSubmit ? `<div class="modal-actions"><button class="modal-button primary" type="submit" form="modalForm">${escapeHtml(submitLabel)}</button></div>` : ''}`;
    if (onSubmit) {
      const form = document.createElement('form'); form.id = 'modalForm'; form.addEventListener('submit', async event => { event.preventDefault(); const error = $('.modal-error', modalContent); error.hidden = true; const button = $('button[type=submit]', modalContent); button.disabled = true; try { await onSubmit(new FormData(form)); modal.close(); } catch (reason) { error.textContent = reason.message; error.hidden = false; } finally { button.disabled = false; } });
      // Move controls into a real form without nesting another form.
      const fields = [...modalContent.children].filter(el => el.tagName !== 'H2' && el.tagName !== 'P' && el.className !== 'modal-error' && el.className !== 'modal-actions');
      fields.forEach(el => form.appendChild(el));
      const actions = $('.modal-actions', modalContent); if (actions) form.appendChild(actions);
      modalContent.appendChild(form);
    }
    modal.showModal();
  }
  function decisionDialog(title, description, { inputLabel = '', initialValue = '', submitLabel = 'Continue', danger = false } = {}) {
    if (confirmationDialog.open) return Promise.resolve(inputLabel ? null : false);
    return new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        if (confirmationDialog.open) confirmationDialog.close();
        resolve(value);
      };
      confirmationContent.innerHTML = `<h2 id="decisionTitle" class="modal-title">${escapeHtml(title)}</h2><p class="modal-description">${escapeHtml(description)}</p><form id="decisionForm">${inputLabel ? `<label class="field-label">${escapeHtml(inputLabel)}<textarea class="modal-textarea" name="decisionValue" maxlength="4000">${escapeHtml(initialValue)}</textarea></label>` : ''}<div class="modal-actions"><button class="modal-button" type="button" data-decision-cancel>Cancel</button><button class="modal-button primary${danger ? ' danger' : ''}" type="submit">${escapeHtml(submitLabel)}</button></div></form>`;
      const form = $('#decisionForm', confirmationContent);
      form.addEventListener('submit', event => { event.preventDefault(); finish(inputLabel ? form.elements.decisionValue.value : true); }, { once: true });
      $('[data-decision-cancel]', confirmationContent).onclick = () => finish(inputLabel ? null : false);
      $('#decisionClose').onclick = () => finish(inputLabel ? null : false);
      confirmationDialog.oncancel = event => { event.preventDefault(); finish(inputLabel ? null : false); };
      confirmationDialog.onclose = () => { if (!settled) { settled = true; resolve(inputLabel ? null : false); } };
      confirmationDialog.classList.toggle('danger-dialog', danger);
      confirmationDialog.showModal();
      (inputLabel ? $('textarea', form) : $('[data-decision-cancel]', form))?.focus();
    });
  }
  const confirmAction = (description, options = {}) => decisionDialog(options.title || 'Please confirm', description, { ...options, submitLabel: options.submitLabel || 'Continue' });
  const promptAction = (title, description, initialValue = '') => decisionDialog(title, description, { inputLabel: 'Message', initialValue, submitLabel: 'Save' });
  const field = (label, name, placeholder = '', type = 'text', value = '') => `<label class="field-label">${escapeHtml(label)}<input class="modal-input" name="${escapeHtml(name)}" type="${type}" placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(value)}" required></label>`;
  function currentServer() { return state.servers.find(item => item.id === state.server?.id) || null; }
  function canManagePermission(permission) { const server = currentServer(); return Boolean(server && state.me && (server.ownerId === state.me.id || server.roles.some(role => role.permissions?.includes(permission) && server.memberRoleIds?.includes(role.id)))); }
  function canManage() { return ['manageChannels', 'manageRoles', 'manageMembers', 'manageMessages', 'invite'].some(canManagePermission); }
  function setMobileOpen(open) { shell.classList.toggle('view-open', open); }
  function setAppRoute(path, replace = false) {
    if (!location.pathname.startsWith('/app') || location.pathname === path) return;
    history[replace ? 'replaceState' : 'pushState']({}, '', `${path}${location.search}`);
  }
  function render() {
    renderRail(); renderSidebar(); renderAccount(); renderHeader(); renderFriends(); renderMembers();
    const isFriends = state.mode === 'friends';
    $('#friendsView').hidden = !isFriends; $('#channelView').hidden = isFriends; $('#membersPanel').hidden = isFriends || state.mode === 'dm';
    const voiceRoom = state.mode === 'channel' && state.channel?.type === 'voice';
    const emptyServer = state.mode === 'channel' && !state.channel;
    $('#channelEmptyState').hidden = !emptyServer;
    $('#emptyCreateChannel').hidden = !canManagePermission('manageChannels');
    $('#messages').hidden = voiceRoom || emptyServer;
    $('#typingIndicator').hidden = voiceRoom || emptyServer || $('#typingIndicator').hidden;
    $('#pinnedWrap').hidden = voiceRoom || emptyServer || $('#pinnedWrap').hidden;
    $('#replyBanner').hidden = voiceRoom || emptyServer || $('#replyBanner').hidden;
    $('#messageForm').hidden = voiceRoom || emptyServer;
    $('.chat-footer-line').hidden = voiceRoom || emptyServer;
    $('#videoStage').classList.toggle('voice-channel-stage', voiceRoom);
    $('#videoStage').classList.toggle('voice-channel-preview', Boolean(state.voiceChannel && !voiceRoom && state.mode === 'channel'));
    $('.main-view').classList.toggle('friends-mode', isFriends || state.mode === 'dm');
    if (state.mode === 'channel' && state.channel?.type === 'text') renderMessages();
    if (state.mode === 'channel' && state.channel?.type === 'voice') renderVoiceMembers();
    else if (state.callDmId) renderVoiceMembers();
    if (state.mode === 'dm') renderMessages();
  }
  function renderRail() {
    $('#serverRail').innerHTML = state.servers.map(server => `<button class="server-button ${state.server?.id === server.id && state.mode !== 'friends' ? 'active' : ''} ${server.muted ? 'muted' : ''}" data-server="${escapeHtml(server.id)}" title="${escapeHtml(server.name)}${server.muted ? ' · notifications muted' : ''}">${server.iconUrl ? `<img src="${escapeHtml(server.iconUrl)}" alt="">` : escapeHtml(server.icon || initials(server.name))}</button>`).join('');
    $$('.server-button').forEach(button => button.onclick = () => selectServer(button.dataset.server));
  }
  function renderSidebar() {
    const server = currentServer();
    const inServer = state.mode === 'channel';
    $('#activeServerName').textContent = inServer ? (server?.name || 'Your spaces') : state.mode === 'dm' ? 'Direct messages' : 'Friends';
    $('#activeServerIcon').innerHTML = inServer ? server?.iconUrl ? `<img src="${escapeHtml(server.iconUrl)}" alt="">` : escapeHtml(server?.icon || 'K') : icon(state.mode === 'dm' ? 'message-square' : 'users');
    $('#friendsNav').hidden = inServer;
    $('#dmNavCaption').hidden = inServer; $('#dmList').hidden = inServer;
    $('#textChannelsCaption').hidden = !inServer; $('#textChannels').hidden = !inServer;
    $('#voiceChannelsCaption').hidden = !inServer; $('#voiceChannels').hidden = !inServer;
    $('#friendsNav').classList.toggle('active', state.mode === 'friends');
    $('#friendCount').textContent = state.friends.length ? String(state.friends.length) : '';
    renderChannelGroups(server, 'text', $('#textChannels')); renderChannelGroups(server, 'voice', $('#voiceChannels'));
    $$('#textChannels [data-channel]').forEach(button => button.onclick = () => selectChannel(button.dataset.channel));
    $$('#voiceChannels [data-voice]').forEach(button => button.onclick = () => joinVoice(button.dataset.voice));
    $$('.category-toggle').forEach(button => button.onclick = () => { const id = button.dataset.categoryToggle; state.collapsedCategories.has(id) ? state.collapsedCategories.delete(id) : state.collapsedCategories.add(id); renderSidebar(); });
    $$('.category-settings').forEach(button => button.onclick = event => { event.stopPropagation(); manageCategory(button.dataset.categorySettings); });
    $('#dmList').innerHTML = state.dms.map(dm => `<button class="dm-link ${state.dm?.id === dm.id && state.mode === 'dm' ? 'active' : ''} ${dm.unreadCount ? 'unread' : ''}" data-dm="${escapeHtml(dm.id)}">${avatar(dmAvatarUser(dm))}<span class="link-label">${escapeHtml(dmLabel(dm))}</span>${dm.unreadCount ? `<span class="unread-count">${dm.unreadCount > 99 ? '99+' : dm.unreadCount}</span>` : ''}</button>`).join('') || '<div class="side-empty">No direct messages yet.</div>';
    $$('#dmList [data-dm]').forEach(button => button.onclick = () => selectDm(button.dataset.dm));
    $$('.manager-only').forEach(button => button.hidden = !server || !canManage());
    ['addTextChannel', 'addVoiceChannel', 'addTextCategory', 'addVoiceCategory'].forEach(id => { const button = $(`#${id}`); if (button) button.hidden = !canManagePermission('manageChannels'); });
    const voiceActive = Boolean(state.voiceChannel || state.callDmId);
    $('#voiceCard').hidden = !voiceActive;
    if (state.voiceChannel || state.callDmId) $('#voiceChannelName').textContent = state.voiceChannel?.name || `Call with ${dmLabel(state.dms.find(item => item.id === state.callDmId) || state.dm)}`;
    $('#voiceCardLabel').textContent = state.callDmId ? 'PRIVATE CALL ACTIVE' : 'VOICE CONNECTED';
    $('#voiceMute').classList.toggle('active', state.muted); $('#voiceMute').innerHTML = icon(state.muted ? 'mic-off' : 'mic'); $('#voiceMute').title = state.muted ? 'Turn microphone on' : 'Mute microphone';
    $('#voiceDeafen').classList.toggle('active', state.deafened); $('#voiceDeafen').innerHTML = icon(state.deafened ? 'headphones-off' : 'headphones'); $('#voiceDeafen').title = state.deafened ? 'Turn audio on' : 'Deafen';
    $('#voiceMute').setAttribute('aria-label', $('#voiceMute').title); $('#voiceDeafen').setAttribute('aria-label', $('#voiceDeafen').title);
    $('#voiceCamera').classList.toggle('active', Boolean(state.cameraTrack)); $('#voiceShare').classList.toggle('active', Boolean(state.screenTrack));
    const roomMembers = state.voiceChannel
      ? (state.voiceMembersByChannel.get(state.voiceChannel.id) || [])
      : [...state.peers.entries()].map(([socketId, peer]) => ({ socketId, user: peer.user }));
    const otherMembers = roomMembers.filter(member => member?.user?.id && member.user.id !== state.me?.id);
    const membersEl = $('#voiceCardMembers');
    membersEl.hidden = otherMembers.length === 0;
    membersEl.innerHTML = otherMembers.map(member => {
      const name = displayName(member.user);
      const status = member.deafened ? ' · deafened' : member.muted ? ' · muted' : '';
      const badge = member.deafened ? `<i aria-hidden="true">${icon('headphones-off')}</i>` : member.muted ? `<i aria-hidden="true">${icon('mic-off')}</i>` : '';
      const media = `${member.cameraOn ? `<i class="camera-on" title="Camera on">${icon('video')}</i>` : ''}${member.screenSharing ? `<i class="screen-on" title="Sharing screen">${icon('monitor-up')}</i>` : ''}`;
      return `<button type="button" class="voice-card-member" data-voice-profile="${escapeHtml(member.user.id)}" title="${escapeHtml(name + status)}" aria-label="${escapeHtml(name + status)}">${avatar(member.user)}<span>${escapeHtml(name)}</span>${badge}${media}</button>`;
    }).join('');
    $$('[data-voice-profile]', membersEl).forEach(button => button.onclick = () => showUserProfile(button.dataset.voiceProfile));
  }
  function renderChannelGroups(server, type, container) {
    if (!server) { container.innerHTML = ''; return; }
    const categories = server.channels.filter(item => item.type === 'category' && item.channelType === type).sort((a, b) => a.position - b.position);
    const channels = server.channels.filter(item => item.type === type).sort((a, b) => a.position - b.position);
    const groups = categories.map(category => ({ category, channels: channels.filter(channel => channel.categoryId === category.id) }));
    const ungrouped = channels.filter(channel => !categories.some(category => category.id === channel.categoryId));
    if (ungrouped.length) groups.push({ category: { id: '', name: 'Uncategorized' }, channels: ungrouped, ungrouped: true });
    container.innerHTML = groups.map(group => {
      const id = group.category.id; const collapsed = state.collapsedCategories.has(id);
      const heading = group.ungrouped ? '' : `<div class="category-heading"><button class="category-toggle" type="button" data-category-toggle="${escapeHtml(id)}"><span class="category-caret ${collapsed ? 'collapsed' : ''}">${icon('chevron-down')}</span>${escapeHtml(group.category.name)}</button>${canManagePermission('manageChannels') ? `<button class="category-settings" type="button" data-category-settings="${escapeHtml(id)}" title="Edit category" aria-label="Edit category">${icon('more-horizontal')}</button>` : ''}</div>`;
      const items = group.channels.map(channel => {
        if (type === 'text') return `<button class="channel-link ${state.channel?.id === channel.id && state.mode === 'channel' ? 'active' : ''} ${channel.unreadCount ? 'unread' : ''} ${channel.muted ? 'muted' : ''}" data-channel="${escapeHtml(channel.id)}" title="${channel.muted ? 'Channel notifications are muted' : ''}"><span class="channel-symbol">${channel.muted ? icon('bell-off') : icon('hash')}</span><span class="link-label">${escapeHtml(channel.name)}</span>${channel.unreadCount ? `<span class="unread-count">${channel.unreadCount > 99 ? '99+' : channel.unreadCount}</span>` : ''}</button>`;
      const members = state.voiceMembersByChannel.get(channel.id) || [];
        return `<div class="voice-channel-item"><button class="channel-link voice ${state.voiceChannel?.id === channel.id ? 'active' : ''}" data-voice="${escapeHtml(channel.id)}"><span class="channel-symbol">${icon('headphones')}</span><span class="link-label">${escapeHtml(channel.name)}</span>${members.length ? `<span class="voice-member-count">${members.length}</span>` : ''}</button>${members.length ? `<div class="voice-channel-members">${members.map(member => `<button type="button" class="voice-channel-member" data-member="${escapeHtml(member.user.id)}" title="${escapeHtml(displayName(member.user))}${member.muted ? ' · muted' : ''}${member.deafened ? ' · deafened' : ''}">${avatar(member.user)}<span>${escapeHtml(displayName(member.user))}</span><span class="voice-status-icons">${member.muted ? icon('mic-off') : ''}${member.deafened ? icon('headphones-off') : ''}${member.cameraOn ? icon('video') : ''}${member.screenSharing ? icon('monitor-up') : ''}</span></button>`).join('')}</div>` : ''}</div>`;
      }).join('');
      return `<div class="channel-group">${heading}<div class="category-channel-list" ${collapsed ? 'hidden' : ''}>${items || (!group.ungrouped ? '<div class="side-empty">No channels yet.</div>' : '')}</div></div>`;
    }).join('');
    $$('.voice-channel-member').forEach(button => button.onclick = event => { event.stopPropagation(); showUserProfile(button.dataset.member); });
  }
  function renderAccount() {
    $('#accountName').textContent = displayName(state.me); $('#accountAvatar').innerHTML = avatarFace(state.me);
    $('#accountAvatar').style.background = state.me.avatarColor || '#1f514b';
    const inVoice = Boolean(state.voiceChannel || state.callDmId);
    const availability = ({ online: 'Online', idle: 'Idle', dnd: 'Do not disturb', invisible: 'Invisible', offline: 'Offline' })[state.me.availability || state.me.status] || 'Offline';
    $('#accountStatus').textContent = inVoice ? state.muted && state.deafened ? 'In voice · mic and audio off' : state.muted ? 'In voice · muted' : state.deafened ? 'In voice · deafened' : 'In voice' : availability;
    $('#voiceMute').classList.toggle('active', state.muted); $('#voiceMute').innerHTML = icon(state.muted ? 'mic-off' : 'mic'); $('#voiceMute').title = state.muted ? 'Turn microphone on' : 'Mute microphone'; $('#voiceMute').setAttribute('aria-label', $('#voiceMute').title);
    $('#voiceDeafen').classList.toggle('active', state.deafened); $('#voiceDeafen').innerHTML = icon(state.deafened ? 'headphones-off' : 'headphones'); $('#voiceDeafen').title = state.deafened ? 'Turn audio on' : 'Deafen'; $('#voiceDeafen').setAttribute('aria-label', $('#voiceDeafen').title);
  }
  function renderHeader() {
    const isFriends = state.mode === 'friends';
    const target = state.mode === 'dm' ? state.dm?.user : null;
    const title = isFriends ? 'Friends' : state.mode === 'dm' ? dmLabel(state.dm) : state.channel?.name || currentServer()?.name || 'KAVARE';
    $('#viewTitle').textContent = title; $('#channelGlyph').innerHTML = icon(isFriends || state.mode === 'dm' ? 'users' : state.channel?.type === 'voice' ? 'headphones' : 'hash');
    $('#viewSubtitle').textContent = isFriends ? 'Your people are right here.' : state.mode === 'dm' ? (state.dm?.isGroup ? `Group chat · ${state.dm.memberIds.length} member` : 'Direct message') : (state.channel?.topic || currentServer()?.description || 'A place for good conversations');
    $('#inviteButton').hidden = isFriends || state.mode === 'dm' || !canManagePermission('invite'); $('#serverSettingsButton').hidden = isFriends || state.mode === 'dm' || !canManagePermission('manageChannels');
    $('#channelSettingsButton').hidden = state.mode !== 'channel' || !state.channel || !canManagePermission('manageChannels');
    $('#channelNotificationsButton').hidden = state.mode !== 'channel' || state.channel?.type !== 'text'; $('#channelNotificationsButton').innerHTML = icon(state.channel?.muted ? 'bell-off' : 'bell'); $('#channelNotificationsButton').classList.toggle('active', Boolean(state.channel?.muted)); $('#channelNotificationsButton').title = state.channel?.muted ? 'Enable channel notifications' : 'Mute channel'; $('#channelNotificationsButton').setAttribute('aria-label', $('#channelNotificationsButton').title);
    $('#dmSettingsButton').hidden = state.mode !== 'dm' || !state.dm?.isGroup;
    const activeDm = state.mode === 'dm' && state.dm;
    $('#dmVoiceCall').hidden = !activeDm; $('#dmVideoCall').hidden = !activeDm;
    const invite = state.incomingDmCall && state.incomingDmCall.dmId === state.dm?.id && activeDm;
    $('#dmCallInvite').hidden = !invite;
    if (invite) $('#dmCallInviteText').textContent = `${displayName(state.incomingDmCall.user)} ${state.incomingDmCall.video ? 'video' : 'voice'} call from`;
    $('#messageInput').placeholder = state.mode === 'dm' ? `Message in ${dmLabel(state.dm)}` : `Message in #${state.channel?.name || ''}`;
    $('#videoStage').hidden = !(state.voiceChannel || state.callDmId);
    $('#videoStage').classList.toggle('voice-channel-stage', Boolean(state.voiceChannel));
    $('#videoStage').classList.toggle('private-call-stage', Boolean(state.callDmId));
    $('#videoStage').classList.toggle('voice-channel-preview', Boolean(state.voiceChannel && !(state.mode === 'channel' && state.channel?.type === 'voice') && state.mode === 'channel'));
  }
  function renderMembers() {
    const server = currentServer(); const members = server?.members || [];
    $('#memberCount').textContent = members.length; $('#onlineCount').textContent = members.filter(m => m.status === 'online').length;
    $('#membersList').innerHTML = members.map(user => `<button class="member-row" type="button" data-member="${escapeHtml(user.id)}">${avatar(user)}<span class="member-name">${escapeHtml(displayName(user))}</span>${server.ownerId === user.id ? '<span class="member-role">Owner</span>' : ''}</button>`).join('');
    $$('#membersList [data-member]').forEach(button => button.onclick = () => showUserProfile(button.dataset.member));
  }
  function renderVoiceMembers() {
    const members = state.voiceChannel
      ? state.voiceMembersByChannel.get(state.voiceChannel.id) || []
      : state.callDmId ? [{ socketId: 'self', user: state.me, muted: state.muted, deafened: state.deafened, cameraOn: Boolean(state.cameraTrack), screenSharing: Boolean(state.screenTrack) }, ...[...state.peers.entries()].map(([socketId, peer]) => ({ socketId, user: peer.user, muted: peer.muted, deafened: peer.deafened, cameraOn: peer.cameraOn, screenSharing: peer.screenSharing }))] : [];
    const grid = $('#videoGrid');
    const roomName = state.voiceChannel?.name || (state.callDmId ? dmLabel(state.dms.find(item => item.id === state.callDmId) || state.dm) : 'Voice channel');
    $('#voiceRoomTitle').textContent = roomName;
    $('#voiceRoomHeaderChannel').textContent = roomName;
    $('#voiceRoomCount').textContent = `${members.length} ${members.length === 1 ? 'participant' : 'participants'}`;
    const peers = [...state.peers.values()];
    const reconnecting = peers.some(peer => peer.pc.connectionState === 'disconnected');
    const connecting = peers.some(peer => peer.pc.connectionState !== 'connected' && peer.pc.connectionState !== 'disconnected');
    $('#voiceRoomStatus').textContent = reconnecting ? 'Reconnecting…' : connecting ? 'Connecting…' : 'Voice connected';
    $('#voiceRoomStatus').classList.toggle('is-connecting', reconnecting || connecting);
    $('.voice-room-live-dot').classList.toggle('is-connecting', connecting);
    const activeKeys = new Set(members.map(member => member.socketId || member.user.id));
    $$('[data-voice-member]', grid).forEach(tile => { if (!activeKeys.has(tile.dataset.voiceMember)) tile.remove(); });
    members.forEach(member => {
      const key = member.socketId || member.user.id;
      let tile = $(`[data-voice-member="${CSS.escape(key)}"]`, grid);
      if (!tile) {
        tile = document.createElement('article'); tile.className = 'voice-stage-tile'; tile.dataset.voiceMember = key;
        tile.innerHTML = `<div class="voice-stage-visual"><div class="voice-stage-avatar">${avatar(member.user, 'voice-stage-face')}</div><video autoplay playsinline hidden></video><span class="voice-stage-speaking" aria-hidden="true"></span></div><div class="voice-stage-meta"><button class="voice-stage-name" type="button" data-voice-profile></button><span class="voice-stage-badges"></span></div>`;
        grid.appendChild(tile);
      }
      tile.dataset.userId = member.user.id;
      const name = $('.voice-stage-name', tile);
      name.textContent = `${displayName(member.user)}${member.user.id === state.me?.id ? ' · You' : ''}`;
      name.onclick = () => showUserProfile(member.user.id);
      const badges = $('.voice-stage-badges', tile);
      badges.innerHTML = `${member.muted ? `<span class="voice-stage-badge" title="Microphone muted" aria-label="Microphone muted">${icon('mic-off')}</span>` : ''}${member.deafened ? `<span class="voice-stage-badge" title="Deafened" aria-label="Deafened">${icon('headphones-off')}</span>` : ''}${member.cameraOn ? `<span class="voice-stage-badge" title="Camera on" aria-label="Camera on">${icon('video')}</span>` : ''}${member.screenSharing ? `<span class="voice-stage-badge is-sharing" title="Sharing screen" aria-label="Sharing screen">${icon('monitor-up')}</span>` : ''}`;
      const peer = member.user.id === state.me?.id ? null : state.peers.get(member.socketId);
      const remoteCamera = peer && [...peer.remoteTracks.values()].find(media => media.source === 'camera' && media.track.readyState === 'live');
      const cameraTrack = member.user.id === state.me?.id ? state.cameraTrack : remoteCamera?.track;
      const cameraStream = member.user.id === state.me?.id ? state.cameraStream || state.localStream : remoteCamera?.stream;
      const video = $('video', tile);
      const cameraOn = member.cameraOn ?? peer?.cameraOn ?? Boolean(cameraTrack);
      const hasVideo = Boolean(cameraTrack && cameraTrack.readyState === 'live' && !cameraTrack.muted && cameraOn);
      if (hasVideo && video._boundTrack !== cameraTrack) { video.srcObject = cameraStream || new MediaStream([cameraTrack]); video._boundTrack = cameraTrack; }
      if (!hasVideo) { video.pause(); video.srcObject = null; video._boundTrack = null; }
      video.muted = member.user.id === state.me?.id;
      video.hidden = !hasVideo;
      tile.classList.toggle('has-video', hasVideo);
      tile.classList.toggle('is-speaking', Boolean(member.speaking));
    });
    const presentation = $('#voicePresentation');
    const presentationRoot = $('#voicePresentations');
    const activePresentations = [];
    members.forEach(member => {
      const key = member.socketId || member.user.id;
      const peer = member.user.id === state.me?.id ? null : state.peers.get(member.socketId);
      const remoteShare = peer && [...peer.remoteTracks.values()].find(media => media.source === 'screen' && media.track.readyState === 'live');
      const track = member.user.id === state.me?.id ? state.screenTrack : remoteShare?.track;
      const screenSharing = member.screenSharing ?? peer?.screenSharing ?? false;
      if (screenSharing && track?.readyState === 'live' && !track.muted) activePresentations.push({ key, user: member.user, track, stream: member.user.id === state.me?.id ? state.screenShareStream : remoteShare.stream });
    });
    const presentationKeys = new Set(activePresentations.map(item => item.key));
    for (const [key, tile] of state.presentationTiles) if (!presentationKeys.has(key)) { const video = $('video', tile); video.pause(); video.srcObject = null; tile.remove(); state.presentationTiles.delete(key); }
    activePresentations.forEach(item => {
      let tile = state.presentationTiles.get(item.key);
      if (!tile) { tile = document.createElement('article'); tile.className = 'voice-presentation-tile'; tile.innerHTML = `<video autoplay playsinline></video><div class="voice-presentation-caption"><span class="voice-presentation-live-dot" />${escapeHtml(displayName(item.user))}<span>is presenting</span></div>`; state.presentationTiles.set(item.key, tile); presentationRoot.appendChild(tile); }
      const video = $('video', tile);
      if (video._boundTrack !== item.track) { video.srcObject = item.stream || new MediaStream([item.track]); video._boundTrack = item.track; }
      video.muted = true;
    });
    presentation.hidden = activePresentations.length === 0;
    $('.voice-stage-content').classList.toggle('is-presenting', activePresentations.length > 0);
    $('#videoStage').hidden = false;
    layoutVoiceStage();
    renderStageControls();
  }
  function layoutVoiceStage() {
    const grid = $('#videoGrid');
    if (!grid || (!state.voiceChannel && !state.callDmId)) return;
    const count = state.voiceChannel ? state.voiceMembersByChannel.get(state.voiceChannel.id)?.length || 0 : state.peers.size + 1;
    const width = Math.max(1, grid.clientWidth);
    const height = Math.max(1, grid.clientHeight);
    let columns = 1; let bestArea = 0;
    if (count > 1) for (let candidate = 1; candidate <= Math.min(count, 8); candidate++) {
      const rows = Math.ceil(count / candidate);
      const tileWidth = Math.min(width / candidate, (height / rows) * 1.6);
      const area = tileWidth * (tileWidth / 1.6);
      if (area > bestArea) { bestArea = area; columns = candidate; }
    }
    const presenting = !$('#voicePresentation').hidden;
    const rows = Math.max(1, Math.ceil(count / columns));
    grid.style.gridTemplateColumns = presenting ? 'none' : count === 1 ? 'minmax(0, var(--voice-single-max, 860px))' : `repeat(${columns}, minmax(0, 1fr))`;
    const preview = $('#videoStage').classList.contains('voice-channel-preview');
    const minTileHeight = preview ? (matchMedia('(max-width: 760px)').matches ? 76 : 96) : (matchMedia('(max-width: 760px)').matches ? 130 : 170);
    grid.style.gridTemplateRows = presenting ? 'minmax(0, 1fr)' : `repeat(${rows}, minmax(${minTileHeight}px, 1fr))`;
    grid.style.setProperty('--voice-columns', String(columns));
    grid.style.setProperty('--voice-single-max', `${Math.min(900, width, height * 1.6)}px`);
  }
  function observeVoiceStage() {
    const stage = $('#videoStage');
    if (!stage) return;
    if (window.ResizeObserver) {
      state.stageObserver = new ResizeObserver(() => layoutVoiceStage());
      state.stageObserver.observe(stage);
      state.stageObserver.observe($('#videoGrid'));
    } else {
      state.stageResizeHandler = () => layoutVoiceStage();
      window.addEventListener('resize', state.stageResizeHandler, { passive: true });
    }
  }
  function renderStageControls() {
    const voiceRoom = Boolean(state.voiceChannel || state.callDmId);
    $('#stageMute').classList.toggle('active', state.muted); $('#stageMute').innerHTML = `${icon(state.muted ? 'mic-off' : 'mic')}<span>${state.muted ? 'Unmute' : 'Mute'}</span>`; $('#stageMute').title = state.muted ? 'Turn microphone on' : 'Mute microphone'; $('#stageMute').setAttribute('aria-label', $('#stageMute').title);
    $('#stageDeafen').classList.toggle('active', state.deafened); $('#stageDeafen').innerHTML = `${icon(state.deafened ? 'headphones-off' : 'headphones')}<span>${state.deafened ? 'Undeafen' : 'Deafen'}</span>`; $('#stageDeafen').title = state.deafened ? 'Turn audio on' : 'Deafen'; $('#stageDeafen').setAttribute('aria-label', $('#stageDeafen').title);
    $('#stageCamera').classList.toggle('active', Boolean(state.cameraTrack?.readyState === 'live')); $('#stageCamera').innerHTML = `${icon('video')}<span>${state.cameraTrack ? 'Stop camera' : 'Camera'}</span>`; $('#stageCamera').title = state.cameraTrack ? 'Turn camera off' : 'Turn camera on'; $('#stageCamera').setAttribute('aria-label', $('#stageCamera').title);
    $('#stageShare').classList.toggle('active', Boolean(state.screenTrack?.readyState === 'live')); $('#stageShare').innerHTML = `${icon('monitor-up')}<span>${state.screenTrack ? 'Stop sharing' : 'Share screen'}</span>`; $('#stageShare').title = state.screenTrack ? 'Stop screen sharing' : 'Share screen'; $('#stageShare').setAttribute('aria-label', $('#stageShare').title);
    $('#stageVoiceSettings').hidden = !voiceRoom;
    $('#stageLeave').hidden = !voiceRoom;
  }
  function knownUser(userId) {
    return [state.me, ...state.friends, ...state.blockedUsers, ...state.requests.map(item => item.user), ...(state.server?.members || []), ...state.dms.flatMap(dm => [dm.user, ...(dm.users || [])])].find(user => user?.id === userId);
  }
  function showUserProfile(userId) {
    const user = knownUser(userId); if (!user) return;
    const server = currentServer(); const member = server?.members.find(item => item.id === userId);
    const isServerOwner = server?.ownerId === state.me?.id;
    const isSelf = userId === state.me?.id; const isFriend = state.friends.some(item => item.id === userId);
    const isBlocked = state.blockedUsers.some(item => item.id === userId); const request = state.requests.find(item => item.user.id === userId);
    const status = ({ online: 'Online', idle: 'Idle', dnd: 'Do not disturb', invisible: 'Invisible', offline: 'Offline' })[user.status] || 'Offline';
    const roles = member?.roleIds?.map(id => server.roles.find(role => role.id === id)?.name).filter(Boolean) || [];
    const actions = [
      isSelf ? '<button id="profileEditButton" class="modal-button primary" type="button">Edit profile</button>' : '',
      !isSelf && isFriend ? '<button id="profileMessageButton" class="modal-button primary" type="button">Message</button>' : '',
      !isSelf && !isFriend && !isBlocked && !request ? '<button id="profileFriendButton" class="modal-button primary" type="button">Add friend</button>' : '',
      !isSelf && request ? '<button id="profileAcceptButton" class="modal-button primary" type="button">Accept request</button>' : '',
      !isSelf && !isBlocked ? '<button id="profileBlockButton" class="modal-button danger" type="button">Block</button>' : '',
      !isSelf && isBlocked ? '<button id="profileUnblockButton" class="modal-button" type="button">Unblock</button>' : '',
      isServerOwner && member && member.id !== state.me.id ? '<button id="transferServerOwnershipButton" class="modal-button danger" type="button">Transfer server ownership</button>' : '',
      member && member.id !== state.me.id && canManagePermission('manageRoles') ? '<button id="memberRolesButton" class="modal-button" type="button">Manage roles</button>' : '',
      member && member.id !== state.me.id && member.id !== server.ownerId && canManagePermission('manageMembers') ? '<button id="kickMemberButton" class="modal-button" type="button">Kick from server</button><button id="banMemberButton" class="modal-button danger" type="button">Ban from server</button>' : ''
    ].join('');
    openModal(displayName(user), `@${user.username}`, `<div class="profile-card">${avatar(user, 'profile-avatar')}<div><strong>${escapeHtml(displayName(user))}</strong><small class="profile-presence">${escapeHtml(status)}</small></div></div><p class="profile-about">${escapeHtml(user.about || 'This user has not added a bio yet.')}</p>${roles.length ? `<div class="profile-roles">${roles.map(name => `<span>${escapeHtml(name)}</span>`).join('')}</div>` : ''}<div class="modal-actions profile-actions">${actions || '<span class="side-empty">No actions available.</span>'}</div>`);
    $('#profileEditButton')?.addEventListener('click', () => { modal.close(); $('#userSettingsButton').click(); });
    $('#profileMessageButton')?.addEventListener('click', () => { modal.close(); openDmWith(userId); });
    $('#profileFriendButton')?.addEventListener('click', async () => { try { await api('/api/friends', { method: 'POST', body: json({ username: user.username }) }); modal.close(); toast('Friend request sent.'); } catch (e) { toast(e.message, true); } });
    $('#profileAcceptButton')?.addEventListener('click', async () => { try { await api(`/api/friends/${userId}/accept`, { method: 'POST', body: '{}' }); modal.close(); await refresh(); toast('Friend request accepted.'); } catch (e) { toast(e.message, true); } });
    $('#profileBlockButton')?.addEventListener('click', async () => { await blockUser(userId); if (state.blockedUsers.some(item => item.id === userId)) modal.close(); });
    $('#profileUnblockButton')?.addEventListener('click', async () => { try { await api(`/api/blocks/${userId}`, { method: 'DELETE' }); modal.close(); await refresh(); toast('User unblocked.'); } catch (e) { toast(e.message, true); } });
    $('#transferServerOwnershipButton')?.addEventListener('click', async () => { if (!(await confirmAction(`Transfer ownership of “${server.name}” to ${displayName(user)}? The current owner will lose ownership access.`, { title: 'Transfer server ownership', submitLabel: 'Transfer ownership', danger: true }))) return; try { await api(`/api/servers/${server.id}/transfer-ownership`, { method: 'POST', body: json({ memberId: userId }) }); modal.close(); await refresh(); toast(`Server ownership transferred to ${displayName(user)}.`); } catch (e) { toast(e.message, true); } });
    $('#memberRolesButton')?.addEventListener('click', () => manageMemberRoles(userId));
    $('#kickMemberButton')?.addEventListener('click', async () => { if (!(await confirmAction(`Remove ${displayName(user)} from this server?`, { title: 'Remove member', submitLabel: 'Remove member', danger: true }))) return; try { await api(`/api/servers/${server.id}/members/${userId}`, { method: 'DELETE' }); modal.close(); await refresh(); toast('Member removed from the server.'); } catch (e) { toast(e.message, true); } });
    $('#banMemberButton')?.addEventListener('click', async () => { const reason = (await promptAction('Ban reason', 'Add an optional reason. This will be saved with the moderation record.')) || ''; if (!(await confirmAction(`Ban ${displayName(user)} from this server?`, { title: 'Ban member', submitLabel: 'Ban member', danger: true }))) return; try { await api(`/api/servers/${server.id}/bans/${userId}`, { method: 'POST', body: json({ reason }) }); modal.close(); await refresh(); toast('Member banned from the server.'); } catch (e) { toast(e.message, true); } });
  }
  function manageMemberRoles(memberId) {
    const server = currentServer(); const member = server?.members.find(item => item.id === memberId); if (!member) return;
    const membership = memberId === state.me.id ? server.memberRoleIds : (member.roleIds || []);
    openModal(`Roles for ${displayName(member)}`, 'Choose roles for this member.', `<div class="role-list">${server.roles.filter(role => role.position > 0).map(role => `<label class="role-item"><input type="checkbox" name="role" value="${escapeHtml(role.id)}" ${membership.includes(role.id) ? 'checked' : ''}><span class="role-swatch" style="background:${escapeHtml(role.color)}"></span><strong>${escapeHtml(role.name)}</strong></label>`).join('') || '<div class="side-empty">No roles created yet.</div>'}</div>`, 'Save roles', async form => {
      const selected = new Set(form.getAll('role'));
      for (const role of server.roles.filter(item => item.position > 0)) {
        const had = membership.includes(role.id); const has = selected.has(role.id);
        if (had === has) continue;
        const url = `/api/servers/${server.id}/members/${memberId}/roles/${role.id}`;
        await api(url, has ? { method: 'POST', body: '{}' } : { method: 'DELETE' });
      }
      await refresh(); toast('Member roles updated.');
    });
  }
  function renderFriends() {
    if (state.mode !== 'friends') return;
    const friends = state.friends.filter(user => state.friendTab !== 'online' || user.status === 'online');
    $$('.friend-tab').forEach(button => button.classList.toggle('active', button.dataset.friendTab === state.friendTab));
    if (state.friendTab === 'pending') {
      $('#friendsContent').innerHTML = state.requests.length ? state.requests.map(request => `<div class="friend-row">${avatar(request.user)}<div class="friend-row-copy"><strong>${escapeHtml(displayName(request.user))}</strong><small>@${escapeHtml(request.user.username)} · Friend request</small></div><div class="friend-actions"><button class="primary-button small" data-accept-friend="${escapeHtml(request.user.id)}">Accept</button><button class="icon-button" data-reject-friend="${escapeHtml(request.user.id)}" title="Decline" aria-label="Decline">${icon('x')}</button><button class="icon-button" data-block-user="${escapeHtml(request.user.id)}" title="Block" aria-label="Block">${icon('shield-ban')}</button></div></div>`).join('') : `<div class="friends-empty"><div class="empty-mark">${icon('users')}</div><h2>No new requests</h2><p>Friend requests will appear here.</p></div>`;
      $$('[data-accept-friend]').forEach(button => button.onclick = async () => { try { await api(`/api/friends/${button.dataset.acceptFriend}/accept`, { method: 'POST', body: '{}' }); await refresh(); } catch (e) { toast(e.message, true); } });
      $$('[data-reject-friend]').forEach(button => button.onclick = async () => { try { await api(`/api/friends/requests/${button.dataset.rejectFriend}`, { method: 'DELETE' }); await refresh(); } catch (e) { toast(e.message, true); } });
      $$('[data-block-user]').forEach(button => button.onclick = () => blockUser(button.dataset.blockUser));
      return;
    }
    if (state.friendTab === 'blocked') {
      $('#friendsContent').innerHTML = state.blockedUsers.length ? state.blockedUsers.map(user => `<div class="friend-row">${avatar(user)}<div class="friend-row-copy"><strong>${escapeHtml(displayName(user))}</strong><small>@${escapeHtml(user.username)}</small></div><button class="modal-button" data-unblock-user="${escapeHtml(user.id)}">Unblock</button></div>`).join('') : `<div class="friends-empty"><div class="empty-mark">${icon('shield-ban')}</div><h2>No blocked users</h2><p>People you block will appear here.</p></div>`;
      $$('[data-unblock-user]').forEach(button => button.onclick = async () => { try { await api(`/api/blocks/${button.dataset.unblockUser}`, { method: 'DELETE' }); await refresh(); } catch (e) { toast(e.message, true); } });
      return;
    }
    if (state.friendTab === 'all' && state.friends.length === 0 && state.servers.length === 0) {
      $('#friendsContent').innerHTML = `<section class="first-space-empty"><div class="first-space-mark">${icon('users')}</div><span class="first-space-kicker">A FRESH START</span><h2>Your space starts here.</h2><p>Connect with people, create a community, or join one that already exists.</p><div class="first-space-actions"><button class="primary-button" type="button" data-first-action="friend">${icon('user-plus')}<span>Add a friend</span></button><button class="modal-button" type="button" data-first-action="create">${icon('plus')}<span>Create your first server</span></button><button class="modal-button" type="button" data-first-action="join">${icon('globe')}<span>Join a server</span></button></div></section>`;
      $('[data-first-action="friend"]').onclick = () => $('#friendsAddButton').click();
      $('[data-first-action="create"]').onclick = () => openSpaceModal('create');
      $('[data-first-action="join"]').onclick = () => openSpaceModal('join');
      return;
    }
    $('#friendsContent').innerHTML = friends.length ? friends.map(user => `<div class="friend-row">${avatar(user)}<div class="friend-row-copy"><strong>${escapeHtml(displayName(user))}</strong><small>@${escapeHtml(user.username)} · ${user.status === 'online' ? 'Online' : 'Offline'}</small></div><div class="friend-actions"><button class="icon-button" data-open-dm="${escapeHtml(user.id)}" title="Message" aria-label="Message">${icon('message-square')}</button><button class="icon-button" data-remove-friend="${escapeHtml(user.id)}" title="Remove friend" aria-label="Remove friend">${icon('x')}</button><button class="icon-button" data-block-user="${escapeHtml(user.id)}" title="Block" aria-label="Block">${icon('shield-ban')}</button></div></div>`).join('') : `<div class="friends-empty"><div class="empty-mark">${icon('users')}</div><h2>${state.friendTab === 'online' ? 'No friends online' : 'You have not added any friends yet'}</h2><p>Find a friend by username and start a conversation.</p></div>`;
    $$('[data-open-dm]').forEach(button => button.onclick = () => openDmWith(button.dataset.openDm));
    $$('[data-remove-friend]').forEach(button => button.onclick = async () => { try { await api(`/api/friends/${button.dataset.removeFriend}`, { method: 'DELETE' }); await refresh(); } catch (e) { toast(e.message, true); } });
    $$('[data-block-user]').forEach(button => button.onclick = () => blockUser(button.dataset.blockUser));
  }
  async function blockUser(userId) { const user = [...state.friends, ...state.requests.map(request => request.user)].find(item => item.id === userId); if (!(await confirmAction(`${user ? displayName(user) : 'This user'} should be blocked? Direct messages and friendship will also end.`, { title: 'Block user', submitLabel: 'Block user', danger: true }))) return; try { await api(`/api/blocks/${userId}`, { method: 'POST', body: '{}' }); await refresh(); state.friendTab = 'blocked'; renderFriends(); toast('User blocked.'); } catch (e) { toast(e.message, true); } }
  function attachmentMarkup(attachment) {
    if (!attachment?.id) return '';
    const url = `/api/attachments/${encodeURIComponent(attachment.id)}`;
    if (attachment.contentType?.startsWith('image/')) return `<a class="message-attachment image-attachment" href="${url}" target="_blank" rel="noreferrer"><img src="${url}" alt="${escapeHtml(attachment.name)}" loading="lazy"></a>`;
    const size = attachment.size < 1024 * 1024 ? `${Math.max(1, Math.round(attachment.size / 1024))} KB` : `${(attachment.size / 1024 / 1024).toFixed(1)} MB`;
    if (attachment.contentType?.startsWith('audio/')) return `<div class="message-attachment media-attachment audio-attachment"><audio controls preload="metadata" src="${url}"></audio><a href="${url}" download>${escapeHtml(attachment.name)}</a></div>`;
    if (attachment.contentType?.startsWith('video/')) return `<div class="message-attachment media-attachment video-attachment"><video controls playsinline preload="metadata" src="${url}"></video><a href="${url}" download>${escapeHtml(attachment.name)}</a></div>`;
    return `<a class="message-attachment file-attachment" href="${url}" download><span class="attachment-icon">↧</span><span class="attachment-copy"><strong>${escapeHtml(attachment.name)}</strong><small>${size}</small></span></a>`;
  }
  function renderMessages(autoStick = true) {
    const list = $('#messages'); const channelMode = state.mode === 'channel';
    const wasNearBottom = autoStick && list.scrollHeight - list.scrollTop - list.clientHeight < 120;
    const messages = state.messages || [];
    list.innerHTML = messages.length ? messages.map(message => {
      const author = knownUser(message.authorId) || { displayName: message.authorName, avatarColor: message.avatarColor };
      const mine = message.authorId === state.me.id;
      const reactions = Object.entries(message.reactions || {}).map(([emoji, users]) => `<button class="message-action ${users.includes(state.me.id) ? 'selected' : ''}" data-react="${escapeHtml(message.id)}" data-emoji="${escapeHtml(emoji)}">${escapeHtml(emoji)}<span class="reaction-count">${users.length}</span></button>`).join('');
      const reply = typeof message.replyTo === 'object' && message.replyTo ? `<div class="message-reply">↪ ${escapeHtml(message.replyTo.authorName)}: ${escapeHtml(message.replyTo.text)}</div>` : '';
      const readBy = !channelMode && mine && message.readBy?.length ? `<span class="dm-read-receipt" title="${escapeHtml(message.readBy.map(displayName).join(' and '))}">${state.dm?.isGroup ? `Read by ${message.readBy.length} people` : 'Seen'}</span>` : '';
      return `<article class="message-row" data-message="${escapeHtml(message.id)}">${avatar(author, 'message-avatar')}<div class="message-body"><div class="message-meta"><button class="message-author profile-link" type="button" data-user-profile="${escapeHtml(message.authorId)}">${escapeHtml(message.authorName || 'User')}</button><time class="message-time">${new Date(message.createdAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}</time>${message.editedAt ? '<span class="message-edited">edited</span>' : ''}${readBy}</div>${reply}${message.text ? `<div class="message-text" dir="auto">${renderMessageText(message.text, message.mentions)}</div>` : ''}${attachmentMarkup(message.attachment)}<div class="message-actions">${reactions}<button class="message-action reaction-add" data-react-picker="${escapeHtml(message.id)}" title="Add reaction" aria-label="Add reaction">${icon('plus')}</button><button class="message-action" data-reply="${escapeHtml(message.id)}">Reply</button>${channelMode && message.threadId ? `<button class="message-action" data-thread="${escapeHtml(message.id)}">Thread · ${Number(message.threadCount) || 0}</button>` : channelMode ? `<button class="message-action" data-thread="${escapeHtml(message.id)}">Start thread</button>` : ''}${mine ? `<button class="message-action" data-edit="${escapeHtml(message.id)}">Edit</button><button class="message-action" data-delete="${escapeHtml(message.id)}">Delete</button>` : ''}${channelMode && canManagePermission('manageMessages') ? `<button class="message-action" data-pin="${escapeHtml(message.id)}">${message.pinned ? 'Unpin' : 'Pin'}</button>` : ''}</div></div></article>`;
    }).join('') : `<div class="empty-chat"><strong>${channelMode ? `Welcome to #${escapeHtml(state.channel?.name || '')}` : `Conversation with ${escapeHtml(dmLabel(state.dm))}`}</strong>This is the first message.</div>`;
    if (wasNearBottom) list.scrollTop = list.scrollHeight;
    $$('#messages [data-user-profile]').forEach(button => button.onclick = () => showUserProfile(button.dataset.userProfile));
    $$('#messages [data-react]').forEach(button => button.onclick = async () => { try { const url = state.mode === 'dm' ? `/api/dms/${state.dm.id}/messages/${button.dataset.react}/reactions` : `/api/messages/${button.dataset.react}/reactions`; await api(url, { method: 'POST', body: json({ emoji: button.dataset.emoji }) }); } catch (e) { toast(e.message, true); } });
    $$('#messages [data-react-picker]').forEach(button => button.onclick = () => openEmojiPicker(async emoji => { try { const url = state.mode === 'dm' ? `/api/dms/${state.dm.id}/messages/${button.dataset.reactPicker}/reactions` : `/api/messages/${button.dataset.reactPicker}/reactions`; await api(url, { method: 'POST', body: json({ emoji }) }); } catch (e) { toast(e.message, true); } }));
    $$('#messages [data-edit]').forEach(button => button.onclick = () => editMessage(button.dataset.edit));
    $$('#messages [data-reply]').forEach(button => button.onclick = () => { const message = state.messages.find(item => item.id === button.dataset.reply); if (!message) return; state.replyTo = message; $('#replyText').textContent = `Replying to ${message.authorName}: ${(message.text || 'attachment').slice(0, 120)}`; $('#replyBanner').hidden = false; $('#messageInput').focus(); });
    $$('#messages [data-delete]').forEach(button => button.onclick = async () => { if (!(await confirmAction('This message will be permanently removed from the conversation.', { title: 'Delete message', submitLabel: 'Delete message', danger: true }))) return; try { const url = state.mode === 'dm' ? `/api/dms/${state.dm.id}/messages/${button.dataset.delete}` : `/api/messages/${button.dataset.delete}`; await api(url, { method: 'DELETE' }); } catch (e) { toast(e.message, true); } });
    $$('#messages [data-pin]').forEach(button => button.onclick = async () => { try { await api(`/api/messages/${button.dataset.pin}/pin`, { method: 'POST', body: '{}' }); await loadPinned(); } catch (e) { toast(e.message, true); } });
    $$('#messages [data-thread]').forEach(button => button.onclick = () => openThread(button.dataset.thread));
    renderPinned();
  }
  function drawThreadMessages() {
    const list = $('#threadMessageList'); if (!list) return;
    list.innerHTML = state.threadMessages.length ? state.threadMessages.map(message => {
      const author = knownUser(message.authorId) || { displayName: message.authorName, avatarColor: message.avatarColor };
      const mine = message.authorId === state.me.id;
      const reactions = Object.entries(message.reactions || {}).map(([emoji, users]) => `<button class="message-action ${users.includes(state.me.id) ? 'selected' : ''}" data-thread-react="${escapeHtml(message.id)}" data-emoji="${escapeHtml(emoji)}">${escapeHtml(emoji)} ${users.length}</button>`).join('');
      return `<article class="message-row thread-message-row">${avatar(author, 'message-avatar')}<div class="message-body"><div class="message-meta"><button class="message-author profile-link" type="button" data-user-profile="${escapeHtml(message.authorId)}">${escapeHtml(message.authorName)}</button><time class="message-time">${new Date(message.createdAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}</time>${message.editedAt ? '<span class="message-edited">edited</span>' : ''}</div>${message.text ? `<div class="message-text" dir="auto">${renderMessageText(message.text, message.mentions)}</div>` : ''}${attachmentMarkup(message.attachment)}<div class="message-actions">${reactions}<button class="message-action reaction-add" data-thread-react-picker="${escapeHtml(message.id)}" title="Add reaction" aria-label="Add reaction">${icon('plus')}</button>${mine ? `<button class="message-action" data-thread-edit="${escapeHtml(message.id)}">Edit</button>` : ''}${mine || canManagePermission('manageMessages') ? `<button class="message-action" data-thread-delete="${escapeHtml(message.id)}">Delete</button>` : ''}</div></div></article>`;
    }).join('') : '<div class="empty-chat"><strong>This conversation just started</strong>Continue the conversation about this topic here.</div>';
    list.scrollTop = list.scrollHeight;
    $$('[data-thread-react]', list).forEach(button => button.onclick = async () => { try { await api(`/api/threads/${state.openThreadId}/messages/${button.dataset.threadReact}/reactions`, { method: 'POST', body: json({ emoji: button.dataset.emoji }) }); } catch (e) { toast(e.message, true); } });
    $$('[data-thread-react-picker]', list).forEach(button => button.onclick = () => openEmojiPicker(async emoji => { try { await api(`/api/threads/${state.openThreadId}/messages/${button.dataset.threadReactPicker}/reactions`, { method: 'POST', body: json({ emoji }) }); } catch (e) { toast(e.message, true); } }));
    $$('[data-user-profile]', list).forEach(button => button.onclick = () => showUserProfile(button.dataset.userProfile));
    $$('[data-thread-edit]', list).forEach(button => button.onclick = async () => { const message = state.threadMessages.find(item => item.id === button.dataset.threadEdit); if (!message) return; const text = await promptAction('Edit reply', 'Update the text of this thread reply.', message.text || ''); if (text === null) return; try { await api(`/api/threads/${state.openThreadId}/messages/${message.id}`, { method: 'PATCH', body: json({ text }) }); } catch (e) { toast(e.message, true); } });
    $$('[data-thread-delete]', list).forEach(button => button.onclick = async () => { if (!(await confirmAction('This reply will be permanently removed from the thread.', { title: 'Delete reply', submitLabel: 'Delete reply', danger: true }))) return; try { await api(`/api/threads/${state.openThreadId}/messages/${button.dataset.threadDelete}`, { method: 'DELETE' }); } catch (e) { toast(e.message, true); } });
  }
  async function openThread(parentMessageId) {
    const parent = state.messages.find(item => item.id === parentMessageId); if (!parent || !state.channel) return;
    try {
      const created = parent.threadId ? { thread: { id: parent.threadId } } : await api(`/api/messages/${parent.id}/thread`, { method: 'POST', body: '{}' });
      const data = await api(`/api/threads/${created.thread.id}/messages`);
      state.thread = data.thread; state.threadMessages = data.messages;
      const parentText = parent.text || parent.attachment?.name || 'Message';
      const canArchive = canManagePermission('manageMessages');
      openModal(data.thread.name, `Thread from message ${parent.authorName}: ${parentText.slice(0, 100)}`, `<div id="threadMessageList" class="thread-message-list"></div><form id="threadMessageForm" class="thread-composer"><button id="threadAttachButton" class="composer-action" type="button" title="Attach file" aria-label="Attach file" ${data.thread.archived ? 'disabled' : ''}>${icon('paperclip')}</button><textarea name="text" maxlength="4000" placeholder="Write a reply…" ${data.thread.archived ? 'disabled' : ''}></textarea><button class="modal-button primary" type="submit" ${data.thread.archived ? 'disabled' : ''}>Send</button></form><div class="modal-actions">${data.thread.archived ? '<span class="thread-archived-label">This thread is archived</span>' : ''}${canArchive ? `<button id="threadArchiveButton" class="modal-button" type="button">${data.thread.archived ? 'Reopen thread' : 'Archive thread'}</button>` : ''}</div>`);
      modal.classList.add('thread-modal'); state.openThreadId = data.thread.id; drawThreadMessages();
      state.socket.emit('joinThread', { threadId: data.thread.id }, result => { if (result?.error) toast(result.error, true); });
      $('#threadAttachButton')?.addEventListener('click', () => $('#attachmentInput').click());
      $('#threadMessageForm').onsubmit = async event => { event.preventDefault(); const text = new FormData(event.currentTarget).get('text').trim(); if (!text) return; try { const result = await api(`/api/threads/${state.openThreadId}/messages`, { method: 'POST', body: json({ text }) }); if (!state.threadMessages.some(item => item.id === result.message.id)) state.threadMessages.push(result.message); event.currentTarget.reset(); drawThreadMessages(); } catch (e) { toast(e.message, true); } };
      $('#threadArchiveButton')?.addEventListener('click', async () => { try { const result = await api(`/api/threads/${state.openThreadId}/archive`, { method: 'POST', body: '{}' }); state.thread.archived = result.archived; await openThread(parentMessageId); toast(result.archived ? 'Thread archived.' : 'Thread reopened.'); } catch (e) { toast(e.message, true); } });
    } catch (e) { toast(e.message, true); }
  }
  async function refresh() {
    const data = await api('/api/bootstrap'); state.me = data.user; state.settings = data.settings || {}; state.servers = data.servers; state.friends = data.friends; state.requests = data.requests || []; state.blockedUsers = data.blockedUsers || []; state.dms = data.dms;
    rescheduleMuteExpiry();
    if (state.server) { const updated = state.servers.find(item => item.id === state.server.id); if (updated) { state.server = updated; if (state.channel) { const updatedChannel = updated.channels.find(item => item.id === state.channel.id); if (updatedChannel) state.channel = updatedChannel; else { state.channel = null; state.messages = []; if (state.mode === 'channel') state.mode = 'friends'; } } } else { state.server = null; state.channel = null; if (state.mode === 'channel') state.mode = 'friends'; } }
    if (state.dm) { const updated = state.dms.find(item => item.id === state.dm.id); if (updated) state.dm = updated; else { state.socket?.emit('leaveDm', { dmId: state.dm.id }); state.dm = null; state.messages = []; if (state.mode === 'dm') state.mode = 'friends'; } }
    render();
  }
  async function selectServer(serverId) {
    const server = state.servers.find(item => item.id === serverId); if (!server) return;
    if (state.dm) state.socket.emit('leaveDm', { dmId: state.dm.id });
    state.server = server; state.dm = null; state.mode = 'channel';
    const first = server.channels.find(channel => channel.type === 'text'); if (first) return selectChannel(first.id);
    state.channel = null; state.messages = []; setAppRoute(`/app/servers/${encodeURIComponent(server.id)}`); render(); setMobileOpen(true);
  }
  async function markChannelRead(channelId, lastMessageId) {
    const channel = currentServer()?.channels.find(item => item.id === channelId); if (!channel) return;
    channel.unreadCount = 0; renderSidebar(); if (!lastMessageId) return;
    try { const result = await api(`/api/channels/${channelId}/read`, { method: 'POST', body: json({ lastMessageId }) }); channel.unreadCount = result.unreadCount; renderSidebar(); } catch { /* the next bootstrap will restore the saved unread count */ }
  }
  async function markDmRead(dmId, lastMessageId) {
    const dm = state.dms.find(item => item.id === dmId); if (!dm) return;
    dm.unreadCount = 0; renderSidebar(); if (!lastMessageId) return;
    try { const result = await api(`/api/dms/${dmId}/read`, { method: 'POST', body: json({ lastMessageId }) }); dm.unreadCount = result.unreadCount; renderSidebar(); } catch { /* the next bootstrap will restore the saved unread count */ }
  }
  async function selectChannel(channelId, focusMessageId = null) {
    const server = currentServer(); const channel = server?.channels.find(item => item.id === channelId); if (!channel) return;
    if (state.channel && state.channel.id !== state.voiceChannel?.id) state.socket.emit('leaveChannel', { channelId: state.channel.id });
    if (state.dm) state.socket.emit('leaveDm', { dmId: state.dm.id });
    state.channel = channel; state.dm = null; state.mode = 'channel'; state.messages = []; state.pinnedMessages = []; state.history = { kind: 'channel', id: channelId, hasBefore: true, hasAfter: false, loading: false }; state.replyTo = null; $('#replyBanner').hidden = true;
    setAppRoute(`/app/channels/${encodeURIComponent(channelId)}`);
    render(); setMobileOpen(true);
    state.socket.emit('joinChannel', { channelId }, async payload => { if (payload?.error) return toast(payload.error, true); if (state.channel?.id !== channelId) return; state.messages = payload.messages || []; state.history.hasBefore = state.messages.length >= 50; render(); if (focusMessageId) await focusSearchMessage('channel', channelId, focusMessageId); });
    await loadPinned();
  }
  async function focusSearchMessage(kind, targetId, messageId) {
    const url = kind === 'dm' ? `/api/dms/${targetId}/messages/${messageId}/context` : `/api/channels/${targetId}/messages/${messageId}/context`;
    try {
      const data = await api(url);
      if (kind === 'dm' ? state.mode !== 'dm' || state.dm?.id !== targetId : state.mode !== 'channel' || state.channel?.id !== targetId) return;
      state.history = { kind, id: targetId, hasBefore: Boolean(data.hasMoreBefore), hasAfter: Boolean(data.hasMoreAfter), loading: false };
      state.messages = data.messages || []; renderMessages();
      const target = $(`[data-message="${CSS.escape(messageId)}"]`);
      target?.scrollIntoView({ block: 'center', behavior: 'smooth' }); target?.classList.add('search-target');
      setTimeout(() => target?.classList.remove('search-target'), 2400);
    } catch (e) { toast(e.message, true); }
  }
  async function loadPinned() { if (state.mode !== 'channel' || !state.channel) return; const channelId = state.channel.id; try { const data = await api(`/api/channels/${channelId}/pins`); if (state.channel?.id !== channelId || state.mode !== 'channel') return; state.pinnedMessages = data.messages || []; renderPinned(); await markChannelRead(channelId, state.messages.at(-1)?.id); } catch (e) { toast(e.message, true); } }
  function renderPinned() {
    const wrap = $('#pinnedWrap');
    if (!wrap) return;
    wrap.hidden = state.mode !== 'channel' || state.channel?.type === 'voice' || !state.pinnedMessages.length;
    $('#pinnedMessages').textContent = state.pinnedMessages.length ? `${state.pinnedMessages.length} pinned messages · select to view` : '';
  }
  async function showPinnedMessages() {
    if (state.mode !== 'channel' || !state.channel) return;
    const channelId = state.channel.id;
    try {
      const data = await api(`/api/channels/${channelId}/pins`);
      if (state.channel?.id !== channelId || state.mode !== 'channel') return;
      state.pinnedMessages = data.messages || [];
      renderPinned();
      if (!state.pinnedMessages.length) { toast('This channel has no pinned messages.'); return; }
      const rows = state.pinnedMessages.map(message => `<button class="friend-row pin-result" type="button" data-pin-message="${escapeHtml(message.id)}"><div class="friend-row-copy"><strong>${escapeHtml(message.authorName || 'User')} · ${new Date(message.createdAt).toLocaleString('en-US')}</strong><small dir="auto">${escapeHtml((message.text || message.attachment?.name || 'attachment').slice(0, 180))}</small></div><span class="search-result-date">Jump to message</span></button>`).join('');
      openModal('Pinned messages', `Latest ${state.pinnedMessages.length} pinned messages in this channel`, `<div class="pin-list">${rows}</div>`);
      $$('.pin-result', modalContent).forEach(button => button.onclick = async () => { const messageId = button.dataset.pinMessage; modal.close(); await focusSearchMessage('channel', channelId, messageId); });
    } catch (e) { toast(e.message, true); }
  }
  async function selectDm(dmId, focusMessageId = null) {
    const dm = state.dms.find(item => item.id === dmId); if (!dm) return;
    if (state.channel && state.channel.id !== state.voiceChannel?.id) state.socket.emit('leaveChannel', { channelId: state.channel.id });
    if (state.dm && state.dm.id !== dm.id) state.socket.emit('leaveDm', { dmId: state.dm.id });
    state.dm = dm; state.channel = null; state.mode = 'dm'; state.messages = []; state.history = { kind: 'dm', id: dmId, hasBefore: true, hasAfter: false, loading: false }; state.replyTo = null; $('#replyBanner').hidden = true; setAppRoute(`/app/dms/${encodeURIComponent(dmId)}`); render(); setMobileOpen(true);
    state.socket.emit('joinDm', { dmId }, async payload => { if (payload?.error) return toast(payload.error, true); if (state.dm?.id !== dmId) return; state.messages = payload.messages || []; state.history.hasBefore = state.messages.length >= 50; renderMessages(); if (focusMessageId) await focusSearchMessage('dm', dmId, focusMessageId); markDmRead(dmId, state.messages.at(-1)?.id); });
  }
  async function loadHistory(direction) {
    const history = state.history; const before = direction === 'before';
    if (!history || history.loading || (before ? !history.hasBefore : !history.hasAfter) || !state.messages.length) return;
    const cursorMessage = before ? state.messages[0] : state.messages.at(-1); if (!cursorMessage?.createdAt) return;
    const key = `${history.kind}:${history.id}`; const list = $('#messages'); const oldHeight = list.scrollHeight; const oldTop = list.scrollTop;
    history.loading = true;
    const base = history.kind === 'dm' ? `/api/dms/${history.id}/messages` : `/api/channels/${history.id}/messages`;
    const cursorName = before ? 'before' : 'after'; const query = `${cursorName}=${encodeURIComponent(cursorMessage.createdAt)}&${cursorName}Id=${encodeURIComponent(cursorMessage.id)}&limit=50`;
    try {
      const data = await api(`${base}?${query}`);
      if (state.history !== history || `${state.history.kind}:${state.history.id}` !== key) return;
      const known = new Set(state.messages.map(message => message.id));
      const incoming = (data.messages || []).filter(message => !known.has(message.id));
      if (before) history.hasBefore = (data.messages || []).length >= 50; else history.hasAfter = (data.messages || []).length >= 50;
      if (!incoming.length) return;
      state.messages = [...state.messages, ...incoming].sort(compareMessages);
      renderMessages(false);
      if (before) list.scrollTop = list.scrollHeight - oldHeight + oldTop;
    } catch (e) { toast(e.message, true); }
    finally { history.loading = false; }
  }
  async function openDmWith(userId) {
    try { const data = await api('/api/dms', { method: 'POST', body: json({ userId }) }); await refresh(); const dm = state.dms.find(item => item.id === data.dm.id) || data.dm; state.dm = dm; state.mode = 'dm'; await selectDm(dm.id); } catch (e) { toast(e.message, true); }
  }
  async function startDmCall(dmId, video = false, announce = true) {
    const dm = state.dms.find(item => item.id === dmId); if (!dm) return toast('Conversation not found.', true);
    if (state.callDmId === dmId) return toast('You are already in a call.');
    if (state.voiceChannel || state.callDmId) await leaveVoice();
    try {
      await loadIceServers();
      state.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: Boolean(video) });
      state.localStream.getAudioTracks().forEach(track => { track.enabled = !state.muted; });
      state.localStream.getAudioTracks().forEach(track => watchSpeaking(state.socket.id, new MediaStream([track])));
      clearTimeout(state.dmCallInviteTimer); state.voiceChannel = null; state.callDmId = dmId; state.cameraTrack = state.localStream.getVideoTracks()[0] || null; state.cameraStream = state.cameraTrack ? state.localStream : null; state.screenTrack = null; state.screenShareStream = null; state.incomingDmCall = null;
      if (state.cameraTrack) { const initialCameraTrack = state.cameraTrack; initialCameraTrack.onended = () => { if (state.cameraTrack === initialCameraTrack) stopCamera(); }; }
      state.dm = dm; state.channel = null; state.mode = 'dm';
      $('#videoGrid').replaceChildren();
      render(); setMobileOpen(true);
      if (announce) state.socket.emit('inviteDmCall', { dmId, video: Boolean(video) }, result => { if (result?.error) toast(result.error, true); });
      state.socket.emit('joinDmCall', { dmId }, async result => {
        if (result?.error) { await leaveVoice(); return toast(result.error, true); }
        for (const peer of result.voicePeers || []) await createPeer(peer.socketId, true, peer.user);
      });
      toast(video ? 'Video call started.' : 'Voice call started.');
    } catch (e) { state.localStream?.getTracks().forEach(track => track.stop()); state.localStream = null; toast(e.name === 'NotAllowedError' ? 'Microphone or camera permission was denied.' : e.message === 'Call connection settings are unavailable.' ? e.message : e.name === 'NotFoundError' ? 'Microphone or camera is unavailable.' : e.name === 'TypeError' ? 'Microphone or camera is unavailable. Use a secure HTTPS connection.' : 'Could not prepare the call. Check the connection settings and try again.', true); }
  }
  function editMessage(messageId) {
    const message = state.messages.find(item => item.id === messageId); if (!message) return;
    const url = state.mode === 'dm' ? `/api/dms/${state.dm.id}/messages/${messageId}` : `/api/messages/${messageId}`;
    openModal('Edit Message', 'Edit the message text.', `<label class="field-label">Message text<textarea class="modal-textarea" name="text">${escapeHtml(message.text)}</textarea></label>`, 'Save', async form => { await api(url, { method: 'PATCH', body: json({ text: form.get('text') }) }); });
  }
  async function joinVoice(channelId) {
    const channel = currentServer()?.channels.find(item => item.id === channelId); if (!channel) return;
    if (state.voiceChannel?.id === channel.id) {
      // Reopening the room you are already connected to should restore its dedicated stage.
      if (state.mode !== 'channel' || state.channel?.id !== channel.id) {
        if (state.channel && state.channel.id !== channel.id) state.socket.emit('leaveChannel', { channelId: state.channel.id });
        if (state.dm) state.socket.emit('leaveDm', { dmId: state.dm.id });
        state.channel = channel; state.dm = null; state.mode = 'channel'; state.messages = [];
        setAppRoute(`/app/channels/${encodeURIComponent(channel.id)}`);
        render();
        $('#messages').replaceChildren();
      }
      return;
    }
    await leaveVoice();
    try {
      await loadIceServers();
      state.localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.localStream.getAudioTracks().forEach(track => { track.enabled = !state.muted; });
      state.localStream.getAudioTracks().forEach(track => watchSpeaking(state.socket.id, new MediaStream([track])));
      if (state.channel && state.channel.id !== channel.id) state.socket.emit('leaveChannel', { channelId: state.channel.id });
      if (state.dm) state.socket.emit('leaveDm', { dmId: state.dm.id });
      state.voiceMembersByChannel.set(channelId, []);
      state.channel = channel; state.dm = null; state.mode = 'channel'; state.messages = [];
      state.callDmId = null; state.voiceChannel = channel; setAppRoute(`/app/channels/${encodeURIComponent(channel.id)}`); render();
      $('#messages').replaceChildren();
      state.socket.emit('joinChannel', { channelId }, async payload => {
        if (payload?.error) { await leaveVoice(); return toast(payload.error, true); }
        const members = [{ socketId: state.socket.id, user: state.me, muted: state.muted, deafened: state.deafened, cameraOn: Boolean(state.cameraTrack), screenSharing: false }, ...(payload.voicePeers || [])];
        state.voiceMembersByChannel.set(channelId, members);
        publishVoiceMediaState();
        render();
        for (const peer of payload.voicePeers || []) await createPeer(peer.socketId, true, peer.user);
      });
      toast(`Joined ${channel.name}`);
    } catch (e) { state.voiceChannel = null; render(); toast(e.name === 'NotAllowedError' ? 'Microphone permission was denied.' : e.message === 'Call connection settings are unavailable.' ? e.message : e.name === 'NotFoundError' ? 'Microphone is unavailable.' : e.name === 'TypeError' ? 'Microphone is unavailable. Use a secure HTTPS connection.' : 'Could not prepare voice chat. Check the connection settings and try again.', true); }
  }
  async function createPeer(peerId, initiator, user) {
    if (state.peers.has(peerId)) return state.peers.get(peerId).pc;
    const pc = new RTCPeerConnection({ iceServers: state.iceServers });
    const entry = { pc, user, peerId, mediaSenders: new Map(), remoteTracks: new Map(), pendingCandidates: [], cameraOn: false, screenSharing: false, polite: String(state.socket.id).localeCompare(String(peerId)) > 0, makingOffer: false, ignoreOffer: false, isSettingRemoteAnswerPending: false, needsNegotiation: false };
    if (!state.pendingTrackKinds.has(peerId)) state.pendingTrackKinds.set(peerId, new Map());
    state.peers.set(peerId, entry);
    for (const track of state.localStream?.getAudioTracks() || []) addLocalTrackToPeer(entry, 'microphone', track, state.localStream);
    if (state.cameraTrack?.readyState === 'live') addLocalTrackToPeer(entry, 'camera', state.cameraTrack, state.cameraStream || state.localStream);
    if (state.screenTrack?.readyState === 'live') addLocalTrackToPeer(entry, 'screen', state.screenTrack, state.screenShareStream);
    pc.onicecandidate = event => { if (event.candidate) state.socket.emit('ice-candidate', { target: peerId, candidate: event.candidate }); };
    pc.ontrack = event => attachRemoteTrack(peerId, user, event.track);
    pc.onconnectionstatechange = () => {
      if (state.peers.get(peerId) !== entry) return;
      if (pc.connectionState === 'failed') {
        removePeer(peerId);
        toast('Could not reach this member. This network may require a TURN server.', true);
      } else if (pc.connectionState === 'closed') removePeer(peerId);
      else if (pc.connectionState === 'disconnected') {
        renderVoiceMembers(); clearTimeout(entry.disconnectTimer);
        entry.disconnectTimer = setTimeout(() => { if (state.peers.get(peerId) === entry && pc.connectionState === 'disconnected') { removePeer(peerId); toast('A member lost their call connection.', true); } }, 5000);
      } else {
        clearTimeout(entry.disconnectTimer);
        if (state.voiceChannel || state.callDmId) { renderVoiceMembers(); renderSidebar(); }
      }
    };
    if (initiator) {
      try { entry.makingOffer = true; const offer = await pc.createOffer(); await pc.setLocalDescription(offer); state.socket.emit('offer', { target: peerId, offer, mediaKinds: localTrackKinds() }); }
      finally { entry.makingOffer = false; }
    }
    pc.onnegotiationneeded = () => { entry.needsNegotiation = true; negotiatePeer(entry); };
    return pc;
  }
  async function negotiatePeer(entry) {
    const pc = entry?.pc;
    if (!pc || !entry.needsNegotiation || entry.makingOffer || !pc.remoteDescription || pc.signalingState !== 'stable') return;
    entry.needsNegotiation = false; entry.makingOffer = true;
    try { const offer = await pc.createOffer(); await pc.setLocalDescription(offer); state.socket.emit('offer', { target: entry.peerId, offer, mediaKinds: localTrackKinds() }); }
    catch { entry.needsNegotiation = true; }
    finally { entry.makingOffer = false; }
  }
  function localTrackKinds() {
    return Object.fromEntries([
      ...(state.cameraTrack ? [[state.cameraTrack.id, 'camera']] : []),
      ...(state.screenTrack ? [[state.screenTrack.id, 'screen']] : [])
    ]);
  }
  async function drainIceCandidates(entry) {
    if (!entry?.pc.remoteDescription) return;
    for (const candidate of entry.pendingCandidates.splice(0)) {
      try { await entry.pc.addIceCandidate(candidate); } catch { /* ignore candidates made stale by renegotiation */ }
    }
  }
  function addLocalTrackToPeer(entry, source, track, stream) {
    if (!entry || !track || !stream) return;
    let sender = entry.mediaSenders.get(source);
    if (!sender) {
      sender = entry.pc.addTrack(track, stream);
      entry.mediaSenders.set(source, sender);
      if (source === 'camera' || source === 'screen') state.socket.emit('voiceMediaTrack', { target: entry.peerId, trackId: track.id, source, active: true });
      return;
    }
    if (sender.track === track) return;
    entry.sourceOperations ||= new Map();
    const previous = entry.sourceOperations.get(source) || Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      if (state.peers.get(entry.peerId) !== entry || track.readyState !== 'live') return;
      await sender.replaceTrack(track);
      if (source === 'camera' || source === 'screen') state.socket.emit('voiceMediaTrack', { target: entry.peerId, trackId: track.id, source, active: true });
    }).catch(() => {});
    entry.sourceOperations.set(source, operation);
  }
  function removeLocalTrackFromPeers(source, trackId) {
    state.peers.forEach(entry => {
      const sender = entry.mediaSenders.get(source);
      entry.sourceOperations ||= new Map();
      const previous = entry.sourceOperations.get(source) || Promise.resolve();
      const operation = previous.catch(() => {}).then(async () => {
        if (state.peers.get(entry.peerId) !== entry) return;
        if (sender?.track) await sender.replaceTrack(null);
        if (source === 'camera' || source === 'screen') state.socket.emit('voiceMediaTrack', { target: entry.peerId, trackId, source, active: false });
      }).catch(() => {});
      entry.sourceOperations.set(source, operation);
    });
  }
  function publishVoiceMediaState() {
    const status = { muted: state.muted, deafened: state.deafened, cameraOn: Boolean(state.cameraTrack?.readyState === 'live'), screenSharing: Boolean(state.screenTrack?.readyState === 'live') };
    if (state.voiceChannel || state.callDmId) state.socket.emit('voiceStatus', status);
    const self = state.voiceChannel && state.voiceMembersByChannel.get(state.voiceChannel.id)?.find(member => member.user.id === state.me?.id);
    if (self) Object.assign(self, status);
    renderVoiceMembers(); renderSidebar();
  }
  function attachRemoteTrack(id, user, track) {
    const peer = state.peers.get(id); if (!peer || !track) return;
    let pending = state.pendingTrackKinds.get(id); if (!pending) { pending = new Map(); state.pendingTrackKinds.set(id, pending); }
    const source = pending.get(track.id) || (track.kind === 'audio' ? 'microphone' : 'camera');
    const stream = new MediaStream([track]);
    peer.remoteTracks.set(track.id, { track, stream, source });
    if (source === 'camera') peer.cameraOn = true;
    if (source === 'screen') peer.screenSharing = true;
    track.onended = () => { peer.remoteTracks.delete(track.id); if (source === 'camera') peer.cameraOn = false; if (source === 'screen') peer.screenSharing = false; renderVoiceMembers(); renderSidebar(); };
    track.onmute = () => { renderVoiceMembers(); };
    track.onunmute = () => { renderVoiceMembers(); };
    if (track.kind === 'audio') {
      let audio = $(`[data-peer-audio="${CSS.escape(id)}"]`);
      if (!audio) { audio = document.createElement('audio'); audio.autoplay = true; audio.dataset.peerAudio = id; $('#audioContainer').appendChild(audio); }
      audio.srcObject = stream; audio.muted = state.deafened;
      watchSpeaking(id, stream);
    }
    renderVoiceMembers();
  }
  function watchSpeaking(socketId, stream) {
    if (state.speakingAnalyzers.has(socketId) || !stream?.getAudioTracks().some(track => track.readyState === 'live')) return;
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    try {
      const context = new AudioContext(); const source = context.createMediaStreamSource(stream); const analyser = context.createAnalyser();
      analyser.fftSize = 512; source.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize); let speaking = false;
    const detector = { context, source, analyser, frame: 0 };
      const tick = () => {
        analyser.getByteTimeDomainData(samples);
        let energy = 0; for (const sample of samples) { const normalized = (sample - 128) / 128; energy += normalized * normalized; }
        const active = Math.sqrt(energy / samples.length) > 0.045;
        if (active !== speaking) {
          speaking = active;
          const member = state.voiceChannel && state.voiceMembersByChannel.get(state.voiceChannel.id)?.find(item => item.socketId === socketId);
          if (member) member.speaking = active;
          const tile = $(`[data-voice-member="${CSS.escape(socketId)}"]`);
          tile?.classList.toggle('is-speaking', active);
          const sideMember = $(`[data-member="${CSS.escape(member?.user?.id || '')}"]`, $('#voiceChannels'));
          sideMember?.classList.toggle('is-speaking', active);
        }
        detector.frame = requestAnimationFrame(tick);
      };
      state.speakingAnalyzers.set(socketId, detector); context.resume().catch(() => {}); tick();
    } catch { /* speaking indication is an enhancement; audio continues independently */ }
  }
  function removePeer(id) {
    const entry = state.peers.get(id);
    state.peers.delete(id); state.pendingTrackKinds.delete(id);
    if (entry) { clearTimeout(entry.disconnectTimer); entry.pc.close(); entry.remoteTracks.clear(); }
    $(`[data-peer-video="${CSS.escape(id)}"]`)?.remove(); $(`[data-peer-audio="${CSS.escape(id)}"]`)?.remove();
    const detector = state.speakingAnalyzers.get(id); if (detector) { cancelAnimationFrame(detector.frame); try { detector.source.disconnect(); detector.analyser.disconnect(); detector.context.close(); } catch { /* already disconnected */ } state.speakingAnalyzers.delete(id); }
    renderVoiceMembers();
  }
  async function leaveVoice(emit = true) {
    const wasOpen = Boolean(state.voiceChannel); const wasDmCall = Boolean(state.callDmId); const dmId = state.callDmId;
    if (state.voiceChannel && emit) state.socket.emit('leaveChannel', { channelId: state.voiceChannel.id });
    if (dmId && emit) state.socket.emit('leaveDmCall', { dmId });
    for (const id of [...state.peers.keys()]) removePeer(id);
    const localTracks = new Set([...(state.localStream?.getTracks() || []), ...(state.cameraStream?.getTracks() || []), ...(state.screenShareStream?.getTracks() || [])]);
    localTracks.forEach(track => track.stop());
    state.localStream = null; state.cameraStream = null; state.voiceChannel = null; state.callDmId = null; state.cameraTrack = null; state.screenTrack = null; state.screenShareStream = null;
    state.speakingAnalyzers.forEach(detector => { cancelAnimationFrame(detector.frame); try { detector.source.disconnect(); detector.analyser.disconnect(); detector.context.close(); } catch { /* already disconnected */ } }); state.speakingAnalyzers.clear();
    for (const tile of state.presentationTiles.values()) { const video = $('video', tile); video.pause(); video.srcObject = null; tile.remove(); }
    state.presentationTiles.clear(); $('#videoGrid').replaceChildren();
    if (emit && wasOpen && state.channel?.type === 'voice') {
      const returnChannel = currentServer()?.channels.find(item => item.type === 'text');
      state.channel = null; render();
      if (returnChannel) await selectChannel(returnChannel.id); else { state.mode = 'friends'; render(); }
    } else { if (wasDmCall && state.incomingDmCall?.dmId === dmId) state.incomingDmCall = null; render(); }
  }
  async function toggleCamera() {
    if (!state.voiceChannel && !state.callDmId) return toast('Join a call first.', true);
    try {
      if (state.cameraTrack) await stopCamera();
      else await startCamera();
    } catch { toast('Camera is unavailable.', true); }
  }
  async function startCamera(deviceId) {
    const stream = await navigator.mediaDevices.getUserMedia({ video: deviceId ? { deviceId: { exact: deviceId } } : true });
    const track = stream.getVideoTracks()[0];
    if (!track) { stream.getTracks().forEach(item => item.stop()); throw new Error('Camera did not provide a video track.'); }
    const previousStream = state.cameraStream; const previousTrack = state.cameraTrack;
    state.cameraStream = stream; state.cameraTrack = track;
    if (previousTrack) { if (state.localStream?.getTracks().includes(previousTrack)) state.localStream.removeTrack(previousTrack); previousTrack.stop(); }
    state.peers.forEach(peer => addLocalTrackToPeer(peer, 'camera', track, stream));
    track.onended = () => { if (state.cameraTrack === track) stopCamera(); };
    if (previousStream && previousStream !== state.localStream) previousStream.getTracks().filter(item => item !== previousTrack).forEach(item => item.stop());
    publishVoiceMediaState();
  }
  async function stopCamera() {
    const stream = state.cameraStream; const track = state.cameraTrack;
    if (!track) return;
    state.cameraTrack = null; state.cameraStream = null;
    removeLocalTrackFromPeers('camera', track.id);
    if (stream === state.localStream) stream.removeTrack(track);
    track.stop();
    if (stream && stream !== state.localStream) stream.getTracks().filter(item => item !== track).forEach(item => item.stop());
    publishVoiceMediaState();
  }
  async function toggleShare() {
    if (!state.voiceChannel && !state.callDmId) return toast('Join a call first.', true);
    try {
      if (state.screenTrack) { await stopScreenShare(); return; }
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 60 } }, audio: false });
      const track = stream.getVideoTracks()[0];
      if (!track) { stream.getTracks().forEach(item => item.stop()); throw new Error('Screen sharing did not provide a video track.'); }
      state.screenShareStream = stream; state.screenTrack = track;
      state.peers.forEach(peer => addLocalTrackToPeer(peer, 'screen', track, stream));
      track.onended = () => { if (state.screenTrack === track) stopScreenShare(); };
      publishVoiceMediaState();
    } catch (error) { if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') return toast('Screen sharing was canceled.'); toast(error?.message || 'Screen sharing is unavailable.', true); }
  }
  async function stopScreenShare() {
    const stream = state.screenShareStream; const track = state.screenTrack;
    if (!track) return;
    state.screenTrack = null; state.screenShareStream = null;
    removeLocalTrackFromPeers('screen', track.id);
    stream?.getTracks().forEach(item => item.stop());
    publishVoiceMediaState();
  }
  async function openVoiceSettings() {
    if (!navigator.mediaDevices?.enumerateDevices) return toast('Device selection is unavailable in this browser.', true);
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const options = (kind, selected, title) => `<option value="">System default</option>${devices.filter(device => device.kind === kind).map((device, index) => `<option value="${escapeHtml(device.deviceId)}" ${device.deviceId === selected ? 'selected' : ''}>${escapeHtml(device.label || `${title} ${index + 1}`)}</option>`).join('')}`;
      const microphone = state.localStream?.getAudioTracks()[0]?.getSettings?.().deviceId || '';
      const camera = state.cameraTrack?.getSettings?.().deviceId || '';
      const outputSupported = typeof HTMLMediaElement.prototype.setSinkId === 'function';
      const body = `<label class="field-label">Microphone<select class="modal-select" name="microphone">${options('audioinput', microphone, 'Microphone')}</select></label><label class="field-label">Camera<select class="modal-select" name="camera">${options('videoinput', camera, 'Camera')}</select></label><label class="field-label">Speaker<select class="modal-select" name="speaker" ${outputSupported ? '' : 'disabled'}>${options('audiooutput', '', 'Speaker')}</select></label><p class="voice-settings-note">Device changes apply to your current voice session.</p>`;
      openModal('Voice settings', 'Choose the devices used for this call.', body, 'Apply', async form => {
        const microphoneId = form.get('microphone'); const cameraId = form.get('camera'); const speakerId = form.get('speaker');
        if (microphoneId) await switchMicrophone(microphoneId);
        if (cameraId && cameraId !== (state.cameraTrack?.getSettings?.().deviceId || '')) await startCamera(cameraId);
        if (speakerId && outputSupported) for (const audio of $$('audio', $('#audioContainer'))) await audio.setSinkId(speakerId);
      });
    } catch (error) { toast(error?.message || 'Could not load voice devices.', true); }
  }
  async function switchMicrophone(deviceId) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId } } });
    const track = stream.getAudioTracks()[0];
    if (!track) { stream.getTracks().forEach(item => item.stop()); throw new Error('Microphone did not provide an audio track.'); }
    track.enabled = !state.muted;
    const previousTracks = state.localStream?.getAudioTracks() || [];
    for (const previous of previousTracks) {
      state.peers.forEach(peer => addLocalTrackToPeer(peer, 'microphone', track, stream));
      state.localStream.removeTrack(previous); previous.stop();
    }
    if (!state.localStream) state.localStream = new MediaStream();
    state.localStream.addTrack(track);
    state.peers.forEach(peer => addLocalTrackToPeer(peer, 'microphone', track, state.localStream));
    const detector = state.speakingAnalyzers.get(state.socket.id);
    if (detector) { cancelAnimationFrame(detector.frame); try { detector.source.disconnect(); detector.analyser.disconnect(); detector.context.close(); } catch { /* already disconnected */ } state.speakingAnalyzers.delete(state.socket.id); }
    track.onended = () => {
      if (!state.localStream?.getAudioTracks().includes(track)) return;
      state.localStream.removeTrack(track);
      state.muted = true;
      removeLocalTrackFromPeers('microphone', track.id);
      updateVoiceSelfStatus();
      toast('Microphone disconnected. Choose another device.', true);
    };
    watchSpeaking(state.socket.id, new MediaStream([track]));
    publishVoiceMediaState();
  }

  const openFriends = () => { if (state.channel && state.channel.id !== state.voiceChannel?.id) state.socket.emit('leaveChannel', { channelId: state.channel.id }); if (state.dm) state.socket.emit('leaveDm', { dmId: state.dm.id }); state.mode = 'friends'; state.channel = null; state.dm = null; setAppRoute('/app/friends'); render(); setMobileOpen(true); };
  $('#friendsNav').onclick = openFriends;
  $('.brand-mark').onclick = event => { event.preventDefault(); openFriends(); };
  $('#friendsAddButton').onclick = $('#addFriendButton').onclick = () => openModal('Add friend', 'Enter your friend’s exact username.', field('Username', 'username', 'e.g. arman'), 'Send request', async form => { await api('/api/friends', { method: 'POST', body: json({ username: form.get('username') }) }); toast('Friend request sent.'); });
  $('#createGroupDmButton').onclick = () => {
    if (state.friends.length < 2) return toast('You need at least two friends to start a group chat.', true);
    const options = state.friends.map(user => `<label class="role-item"><input type="checkbox" name="memberId" value="${escapeHtml(user.id)}">${avatar(user)}<strong>${escapeHtml(displayName(user))}</strong></label>`).join('');
    openModal('Group chat', 'Choose two or more friends.', `<label class="field-label">Group name<input class="modal-input" name="name" maxlength="50" placeholder="Optional"></label><div class="role-list">${options}</div>`, 'Start thread', async form => { const memberIds = form.getAll('memberId'); if (memberIds.length < 2) throw new Error('Choose at least two friends.'); const data = await api('/api/dms', { method: 'POST', body: json({ memberIds, name: form.get('name') }) }); await refresh(); await selectDm(data.dm.id); toast('Group chat created.'); });
  };
  function createServerPrompt() {
    openModal('Create server', 'Create a new space for your community.', field('Server name', 'name', 'e.g. Studio North') + `<label class="field-label">Description<textarea name="description" class="modal-textarea" placeholder="About this space"></textarea></label>`, 'Create server', async form => { const data = await api('/api/servers', { method: 'POST', body: json({ name: form.get('name'), description: form.get('description') }) }); await refresh(); await selectServer(data.server.id); toast('Server created.'); });
  }
  function joinServerPrompt() {
    openModal('Join a server', 'Enter an invite code or paste an invite link.', `<label class="field-label">Invite code or link<input id="inviteCodeInput" class="modal-input" placeholder="Invite code"></label><div class="modal-actions"><button id="joinInviteButton" class="modal-button primary" type="button">Continue</button></div>`);
    $('#joinInviteButton').onclick = () => { const code = $('#inviteCodeInput').value.trim().split(/[/?#]/).filter(Boolean).at(-1); if (!code) return toast('Enter an invite code.', true); location.href = `/invite/${encodeURIComponent(code)}`; };
  }
  function openSpaceModal(mode = 'choose') {
    if (mode === 'create') return createServerPrompt();
    if (mode === 'join') return joinServerPrompt();
    openModal('New space', 'Create a server or join a community with an invite.', `<div class="space-choice-actions"><button id="newServerButton" class="modal-button primary" type="button">Create server</button><button id="joinServerButton" class="modal-button" type="button">Join with an invite</button></div>`);
    $('#newServerButton').onclick = createServerPrompt;
    $('#joinServerButton').onclick = joinServerPrompt;
  }
  $('#addServerButton').onclick = () => openSpaceModal();
  $('#addTextChannel').onclick = () => createChannel('text'); $('#emptyCreateChannel').onclick = () => $('#addTextChannel').click(); $('#addVoiceChannel').onclick = () => createChannel('voice');
  $('#addTextCategory').onclick = () => createCategory('text'); $('#addVoiceCategory').onclick = () => createCategory('voice');
  function createCategory(type) {
    if (!state.server) return;
    const categoryType = type === 'voice' ? 'voice' : 'text';
    openModal(categoryType === 'text' ? 'New text category' : 'New voice category', 'Organize similar channels in this category.', field('Category name', 'name', categoryType === 'text' ? 'Conversations' : 'Voice rooms'), 'Create category', async form => { await api(`/api/servers/${state.server.id}/categories`, { method: 'POST', body: json({ name: form.get('name'), channelType: categoryType }) }); await refresh(); toast('Category created.'); });
  }
  function createChannel(type) {
    if (!state.server) return;
    const categories = state.server.channels.filter(item => item.type === 'category' && item.channelType === type);
    const categorySelect = `<label class="field-label">Category<select class="modal-select" name="categoryId"><option value="">Uncategorized</option>${categories.map(category => `<option value="${escapeHtml(category.id)}">${escapeHtml(category.name)}</option>`).join('')}</select></label>`;
    openModal(type === 'text' ? 'New text channel' : 'New voice channel', 'Choose a channel name and category.', field('Channel name', 'name', type === 'text' ? 'design-talk' : 'lounge') + categorySelect + field('Topic', 'topic', 'Optional'), 'Create channel', async form => { await api(`/api/servers/${state.server.id}/channels`, { method: 'POST', body: json({ name: form.get('name'), topic: form.get('topic'), categoryId: form.get('categoryId'), type }) }); await refresh(); toast('Channel created.'); });
  }
  async function reorderServerItem(item, direction) {
    const server = currentServer(); if (!server || !item) return;
    try { await api(`/api/servers/${server.id}/channel-order`, { method: 'POST', body: json({ itemId: item.id, direction }) }); await refresh(); toast(direction === 'up' ? 'Moved up.' : 'Moved down.'); }
    catch (e) { toast(e.message, true); }
  }
  function manageCategory(categoryId) {
    const category = currentServer()?.channels.find(item => item.id === categoryId && item.type === 'category'); if (!category) return;
    openModal('Edit category', 'Edit the category name and permissions.', field('Category name', 'name', '', 'text', category.name) + `<div class="modal-actions"><button id="categoryUpButton" class="modal-button" type="button" title="Move up" aria-label="Move up">${icon('arrow-up')}</button><button id="categoryDownButton" class="modal-button" type="button" title="Move down" aria-label="Move down">${icon('arrow-down')}</button><button id="categoryPermissionsButton" class="modal-button" type="button">Permissions</button><button id="deleteCategoryButton" class="modal-button danger" type="button">Delete category</button></div>`, 'Save', async form => { await api(`/api/categories/${category.id}`, { method: 'PATCH', body: json({ name: form.get('name') }) }); await refresh(); toast('Category updated.'); });
    $('#categoryUpButton').onclick = () => reorderServerItem(category, 'up'); $('#categoryDownButton').onclick = () => reorderServerItem(category, 'down');
    $('#categoryPermissionsButton').onclick = () => managePermissions(category);
    $('#deleteCategoryButton').onclick = async () => { if (!(await confirmAction(`Delete category “${category.name}”? Its channels will remain.`, { title: 'Delete category', submitLabel: 'Delete category', danger: true }))) return; try { await api(`/api/categories/${category.id}`, { method: 'DELETE' }); modal.close(); await refresh(); if (state.channel) state.channel = currentServer()?.channels.find(item => item.id === state.channel.id) || state.channel; render(); toast('Category deleted.'); } catch (e) { toast(e.message, true); } };
  }
  function managePermissions(target) {
    const server = currentServer(); if (!server) return;
    const permissions = ['viewChannel', target.channelType === 'voice' || target.type === 'voice' ? 'connect' : 'sendMessages'];
    const permissionLabels = { viewChannel: 'Hide channel', sendMessages: 'Disable messaging', connect: 'Disable voice connection' };
    const overrides = target.permissionOverrides || {};
    const options = server.roles.map(role => `<option value="${escapeHtml(role.id)}">${escapeHtml(role.name)}</option>`).join('');
    const checks = permissions.map(permission => `<label><input type="checkbox" name="${permission}"> ${permissionLabels[permission]}</label>`).join('');
    openModal('Channel permissions', 'This restriction applies to members with this role.', `<label class="field-label">Role<select class="modal-select" name="roleId">${options}</select></label><div class="permission-checks">${checks}</div>`, 'Save Permissions', async form => {
      const next = { ...overrides }; const roleId = form.get('roleId');
      const current = next[roleId] || { allow: [], deny: [] };
      const deny = permissions.filter(permission => form.get(permission));
      if (current.allow.length || deny.length) next[roleId] = { allow: current.allow || [], deny }; else delete next[roleId];
      const url = target.type === 'category' ? `/api/categories/${target.id}` : `/api/channels/${target.id}`;
      await api(url, { method: 'PATCH', body: json({ permissionOverrides: next }) });
      await refresh();
      if (target.type !== 'category' && state.channel?.id === target.id) state.channel = currentServer()?.channels.find(item => item.id === target.id) || state.channel;
      toast('Permissions saved.');
    });
    const roleSelect = $('select[name=roleId]', modalContent);
    const updateChecks = () => { const deny = overrides[roleSelect.value]?.deny || []; permissions.forEach(permission => { const check = $(`input[name="${permission}"]`, modalContent); if (check) check.checked = deny.includes(permission); }); };
    roleSelect.onchange = updateChecks; updateChecks();
  }
  async function showInviteManager() {
    const serverId = state.server?.id; if (!serverId) return;
    try {
      const { invites } = await api(`/api/servers/${serverId}/invites`);
      const rows = invites.length ? invites.map(invite => `<div class="invite-row"><input class="modal-input invite-link" readonly value="${escapeHtml(invite.url)}"><small>Created by ${escapeHtml(displayName(invite.creator))} · Expires: ${new Date(invite.expiresAt).toLocaleDateString('en-US')}</small><div><button class="modal-button" type="button" data-copy-invite="${escapeHtml(invite.code)}">Copy</button><button class="modal-button danger" type="button" data-revoke-invite="${escapeHtml(invite.code)}">Revoke</button></div></div>`).join('') : '<div class="side-empty">No active invites.</div>';
      openModal('Server invites', 'Invite links last seven days. Copy or revoke active links.', `<div class="invite-list">${rows}</div><div class="modal-actions"><button id="createInviteButton" class="modal-button primary" type="button">Create invite</button></div>`);
      $$('[data-copy-invite]', modalContent).forEach(button => button.onclick = async () => { const invite = invites.find(item => item.code === button.dataset.copyInvite); if (!invite) return; try { await navigator.clipboard.writeText(invite.url); toast('Invite link copied.'); } catch { toast('Could not copy automatically. Select and copy the link.', true); } });
      $$('[data-revoke-invite]', modalContent).forEach(button => button.onclick = async () => { if (!(await confirmAction('Anyone using this invite link will no longer be able to join.', { title: 'Revoke invite', submitLabel: 'Revoke invite', danger: true }))) return; try { await api(`/api/invites/${encodeURIComponent(button.dataset.revokeInvite)}`, { method: 'DELETE' }); await showInviteManager(); toast('Invite revoked.'); } catch (e) { toast(e.message, true); } });
      $('#createInviteButton').onclick = async () => { try { await api(`/api/servers/${serverId}/invites`, { method: 'POST', body: '{}' }); await showInviteManager(); toast('Invite created.'); } catch (e) { toast(e.message, true); } };
    } catch (e) { toast(e.message, true); }
  }
  $('#inviteButton').onclick = showInviteManager;
  function openServerSettings() {
    const server = state.server; if (!server) return;
    const iconPreview = server.iconUrl ? `<img src="${escapeHtml(server.iconUrl)}" alt="Current icon">` : escapeHtml(server.icon || initials(server.name));
    openModal('Server settings', 'Update this community’s name, description, and icon.', `<div class="server-icon-setting"><div class="server-icon-preview">${iconPreview}</div><label class="field-label">Server icon<input class="modal-input avatar-file-input" name="serverIconFile" type="file" accept="image/png,image/jpeg,image/gif,image/webp"></label><small class="avatar-file-note">PNG, JPEG, GIF, or WebP · up to 2 MB</small>${server.iconUrl ? '<button id="removeServerIcon" class="modal-button danger" type="button">Use a letter icon</button>' : ''}</div>` + field('Server name', 'name', '', 'text', server.name) + `<label class="field-label">Description<textarea name="description" class="modal-textarea">${escapeHtml(server.description || '')}</textarea></label>`, 'Save', async form => {
      const file = form.get('serverIconFile');
      if (file instanceof File && file.size) {
        if (file.size > 2 * 1024 * 1024) throw new Error('Server icon must be 2 MB or smaller.');
        const bytes = new Uint8Array(await file.arrayBuffer()); let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        await api(`/api/servers/${server.id}/icon`, { method: 'POST', body: json({ name: file.name, contentType: file.type, data: btoa(binary) }) });
      }
      await api(`/api/servers/${server.id}`, { method: 'PATCH', body: json({ name: form.get('name'), description: form.get('description') }) });
      await refresh(); toast('Server settings saved.');
    });
    $('#removeServerIcon')?.addEventListener('click', async () => { try { await api(`/api/servers/${server.id}/icon`, { method: 'DELETE' }); await refresh(); openServerSettings(); toast('Custom icon removed.'); } catch (e) { toast(e.message, true); } });
  }
  $('#serverSettingsButton').onclick = openServerSettings;
  $('#channelSettingsButton').onclick = () => {
    const channel = state.channel; if (!channel || !currentServer()) return;
    const categories = currentServer().channels.filter(item => item.type === 'category' && item.channelType === channel.type);
    const categorySelect = `<label class="field-label">Category<select class="modal-select" name="categoryId"><option value="">Uncategorized</option>${categories.map(category => `<option value="${escapeHtml(category.id)}" ${channel.categoryId === category.id ? 'selected' : ''}>${escapeHtml(category.name)}</option>`).join('')}</select></label>`;
    const slowModes = [0, 5, 10, 15, 30, 60, 120, 300];
    const slowModeField = channel.type === 'text' ? `<label class="field-label">Slow mode<select class="modal-select" name="slowModeSeconds">${slowModes.map(seconds => `<option value="${seconds}" ${Number(channel.slowModeSeconds) === seconds ? 'selected' : ''}>${seconds ? `${seconds} seconds` : 'Off'}</option>`).join('')}</select></label>` : '';
    openModal('Channel settings', 'Edit the channel name, topic, category, slow mode, and permissions.', field('Channel name', 'name', '', 'text', channel.name) + categorySelect + `<label class="field-label">Topic<textarea name="topic" class="modal-textarea">${escapeHtml(channel.topic || '')}</textarea></label>` + slowModeField + `<div class="modal-actions"><button id="channelUpButton" class="modal-button" type="button" title="Move up" aria-label="Move up">${icon('arrow-up')}</button><button id="channelDownButton" class="modal-button" type="button" title="Move down" aria-label="Move down">${icon('arrow-down')}</button><button id="channelPermissionsButton" class="modal-button" type="button">Permissions</button><button id="deleteChannelButton" class="modal-button danger" type="button">Delete channel</button></div>`, 'Save changes', async form => { await api(`/api/channels/${channel.id}`, { method: 'PATCH', body: json({ name: form.get('name'), topic: form.get('topic'), categoryId: form.get('categoryId'), slowModeSeconds: channel.type === 'text' ? Number(form.get('slowModeSeconds')) : undefined }) }); await refresh(); if (state.channel?.id === channel.id) state.channel = currentServer()?.channels.find(item => item.id === channel.id) || state.channel; render(); toast('Settings saved.'); });
    $('#channelUpButton').onclick = () => reorderServerItem(channel, 'up'); $('#channelDownButton').onclick = () => reorderServerItem(channel, 'down');
    $('#channelPermissionsButton').onclick = () => managePermissions(channel);
    $('#deleteChannelButton').onclick = async () => { if (!(await confirmAction(`Delete channel “${channel.name}”?`, { title: 'Delete channel', submitLabel: 'Delete channel', danger: true }))) return; try { await api(`/api/channels/${channel.id}`, { method: 'DELETE' }); modal.close(); state.channel = null; await refresh(); const server = currentServer(); const next = server?.channels.find(item => item.type === 'text'); if (next) await selectChannel(next.id); else { state.mode = 'friends'; render(); } toast('Channel deleted.'); } catch (e) { toast(e.message, true); } };
  };
  $('#channelNotificationsButton').onclick = () => {
    const channel = state.channel; if (!channel || channel.type !== 'text') return;
    const durations = [['off', 'On'], ['1h', '1 hour'], ['8h', '8 hours'], ['24h', '1 day'], ['7d', '1 week'], ['forever', 'Until I turn it back on']];
    const selected = !channel.muted ? 'off' : !channel.mutedUntil ? 'forever' : channel.mutedUntil - Date.now() <= 3600000 ? '1h' : channel.mutedUntil - Date.now() <= 28800000 ? '8h' : channel.mutedUntil - Date.now() <= 86400000 ? '24h' : '7d';
    openModal('Channel notifications', `Choose when notifications for #${channel.name} should be muted.`, `<label class="field-label">Notification setting<select class="modal-select" name="duration">${durations.map(([value, label]) => `<option value="${value}" ${selected === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label><p class="settings-note">Muting a channel also pauses unread counts and mention notifications.</p>`, 'Save', async form => {
      const result = await api(`/api/channels/${channel.id}/notifications`, { method: 'PATCH', body: json({ duration: form.get('duration') }) });
      channel.muted = result.muted; channel.mutedUntil = result.mutedUntil; channel.unreadCount = result.unreadCount;
      const current = state.servers.flatMap(server => server.channels).find(item => item.id === channel.id);
      if (current) { current.muted = result.muted; current.mutedUntil = result.mutedUntil; current.unreadCount = result.unreadCount; }
      render(); toast(result.muted ? 'Channel notifications muted.' : 'Channel notifications enabled.');
    });
  };
  function openServerNotificationSettings(serverId) {
    const server = state.servers.find(item => item.id === serverId);
    if (!server) return;
    const durations = [['off', 'On'], ['1h', '1 hour'], ['8h', '8 hours'], ['24h', '1 day'], ['7d', '1 week'], ['forever', 'Until I turn it back on']];
    const remaining = Number(server.mutedUntil) - Date.now();
    const selected = !server.muted ? 'off' : !server.mutedUntil ? 'forever' : remaining <= 3600000 ? '1h' : remaining <= 28800000 ? '8h' : remaining <= 86400000 ? '24h' : '7d';
    openModal('Server notifications', `Mute notifications for “${server.name}” for a while.`, `<label class="field-label">Notification setting<select class="modal-select" name="duration">${durations.map(([value, label]) => `<option value="${value}" ${selected === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label><p class="settings-note">This setting affects only your account and pauses notifications and unread counts for this server.</p>`, 'Save', async form => {
      const result = await api(`/api/servers/${serverId}/notifications`, { method: 'PATCH', body: json({ duration: form.get('duration') }) });
      server.muted = result.muted; server.mutedUntil = result.mutedUntil;
      if (state.server?.id === serverId) state.server = server;
      await refresh();
      toast(result.muted ? 'Server notifications muted.' : 'Server notifications enabled.');
    });
  }
  $('#dmSettingsButton').onclick = () => {
    const dm = state.dm; if (!dm?.isGroup) return;
    openModal('Group chat settings', 'Change the group name, add a member, or leave the conversation.', `<label class="field-label">Group name<input class="modal-input" name="name" maxlength="50" value="${escapeHtml(dm.name || '')}" placeholder="Group name"></label><div class="modal-actions"><button id="addDmMemberButton" class="modal-button" type="button">Add member</button><button id="leaveDmButton" class="modal-button danger" type="button">Leave group</button></div>`, 'Save name', async form => { await api(`/api/dms/${dm.id}`, { method: 'PATCH', body: json({ name: form.get('name') }) }); await refresh(); });
    $('#addDmMemberButton').onclick = () => {
      const candidates = state.friends.filter(user => !dm.memberIds.includes(user.id));
      if (!candidates.length) return toast('No other friends to add.', true);
      openModal('Add to group', 'Add a friend to this conversation.', `<div class="role-list">${candidates.map(user => `<label class="role-item"><input type="radio" name="userId" value="${escapeHtml(user.id)}" required>${avatar(user)}<strong>${escapeHtml(displayName(user))}</strong></label>`).join('')}</div>`, 'Add', async form => { await api(`/api/dms/${dm.id}/members`, { method: 'POST', body: json({ userId: form.get('userId') }) }); await refresh(); toast('Member added to the group.'); });
    };
    $('#leaveDmButton').onclick = async () => { if (!(await confirmAction('You will stop receiving messages from this group until someone adds you again.', { title: 'Leave group chat', submitLabel: 'Leave group', danger: true }))) return; try { await api(`/api/dms/${dm.id}/leave`, { method: 'POST', body: '{}' }); state.socket.emit('leaveDm', { dmId: dm.id }); modal.close(); state.dm = null; state.mode = 'friends'; await refresh(); render(); } catch (e) { toast(e.message, true); } };
  };
  $('#activeServerMenu').onclick = () => {
    if (!state.server) return;
    const isOwner = state.server.ownerId === state.me.id;
    const canAudit = isOwner || canManagePermission('manageMembers') || canManagePermission('manageRoles');
    const controls = canManage() ? `${canAudit ? '<button id="auditLogButton" class="modal-button" type="button">Audit log</button>' : ''}${canManagePermission('manageRoles') ? '<button id="roleManageButton" class="modal-button" type="button">Create role</button>' : ''}${canManagePermission('manageMembers') ? '<button id="manageBansButton" class="modal-button" type="button">Banned members</button>' : ''}${isOwner ? '<button id="deleteServerButton" class="modal-button danger" type="button">Delete server</button>' : ''}` : '';
    openModal('Manage server', 'Manage settings, notifications, events, and membership for this community.', `<div class="modal-actions"><button id="serverNotificationsButton" class="modal-button" type="button">Server notifications</button><button id="serverEventsButton" class="modal-button" type="button">Server events</button>${controls}${isOwner ? '' : '<button id="leaveServerButton" class="modal-button danger" type="button">Leave server</button>'}</div>`);
    $('#serverNotificationsButton')?.addEventListener('click', () => openServerNotificationSettings(state.server.id));
    $('#serverEventsButton')?.addEventListener('click', () => showServerEvents(state.server.id));
    $('#auditLogButton')?.addEventListener('click', () => showAuditLog(state.server.id));
    $('#roleManageButton')?.addEventListener('click', () => roleModal());
    $('#manageBansButton')?.addEventListener('click', () => bansModal());
    $('#deleteServerButton')?.addEventListener('click', async () => { if (!(await confirmAction('This server and all of its channels, messages, and members will be removed.', { title: 'Delete server', submitLabel: 'Delete server', danger: true }))) return; try { await api(`/api/servers/${state.server.id}`, { method: 'DELETE' }); modal.close(); state.server = null; await refresh(); state.mode = 'friends'; render(); } catch (e) { toast(e.message, true); } });
    $('#leaveServerButton')?.addEventListener('click', async () => { if (!(await confirmAction(`Leave “${state.server.name}”?`, { title: 'Leave server', submitLabel: 'Leave server', danger: true }))) return; try { const serverId = state.server.id; await api(`/api/servers/${serverId}/leave`, { method: 'POST', body: '{}' }); modal.close(); state.server = null; state.channel = null; await refresh(); state.mode = state.servers.length ? 'channel' : 'friends'; if (state.servers[0]) await selectServer(state.servers[0].id); else render(); toast('You left the server.'); } catch (e) { toast(e.message, true); } });
  };
  async function showAuditLog(serverId) {
    try {
      const { entries } = await api(`/api/servers/${serverId}/audit-logs`);
      const labels = { 'server.update': 'updated server settings', 'server.owner.transfer': 'transferred server ownership to', 'channel.create': 'created a channel', 'channel.update': 'updated a channel', 'channel.delete': 'deleted a channel', 'category.create': 'created a category', 'category.update': 'updated a category', 'category.delete': 'deleted a category', 'role.create': 'created a role', 'role.update': 'updated a role', 'role.delete': 'deleted a role', 'member.kick': 'removed a member', 'member.ban': 'banned a member', 'member.unban': 'unbanned a member', 'member.role.add': 'added a role to a member', 'member.role.remove': 'removed a role from a member', 'event.create': 'created an event', 'event.update': 'updated an event', 'event.delete': 'deleted an event' };
      const rows = entries.length ? entries.map(entry => `<article class="audit-log-row"><div><strong>${escapeHtml(entry.actorName || 'Moderator')}</strong> ${escapeHtml(labels[entry.action] || 'performed an action')} <strong>${escapeHtml(entry.targetName || '')}</strong></div><time>${new Date(entry.createdAt).toLocaleString('en-US')}</time>${entry.reason ? `<p>Reason: ${escapeHtml(entry.reason)}</p>` : ''}</article>`).join('') : '<div class="side-empty">No moderation actions yet.</div>';
      openModal('Server audit log', 'The latest 100 moderation actions for this server', `<div class="audit-log-list">${rows}</div>`);
    } catch (e) { toast(e.message, true); }
  }
  function localDateTimeValue(value) {
    if (!value) return '';
    const date = new Date(value); if (Number.isNaN(date.getTime())) return '';
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  async function showServerEvents(serverId) {
    try {
      const { events } = await api(`/api/servers/${serverId}/events`);
      const canCreate = canManagePermission('manageChannels');
      const rows = events.length ? events.map(event => {
        const canEdit = event.creatorId === state.me.id || canCreate; const isPast = Date.parse(event.startAt) <= Date.now();
        return `<article class="server-event-card"><div class="server-event-meta"><time>${new Date(event.startAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}</time><span>${event.attendeeCount} attendees</span></div><h3>${escapeHtml(event.name)}</h3>${event.location ? `<div class="server-event-location">⌖ ${escapeHtml(event.location)}</div>` : ''}${event.description ? `<p>${escapeHtml(event.description)}</p>` : ''}<div class="modal-actions"><button class="modal-button ${event.attending ? '' : 'primary'}" type="button" data-event-rsvp="${escapeHtml(event.id)}" ${isPast ? 'disabled' : ''}>${isPast ? 'Ended' : event.attending ? 'Cancel RSVP' : 'Attend'}</button>${canEdit ? `${!isPast ? `<button class="modal-button" type="button" data-event-edit="${escapeHtml(event.id)}">Edit</button>` : ''}<button class="modal-button danger" type="button" data-event-delete="${escapeHtml(event.id)}">Delete</button>` : ''}</div></article>`;
      }).join('') : '<div class="side-empty">No upcoming events.</div>';
      const createButton = canCreate ? '<button id="createServerEvent" class="modal-button primary" type="button">Create event</button>' : '';
      openModal('Server events', 'See what is happening in this community.', `${createButton}<div id="serverEventList" class="server-event-list">${rows}</div>`);
      $('#createServerEvent')?.addEventListener('click', () => serverEventForm(serverId));
      $$('[data-event-rsvp]', modalContent).forEach(button => button.onclick = async () => { const event = events.find(item => item.id === button.dataset.eventRsvp); if (!event) return; try { await api(`/api/events/${event.id}/rsvp`, { method: 'POST', body: json({ attending: !event.attending }) }); await showServerEvents(serverId); } catch (e) { toast(e.message, true); } });
      $$('[data-event-edit]', modalContent).forEach(button => button.onclick = () => { const event = events.find(item => item.id === button.dataset.eventEdit); if (event) serverEventForm(serverId, event); });
      $$('[data-event-delete]', modalContent).forEach(button => button.onclick = async () => { const event = events.find(item => item.id === button.dataset.eventDelete); if (!event || !(await confirmAction(`Delete event “${event.name}”?`, { title: 'Delete event', submitLabel: 'Delete event', danger: true }))) return; try { await api(`/api/events/${event.id}`, { method: 'DELETE' }); await showServerEvents(serverId); } catch (e) { toast(e.message, true); } });
    } catch (e) { toast(e.message, true); }
  }
  function serverEventForm(serverId, event = null) {
    const title = event ? 'Edit event' : 'Create event';
    const start = localDateTimeValue(event?.startAt);
    const end = localDateTimeValue(event?.endAt);
    const body = field('Event name', 'name', '', 'text', event?.name || '') + `<label class="field-label">Start<input class="modal-input" type="datetime-local" name="startAt" value="${escapeHtml(start)}" required></label><label class="field-label">End (optional)<input class="modal-input" type="datetime-local" name="endAt" value="${escapeHtml(end)}"></label><label class="field-label">Location or channel (optional)<input class="modal-input" type="text" name="location" value="${escapeHtml(event?.location || '')}"></label><label class="field-label">Description<textarea name="description" class="modal-textarea" maxlength="1000">${escapeHtml(event?.description || '')}</textarea></label>`;
    openModal(title, 'Event times use your device’s local time.', body, event ? 'Save changes' : 'Create event', async form => {
      const startAt = new Date(form.get('startAt')); const endInput = form.get('endAt'); const endAt = endInput ? new Date(endInput) : null;
      if (Number.isNaN(startAt.getTime()) || (endAt && Number.isNaN(endAt.getTime()))) throw new Error('Enter valid event times.');
      const payload = { name: form.get('name'), startAt: startAt.toISOString(), endAt: endAt?.toISOString() || null, location: form.get('location'), description: form.get('description') };
      await api(event ? `/api/events/${event.id}` : `/api/servers/${serverId}/events`, { method: event ? 'PATCH' : 'POST', body: json(payload) });
      toast(event ? 'Event updated.' : 'Event created.');
    });
  }
  function bansModal() {
    const server = currentServer(); if (!server) return;
    const list = server.bans?.length ? server.bans.map(ban => `<div class="friend-row">${avatar(ban.user)}<div class="friend-row-copy"><strong>${escapeHtml(displayName(ban.user))}</strong><small>${escapeHtml(ban.reason || 'No reason provided')}</small></div><button class="modal-button" data-unban="${escapeHtml(ban.userId)}">Unblock</button></div>`).join('') : '<div class="side-empty">No banned members.</div>';
    openModal('Banned members', 'You can restore access for these people.', list);
    $$('[data-unban]', modalContent).forEach(button => button.onclick = async () => { try { await api(`/api/servers/${server.id}/bans/${button.dataset.unban}`, { method: 'DELETE' }); await refresh(); bansModal(); } catch (e) { toast(e.message, true); } });
  }
  function roleModal() {
    const server = currentServer(); if (!server) return;
    const actorPosition = server.ownerId === state.me.id ? Infinity : Math.max(0, ...(server.memberRoleIds || []).map(id => server.roles.find(role => role.id === id)?.position || 0));
    const manageable = server.roles.filter(role => role.position > 0 && (server.ownerId === state.me.id || role.position < actorPosition)).sort((a, b) => b.position - a.position);
    const rows = manageable.length ? manageable.map(role => `<div class="role-item"><span class="role-swatch" style="background:${escapeHtml(role.color)}"></span><strong>${escapeHtml(role.name)}</strong><small>${role.permissions.length} permissions</small><button class="modal-button" type="button" data-edit-role="${escapeHtml(role.id)}">Edit</button><button class="modal-button danger" type="button" data-delete-role="${escapeHtml(role.id)}">Delete</button></div>`).join('') : '<div class="side-empty">No manageable roles.</div>';
    openModal('Manage roles', 'Manage this server’s roles and permissions.', `<div class="role-list">${rows}</div><div class="modal-actions"><button id="createRoleButton" class="modal-button primary" type="button">Create role</button></div>`);
    $('#createRoleButton').onclick = () => roleForm();
    $$('[data-edit-role]', modalContent).forEach(button => button.onclick = () => roleForm(server.roles.find(role => role.id === button.dataset.editRole)));
    $$('[data-delete-role]', modalContent).forEach(button => button.onclick = async () => { const role = server.roles.find(item => item.id === button.dataset.deleteRole); if (!role || !(await confirmAction(`Delete role “${role.name}”?`, { title: 'Delete role', submitLabel: 'Delete role', danger: true }))) return; try { await api(`/api/servers/${server.id}/roles/${role.id}`, { method: 'DELETE' }); await refresh(); roleModal(); toast('Role deleted.'); } catch (e) { toast(e.message, true); } });
  }
  function roleForm(role = null) {
    const permissions = ['manageChannels', 'manageRoles', 'manageMessages', 'manageMembers', 'invite'];
    const labels = ['Manage channels', 'Manage roles', 'Manage messages', 'Manage members', 'Invite members'];
    const fields = permissions.map((permission, index) => `<label><input type="checkbox" name="${permission}" ${role?.permissions.includes(permission) ? 'checked' : ''}> ${labels[index]}</label>`).join('');
    openModal(role ? 'Edit Role' : 'Create role', 'Choose a role name, color, and permissions.', field('Role name', 'name', 'Chat moderator', 'text', role?.name || '') + `<label class="field-label">Color<input class="modal-input" name="color" type="color" value="${escapeHtml(role?.color || '#22ceba')}"></label><div class="permission-checks">${fields}</div>`, role ? 'Save changes' : 'Create role', async form => {
      const payload = { name: form.get('name'), color: form.get('color'), permissions: permissions.filter(key => form.get(key)) };
      await api(role ? `/api/servers/${state.server.id}/roles/${role.id}` : `/api/servers/${state.server.id}/roles`, { method: role ? 'PATCH' : 'POST', body: json(payload) });
      await refresh(); toast(role ? 'Role updated.' : 'Role created.'); setTimeout(() => roleModal(), 0);
    });
  }
  async function openAvatarCropper(file) {
    if (file.size > 2 * 1024 * 1024) return toast('Profile image must be 2 MB or smaller.', true);
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type)) return toast('Choose a PNG, JPEG, GIF, or WebP image.', true);
    const objectUrl = URL.createObjectURL(file);
    const image = new Image();
    image.src = objectUrl;
    try { await image.decode(); } catch { URL.revokeObjectURL(objectUrl); return toast('This image could not be opened.', true); }
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    let zoom = 1; let x = (image.naturalWidth - side) / 2; let y = (image.naturalHeight - side) / 2; let drag = null;
    openModal('Edit profile picture', 'Drag the image inside the square and adjust the zoom.', `<div class="avatar-cropper"><canvas id="avatarCropCanvas" width="360" height="360" aria-label="Square avatar crop preview"></canvas><label class="avatar-zoom-label">Zoom<input id="avatarZoom" type="range" min="1" max="3" step="0.01" value="1"></label><div class="avatar-crop-actions"><button id="cancelAvatarCrop" class="modal-button" type="button">Cancel</button><button id="applyAvatarCrop" class="modal-button primary" type="button">Apply</button></div></div>`);
    const canvas = $('#avatarCropCanvas'); const context = canvas.getContext('2d');
    const draw = () => { const cropSide = side / zoom; x = Math.max(0, Math.min(image.naturalWidth - cropSide, x)); y = Math.max(0, Math.min(image.naturalHeight - cropSide, y)); canvas.width = canvas.height = 360; context.clearRect(0, 0, 360, 360); context.drawImage(image, x, y, cropSide, cropSide, 0, 0, 360, 360); };
    draw();
    $('#avatarZoom').oninput = event => { const cropSide = side / zoom; const centerX = x + cropSide / 2; const centerY = y + cropSide / 2; zoom = Number(event.currentTarget.value); const nextSide = side / zoom; x = centerX - nextSide / 2; y = centerY - nextSide / 2; draw(); };
    canvas.onpointerdown = event => { drag = { startX: event.clientX, startY: event.clientY, x, y }; canvas.setPointerCapture(event.pointerId); };
    canvas.onpointermove = event => { if (!drag) return; const cropSide = side / zoom; const scale = cropSide / canvas.clientWidth; x = drag.x - (event.clientX - drag.startX) * scale; y = drag.y - (event.clientY - drag.startY) * scale; draw(); };
    canvas.onpointerup = () => { drag = null; };
    $('#cancelAvatarCrop').onclick = () => modal.close();
    $('#applyAvatarCrop').onclick = async event => {
      const button = event.currentTarget; button.disabled = true;
      try {
        const output = document.createElement('canvas'); output.width = output.height = 512;
        output.getContext('2d').drawImage(image, x, y, side / zoom, side / zoom, 0, 0, 512, 512);
        const dataUrl = output.toDataURL('image/jpeg', 0.9); const data = dataUrl.split(',')[1];
        await api('/api/me/avatar', { method: 'POST', body: json({ name: `${file.name.replace(/\.[^.]+$/, '') || 'avatar'}.jpg`, contentType: 'image/jpeg', data }) });
        modal.close(); await refresh(); toast('Profile picture updated.');
      } catch (error) { toast(error.message || 'Could not save profile picture.', true); button.disabled = false; }
    };
    modal.addEventListener('close', () => URL.revokeObjectURL(objectUrl), { once: true });
  }
  function openAccountSettings() {
    const returnPath = location.pathname === '/app/settings' ? '/app/friends' : location.pathname;
    setAppRoute('/app/settings');
    $('#modal').addEventListener('close', () => {
      if (location.pathname === '/app/settings') history.replaceState({}, '', `${returnPath}${location.search}`);
    }, { once: true });
    const prefs = state.settings.notifications || {};
    const notificationOptions = `<div class="notification-settings"><strong>Notifications</strong><label><input type="checkbox" name="mentionToasts" ${prefs.mentionToasts === false ? '' : 'checked'}> In-app mention notifications</label><label><input type="checkbox" name="callToasts" ${prefs.callToasts === false ? '' : 'checked'}> Incoming call notifications</label><label><input type="checkbox" name="desktopNotifications" ${prefs.desktopNotifications ? 'checked' : ''}> Desktop notifications for mentions and calls</label><small>Desktop notifications require browser permission.</small></div>`;
    const accountSettings = `<div class="settings-layout"><nav class="settings-nav" aria-label="Account settings sections"><a href="#settings-profile" aria-current="location">Profile</a><a href="#settings-preferences">Preferences</a></nav><div class="settings-main"><section id="settings-profile" class="settings-section"><h3>Profile</h3><p>Choose how people see you across KAVARE.</p>${field('Display name', 'displayName', '', 'text', displayName(state.me))}<label class="field-label">Profile picture<input class="modal-input avatar-file-input" name="avatarFile" type="file" accept="image/png,image/jpeg,image/gif,image/webp"></label><small class="avatar-file-note">PNG, JPEG, GIF, or WebP · up to 2 MB</small><label class="field-label">About me<textarea class="modal-textarea" name="about">${escapeHtml(state.me.about || '')}</textarea></label><label class="field-label">Status<select name="status" class="modal-select"><option value="online">Online</option><option value="idle">Idle</option><option value="dnd">Do not disturb</option><option value="invisible">Invisible</option></select></label><div class="modal-actions"><button id="logoutButton" type="button" class="modal-button danger">Sign out</button></div></section><section id="settings-preferences" class="settings-section"><h3>Preferences</h3><p>Control the notifications you receive.</p>${notificationOptions}</section></div></div>`;
    openModal('Account settings', 'Manage your profile, presence, and notifications.', accountSettings, 'Save', async form => {
      let desktopNotifications = form.get('desktopNotifications') === 'on';
      if (desktopNotifications && typeof Notification !== 'undefined' && Notification.permission !== 'granted') desktopNotifications = await Notification.requestPermission() === 'granted';
      if (desktopNotifications && typeof Notification === 'undefined') desktopNotifications = false;
      await api('/api/me', { method: 'PATCH', body: json({ displayName: form.get('displayName'), about: form.get('about'), status: form.get('status'), settings: { notifications: { mentionToasts: form.get('mentionToasts') === 'on', callToasts: form.get('callToasts') === 'on', desktopNotifications } } }) });
      await refresh(); toast(desktopNotifications || !form.get('desktopNotifications') ? 'Account settings saved.' : 'Settings saved, but desktop notification permission is off.');
    });
    modal.classList.add('settings-modal');
    $$('.settings-nav a', modalContent).forEach(link => link.addEventListener('click', () => {
      $$('.settings-nav a', modalContent).forEach(item => item.removeAttribute('aria-current'));
      link.setAttribute('aria-current', 'location');
    }));
    const status = $('select[name=status]', modalContent); if (status) status.value = state.me.availability || state.me.status || 'online';
    $('input[name=avatarFile]', modalContent).onchange = event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) openAvatarCropper(file); };
    $('#logoutButton').onclick = async () => { try { await api('/api/auth/logout', { method: 'POST', body: '{}' }); location.href = '/app'; } catch (error) { toast(error.message, true); } };
  }
  $('#userSettingsButton').onclick = $('#accountMenuButton').onclick = openAccountSettings;
  $('#messageForm').onsubmit = async event => { event.preventDefault(); const text = $('#messageInput').value.trim(); if (!text) return; try { const payload = { text, replyTo: state.replyTo?.id }; if (state.mode === 'dm' && state.dm) await api(`/api/dms/${state.dm.id}/messages`, { method: 'POST', body: json(payload) }); else if (state.mode === 'channel' && state.channel?.type === 'text') await api(`/api/channels/${state.channel.id}/messages`, { method: 'POST', body: json(payload) }); else return toast('Choose a text channel to send a message.', true); $('#messageInput').value = ''; state.replyTo = null; $('#replyBanner').hidden = true; } catch (e) { toast(e.message, true); } };
  $('#attachmentButton').onclick = () => {
    if (!(state.mode === 'dm' && state.dm) && !(state.mode === 'channel' && state.channel?.type === 'text')) return toast('Choose a conversation or text channel.', true);
    $('#attachmentInput').click();
  };
  $('#attachmentInput').onchange = async event => {
    const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (!file) return;
    if (file.size > 8 * 1024 * 1024) return toast('Maximum file size is 8 MB.', true);
    const isThread = Boolean(state.openThreadId && state.mode === 'channel');
    const isDm = state.mode === 'dm' && state.dm;
    const targetId = isDm ? state.dm.id : state.channel?.id;
    const basePath = isDm ? `/api/dms/${targetId}` : `/api/channels/${targetId}`;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer()); let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      const uploaded = await api(`${basePath}/attachments`, { method: 'POST', body: json({ name: file.name, contentType: file.type, data: btoa(binary) }) });
      if (isThread) await api(`/api/threads/${state.openThreadId}/messages`, { method: 'POST', body: json({ text: '', attachmentId: uploaded.attachment.id }) });
      else await api(`${basePath}/messages`, { method: 'POST', body: json({ text: $('#messageInput').value.trim(), attachmentId: uploaded.attachment.id, replyTo: state.replyTo?.id }) });
      $('#messageInput').value = ''; state.replyTo = null; $('#replyBanner').hidden = true; toast('File sent.');
    } catch (e) { toast(e.message, true); }
  };
  function openEmojiPicker(onSelect) {
    const categories = {
      'Faces': '😀 😃 😄 😁 😆 😅 😂 🤣 🥹 😊 😇 🙂 🙃 😉 😌 😍 🥰 😘 😋 😎 🤓 🧐 🤔 🤨 😐 😑 😶 🙄 😏 😣 😥 😮 🤐 😯 😪 😫 🥱 😴 😷 🤒 🤕 🤢 🤮 🤧 🥵 🥶 🥴 😵 🤯 😱 😨 😰 😢 😭 😤 😡 🤬 🤗 🤭 🫢 🫣 🤫 🫡 🤥 😈 👻 💀 🤖 💩',
      'Hands & gestures': '👋 🤚 🖐️ ✋ 🖖 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 👐 🤲 🙏 💪 🫶 👀',
      'Hearts': '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❤️‍🔥 ❤️‍🩹 ❣️ 💕 💞 💓 💗 💖 💘 💝',
      'Nature': '🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🦋 🐢 🐬 🐳 🌱 🌿 🍀 🌵 🌲 🌳 🌸 🌼 🌻 🌙 ⭐ 🌈 ☀️ 🔥 💧 🌊',
      'Food': '🍎 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍒 🍑 🥭 🍍 🥑 🍕 🍔 🍟 🌮 🍜 🍣 🍰 🎂 🍩 🍪 ☕ 🧋 🥤',
      'Activities': '⚽ 🏀 🏈 ⚾ 🎾 🏐 🎱 🏓 🏸 🥊 🎮 🕹️ 🎲 🧩 🎨 🎭 🎤 🎧 🎸 🎹 🎬',
      'Symbols': '✅ ☑️ ❌ ⛔ 🚫 ⚠️ ❓ ❗ 💯 🔔 🔕 💬 💭 💡 ✨ 🎉 🎊 🏆 🥇 🚀 🛠️ 🔒 🔑 📌 📎 📷 📱 💻'
    };
    let activeCategory = 'All';
    const emojiLabels = { '😀': 'smile', '😂': 'laugh', '🤣': 'laughing', '🥹': 'tears of joy', '😍': 'love', '🥰': 'affection', '😎': 'cool', '🤔': 'thinking', '😭': 'cry', '😡': 'angry', '🤗': 'hug', '👋': 'wave', '👏': 'clap', '🙌': 'hooray', '🙏': 'please / thanks', '👍': 'like', '👎': 'dislike', '💪': 'strong', '❤️': 'love heart', '💚': 'green heart', '🔥': 'fire', '✨': 'sparkles', '🎉': 'celebration', '✅': 'yes', '❌': 'no', '💡': 'idea', '🚀': 'rocket', '☕': 'coffee', '🍕': 'pizza', '🎮': 'game', '🐱': 'cat', '🐶': 'dog', '🌱': 'plant', '🌈': 'rainbow', '⭐': 'star', '💯': 'perfect' };
    const all = Object.entries(categories).flatMap(([category, values]) => values.split(' ').map(emoji => ({ category, emoji })));
    openModal('Emoji', 'Choose a category or search emoji names.', `<input id="emojiSearch" class="modal-input emoji-search" type="search" placeholder="e.g. smile, heart, or game" autocomplete="off"><div class="emoji-categories"><button type="button" class="emoji-category active" data-emoji-category="All">All</button>${Object.keys(categories).map(category => `<button type="button" class="emoji-category" data-emoji-category="${escapeHtml(category)}">${escapeHtml(category)}</button>`).join('')}</div><div id="emojiGrid" class="emoji-grid"></div>`);
    const drawEmojis = () => {
      const query = $('#emojiSearch').value.trim().toLocaleLowerCase('en');
      const results = all.filter(item => (activeCategory === 'All' || item.category === activeCategory) && (!query || `${item.emoji} ${item.category} ${emojiLabels[item.emoji] || ''}`.toLocaleLowerCase('en').includes(query)));
      $('#emojiGrid').innerHTML = results.map(item => `<button type="button" class="emoji-choice" data-emoji-choice="${escapeHtml(item.emoji)}" title="${escapeHtml(item.category)}">${item.emoji}</button>`).join('') || '<span class="side-empty">No emoji found.</span>';
      $$('[data-emoji-choice]', modalContent).forEach(button => button.onclick = async () => { const emoji = button.dataset.emojiChoice; modal.close(); await onSelect(emoji); });
    };
    $$('[data-emoji-category]', modalContent).forEach(button => button.onclick = () => { activeCategory = button.dataset.emojiCategory; $$('.emoji-category', modalContent).forEach(item => item.classList.toggle('active', item === button)); drawEmojis(); });
    $('#emojiSearch').oninput = drawEmojis; drawEmojis();
  }
  $('#emojiButton').onclick = () => openEmojiPicker(emoji => { const input = $('#messageInput'); input.value += emoji; input.focus(); });
  $('#cancelReply').onclick = () => { state.replyTo = null; $('#replyBanner').hidden = true; };
  $('#pinnedWrap').onclick = showPinnedMessages;
  $('#messageInput').oninput = () => { if (state.mode === 'channel' && state.channel) state.socket.emit('typing', { channelId: state.channel.id }); else if (state.mode === 'dm' && state.dm) state.socket.emit('dmTyping', { dmId: state.dm.id }); };
  $('#messages').addEventListener('scroll', event => {
    const list = event.currentTarget; const history = state.history; if (!history || history.loading) return;
    if (list.scrollTop < 70 && history.hasBefore) loadHistory('before');
    else if (list.scrollHeight - list.scrollTop - list.clientHeight < 70 && history.hasAfter) loadHistory('after');
  });
  $('#leaveVoice').onclick = () => leaveVoice();
  $('#dmVoiceCall').onclick = () => { if (state.dm) startDmCall(state.dm.id, false); };
  $('#dmVideoCall').onclick = () => { if (state.dm) startDmCall(state.dm.id, true); };
  $('#acceptDmCall').onclick = () => { const call = state.incomingDmCall; if (call) startDmCall(call.dmId, call.video, false); };
  $('#declineDmCall').onclick = () => { if (!state.incomingDmCall) return; state.socket.emit('declineDmCall', { dmId: state.incomingDmCall.dmId }); clearTimeout(state.dmCallInviteTimer); state.incomingDmCall = null; renderHeader(); };
  $('#voiceMute').onclick = () => { state.muted = !state.muted; state.localStream?.getAudioTracks().forEach(track => track.enabled = !state.muted); updateVoiceSelfStatus(); };
  $('#voiceDeafen').onclick = () => { state.deafened = !state.deafened; $$('audio', $('#audioContainer')).forEach(audio => audio.muted = state.deafened); updateVoiceSelfStatus(); };
  $('#stageMute').onclick = $('#voiceMute').onclick;
  $('#stageDeafen').onclick = $('#voiceDeafen').onclick;
  $('#voiceCamera').onclick = $('#stageCamera').onclick = toggleCamera;
  $('#voiceShare').onclick = $('#stageShare').onclick = toggleShare;
  $('#leaveVoice').onclick = $('#stageLeave').onclick = () => leaveVoice();
  $('#stageVoiceSettings').onclick = openVoiceSettings;
  function updateVoiceSelfStatus() {
    const self = state.voiceChannel && state.voiceMembersByChannel.get(state.voiceChannel.id)?.find(member => member.user.id === state.me.id);
    if (self) { self.muted = state.muted; self.deafened = state.deafened; self.cameraOn = Boolean(state.cameraTrack); self.screenSharing = Boolean(state.screenTrack); }
    publishVoiceMediaState();
    renderSidebar();
    renderAccount();
  }
  $$('.friend-tab').forEach(button => button.onclick = () => { state.friendTab = button.dataset.friendTab; renderFriends(); });
  $('#searchInput').addEventListener('keydown', async event => {
    if (event.key !== 'Enter') return;
    const query = event.currentTarget.value.trim(); if (query.length < 2) return;
    try {
      const data = await api(`/api/search?q=${encodeURIComponent(query)}`);
      openModal('Search results', `Results for “${query}”`, data.results.length ? data.results.slice(0, 20).map(item => `<button class="friend-row search-result" type="button" data-search-kind="${escapeHtml(item.targetKind)}" data-search-id="${escapeHtml(item.targetId)}" data-message-id="${escapeHtml(item.id)}"><div class="friend-row-copy"><strong>${escapeHtml(item.targetName)}</strong><small>${escapeHtml(item.authorName)} · ${escapeHtml(item.text.slice(0, 180))}</small></div><span class="search-result-date">${new Date(item.createdAt).toLocaleDateString('en-US')}</span></button>`).join('') : '<div class="side-empty">No results found.</div>');
      $$('.search-result', modalContent).forEach(button => button.onclick = async () => {
        const { searchKind, searchId, messageId } = button.dataset; modal.close();
        if (searchKind === 'dm') await selectDm(searchId, messageId);
        else {
          const channel = state.servers.flatMap(server => server.channels.map(item => ({ ...item, serverId: server.id }))).find(item => item.id === searchId);
          const server = channel && state.servers.find(item => item.id === channel.serverId);
          if (server) { if (state.server?.id !== server.id) await selectServer(server.id); await selectChannel(searchId, messageId); }
        }
      });
    } catch (e) { toast(e.message, true); }
  });
  document.addEventListener('keydown', event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); $('#searchInput').focus(); } if (event.key === 'Escape' && shell.classList.contains('view-open')) setMobileOpen(false); });
  $('#modalClose').onclick = () => { releaseOpenThread(); modal.close(); }; modal.onclick = event => { if (event.target === modal) { releaseOpenThread(); modal.close(); } };
  modal.addEventListener('cancel', releaseOpenThread);
  document.addEventListener('click', event => {
    const spoiler = event.target instanceof Element ? event.target.closest('.message-spoiler') : null;
    if (!spoiler) return;
    spoiler.classList.toggle('revealed'); spoiler.setAttribute('aria-expanded', String(spoiler.classList.contains('revealed')));
  });
  document.addEventListener('keydown', event => {
    const spoiler = event.target instanceof Element ? event.target.closest('.message-spoiler') : null;
    if (!spoiler || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault(); spoiler.classList.toggle('revealed'); spoiler.setAttribute('aria-expanded', String(spoiler.classList.contains('revealed')));
  });
  const socket = state.socket = io({ withCredentials: true });
  socket.on('connect_error', () => toast('Live connection lost. Reload the page.', true));
  socket.on('presenceUpdate', update => {
    const apply = user => { if (user?.id === update.userId) user.status = update.status; };
    apply(state.me); state.friends.forEach(apply); state.requests.forEach(request => apply(request.user));
    state.servers.forEach(server => server.members.forEach(apply)); state.dms.forEach(dm => { apply(dm.user); dm.users?.forEach(apply); }); render();
  });
  socket.on('profileUpdated', async () => { await refresh(); renderMessages(); if (state.openThreadId) drawThreadMessages(); });
  socket.on('friendRequest', async payload => { toast(`Friend request from ${displayName(payload.user)} received.`); await refresh(); });
  socket.on('friendAccepted', async payload => { toast(`${displayName(payload.user)} accepted your friend request.`); await refresh(); });
  socket.on('socialChanged', async () => { await refresh(); });
  socket.on('userMentioned', payload => {
    if (payload?.authorId === state.me?.id) return;
    if (payload?.channelId) {
      const server = state.servers.find(item => item.channels.some(channel => channel.id === payload.channelId));
      const channel = server?.channels.find(item => item.id === payload.channelId);
      if (channel?.muted || server?.muted) return;
    }
    const target = payload.kind === 'channel' || payload.kind === 'thread' ? `in #${payload.channelName || state.channel?.name || 'channel'}` : 'in a direct message';
    const message = `${payload.authorName || 'A member'} mentioned you ${target}.`;
    if (state.settings.notifications?.mentionToasts !== false) toast(message);
    notifyDesktop('KAVARE · New mention', message);
  });
  socket.on('dmCreated', async () => { await refresh(); toast('A new direct message was added to your list.'); });
  socket.on('dmCallInvite', payload => { if (!payload?.dmId) return; clearTimeout(state.dmCallInviteTimer); state.incomingDmCall = payload; renderHeader(); state.dmCallInviteTimer = setTimeout(() => { if (state.incomingDmCall?.dmId === payload.dmId) { state.incomingDmCall = null; renderHeader(); } }, 30000); const message = `${displayName(payload.user)} is calling you (${payload.video ? 'video' : 'voice'}).`; if (state.dm?.id !== payload.dmId || state.mode !== 'dm') { if (state.settings.notifications?.callToasts !== false) toast(message); notifyDesktop('KAVARE · Incoming call', message); } });
  socket.on('dmCallDeclined', payload => { if (payload?.dmId === state.callDmId) toast(`${displayName(payload.user)} declined the call.`); });
  socket.on('dmCallEnded', async payload => {
    if (!payload?.dmId) return;
    if (state.incomingDmCall?.dmId === payload.dmId) { clearTimeout(state.dmCallInviteTimer); state.incomingDmCall = null; }
    if (state.callDmId === payload.dmId) await leaveVoice(false);
    else renderHeader();
    if (payload.reason === 'blocked') toast('The private call ended because access changed.');
    else if (payload.reason === 'membership') toast('The call ended because you left the conversation.');
  });
  socket.on('dmChanged', async () => { await refresh(); });
  socket.on('dmUpdated', async dm => { if (state.dm?.id === dm.id) await refresh(); });
  socket.on('serverUpdated', async () => { await refresh(); });
  socket.on('channelUpdated', async () => { await refresh(); });
  socket.on('serverEventUpdated', payload => { if (state.server?.id === payload?.serverId && modal.open && $('#serverEventList')) showServerEvents(payload.serverId); });
  socket.on('dmMemberAdded', async payload => { if (state.dm?.id === payload.dmId) { await refresh(); toast(`${displayName(payload.user)} was added to the group.`); } else await refresh(); });
  socket.on('dmMemberLeft', async payload => {
    if (state.dm?.id !== payload.dmId) { await refresh(); return; }
    if (payload.userId === state.me?.id) { state.socket.emit('leaveDm', { dmId: payload.dmId }); state.dm = null; state.mode = 'friends'; }
    await refresh(); render();
  });
  socket.on('serverMemberJoined', async payload => { if (state.server?.id === payload.serverId) { await refresh(); toast(`${displayName(payload.user)} joined the server.`); } });
  socket.on('serverMemberLeft', async payload => { if (state.server?.id === payload.serverId && payload.userId !== state.me?.id) { await refresh(); toast('A member left the server.'); } });
  socket.on('serverMembershipRemoved', async payload => {
    if (state.server?.id !== payload.serverId) return;
    if (state.voiceChannel) await leaveVoice(false);
    state.server = null; state.channel = null; state.mode = 'friends'; await refresh(); render(); toast(payload.banned ? 'You were banned from this server.' : 'You were removed from this server.', true);
  });
  socket.on('serverDeleted', async payload => {
    const wasSelected = state.server?.id === payload.serverId;
    if (wasSelected && state.voiceChannel) await leaveVoice(false);
    await refresh();
    if (!wasSelected) return;
    state.server = null; state.channel = null; state.mode = 'friends'; render(); toast('Server deleted.');
  });
  socket.on('channelDeleted', async payload => {
    if (state.channel?.id !== payload.channelId) return;
    if (state.voiceChannel?.id === payload.channelId) await leaveVoice(false);
    state.channel = null; await refresh();
    const next = currentServer()?.channels.find(item => item.type === 'text');
    if (next) await selectChannel(next.id); else { state.mode = 'friends'; render(); }
    toast('Channel deleted.');
  });
  socket.on('channelMessage', message => { if (state.channel?.id === message.channelId && state.mode === 'channel') { if (!state.messages.some(item => item.id === message.id)) state.messages.push(message); renderMessages(); markChannelRead(message.channelId, message.id); } });
  socket.on('unreadMessage', payload => {
    if (!payload || payload.authorId === state.me?.id) return;
    if (payload.kind === 'channel') {
      const channel = state.servers.flatMap(server => server.channels).find(item => item.id === payload.targetId); if (!channel) return;
      const server = state.servers.find(item => item.channels.some(item => item.id === payload.targetId));
      if (state.mode === 'channel' && state.channel?.id === payload.targetId) markChannelRead(payload.targetId, payload.messageId);
      else if (!channel.muted && !server?.muted) { channel.unreadCount = (channel.unreadCount || 0) + 1; renderSidebar(); }
    } else if (payload.kind === 'dm') {
      const dm = state.dms.find(item => item.id === payload.targetId); if (!dm) return;
      if (state.mode === 'dm' && state.dm?.id === payload.targetId) markDmRead(payload.targetId, payload.messageId);
      else { dm.unreadCount = (dm.unreadCount || 0) + 1; renderSidebar(); }
    }
  });
  socket.on('readStateChanged', payload => {
    if (payload?.kind === 'dm') { const dm = state.dms.find(item => item.id === payload.targetId); if (dm) dm.unreadCount = payload.unreadCount; }
    else if (payload?.kind === 'channel') { const channel = state.servers.flatMap(server => server.channels).find(item => item.id === payload.targetId); if (channel) channel.unreadCount = payload.unreadCount; }
    renderSidebar();
  });
  socket.on('channelMuteChanged', payload => {
    const channel = state.servers.flatMap(server => server.channels).find(item => item.id === payload?.channelId);
    if (!channel) return;
    channel.muted = payload.muted; channel.mutedUntil = payload.mutedUntil; channel.unreadCount = payload.unreadCount;
    if (state.channel?.id === channel.id) { state.channel.muted = payload.muted; state.channel.mutedUntil = payload.mutedUntil; state.channel.unreadCount = payload.unreadCount; renderHeader(); }
    renderSidebar();
    rescheduleMuteExpiry();
  });
  socket.on('serverMuteChanged', async payload => {
    const server = state.servers.find(item => item.id === payload?.serverId);
    if (!server) return;
    server.muted = Boolean(payload.muted); server.mutedUntil = Number(payload.mutedUntil) || 0;
    if (state.server?.id === server.id) state.server = server;
    rescheduleMuteExpiry();
    await refresh();
  });
  socket.on('messageUpdated', message => { const index = state.messages.findIndex(item => item.id === message.id); if (index >= 0) { state.messages[index] = message; renderMessages(); } });
  socket.on('messageDeleted', payload => { state.messages = state.messages.filter(item => item.id !== payload.id); if (payload.threadId && payload.threadId === state.openThreadId) { releaseOpenThread(); modal.close(); } renderMessages(); });
  socket.on('threadMessage', message => { if (message.threadId !== state.openThreadId) return; if (!state.threadMessages.some(item => item.id === message.id)) state.threadMessages.push(message); drawThreadMessages(); });
  socket.on('threadMessageUpdated', message => { if (message.threadId !== state.openThreadId) return; const index = state.threadMessages.findIndex(item => item.id === message.id); if (index >= 0) { state.threadMessages[index] = message; drawThreadMessages(); } });
  socket.on('threadMessageDeleted', payload => { if (payload.threadId !== state.openThreadId) return; state.threadMessages = state.threadMessages.filter(item => item.id !== payload.id); drawThreadMessages(); });
  socket.on('threadUpdated', payload => { if (payload.threadId === state.openThreadId && state.thread) { state.thread.archived = payload.archived; if (payload.archived) { releaseOpenThread(); modal.close(); } } });
  socket.on('dmMessage', message => { if (state.dm?.id === message.dmId && state.mode === 'dm') { if (!state.messages.some(item => item.id === message.id)) state.messages.push(message); renderMessages(); markDmRead(message.dmId, message.id); } });
  socket.on('dmReadStateChanged', payload => {
    if (state.mode !== 'dm' || state.dm?.id !== payload?.dmId || !payload.user?.id || payload.user.id === state.me?.id) return;
    let changed = false;
    state.messages.forEach(message => {
      if (message.authorId !== state.me?.id || message.createdAt > payload.at) return;
      message.readBy ||= [];
      if (!message.readBy.some(user => user.id === payload.user.id)) { message.readBy.push(payload.user); changed = true; }
    });
    if (changed) renderMessages();
  });
  socket.on('dmMessageUpdated', message => { const index = state.messages.findIndex(item => item.id === message.id); if (state.mode === 'dm' && index >= 0) { state.messages[index] = message; renderMessages(); } });
  socket.on('dmMessageDeleted', payload => { if (state.mode === 'dm' && state.dm?.id === payload.dmId) { state.messages = state.messages.filter(item => item.id !== payload.id); renderMessages(); } });
  socket.on('typing', payload => { if (state.channel?.id !== payload.channelId) return; const el = $('#typingIndicator'); el.hidden = false; el.textContent = `${payload.user} is typing…`; clearTimeout(el._timer); el._timer = setTimeout(() => el.hidden = true, 1800); });
  socket.on('dmTyping', payload => { if (state.dm?.id !== payload.dmId || state.mode !== 'dm') return; const el = $('#typingIndicator'); el.hidden = false; el.textContent = `${payload.user} is typing…`; clearTimeout(el._timer); el._timer = setTimeout(() => el.hidden = true, 1800); });
  socket.on('voicePeerJoined', async peer => { if (!state.voiceChannel && !state.callDmId) return; try { await createPeer(peer.socketId, false, peer.user); const entry = state.peers.get(peer.socketId); entry.muted = Boolean(peer.muted); entry.deafened = Boolean(peer.deafened); entry.cameraOn = Boolean(peer.cameraOn); entry.screenSharing = Boolean(peer.screenSharing); renderVoiceMembers(); renderSidebar(); } catch (e) { toast('Could not connect to a member.', true); } });
  socket.on('voiceMediaTrack', payload => {
    if (!payload?.socketId || typeof payload.trackId !== 'string' || !['camera', 'screen'].includes(payload.source)) return;
    let tracks = state.pendingTrackKinds.get(payload.socketId); if (!tracks) { tracks = new Map(); state.pendingTrackKinds.set(payload.socketId, tracks); }
    tracks.set(payload.trackId, payload.source);
    const peer = state.peers.get(payload.socketId); if (!peer) return;
    peer.cameraOn = payload.source === 'camera' ? payload.active !== false : peer.cameraOn;
    peer.screenSharing = payload.source === 'screen' ? payload.active !== false : peer.screenSharing;
    if (payload.active !== false) {
      const media = peer.remoteTracks.get(payload.trackId); if (media) media.source = payload.source;
    }
    renderVoiceMembers(); renderSidebar();
  });
  socket.on('voiceStatusChanged', payload => {
    const peer = state.peers.get(payload?.socketId); if (!peer) return;
    peer.muted = Boolean(payload.muted); peer.deafened = Boolean(payload.deafened); peer.cameraOn = Boolean(payload.cameraOn); peer.screenSharing = Boolean(payload.screenSharing);
    renderVoiceMembers(); renderSidebar();
  });
  socket.on('voiceMembersChanged', payload => {
    if (!payload?.channelId || !Array.isArray(payload.members)) return;
    state.voiceMembersByChannel.set(payload.channelId, payload.members.filter(member => member?.user?.id));
    renderSidebar();
    if (state.voiceChannel?.id === payload.channelId && state.channel?.type === 'voice') renderVoiceMembers();
  });
  socket.on('voicePeerLeft', peer => {
    removePeer(peer.socketId);
    if (state.voiceChannel) {
      const members = state.voiceMembersByChannel.get(state.voiceChannel.id) || [];
      state.voiceMembersByChannel.set(state.voiceChannel.id, members.filter(member => member.socketId !== peer.socketId));
      renderSidebar(); if (state.channel?.type === 'voice') renderVoiceMembers();
    } else renderSidebar();
  });
  socket.on('offer', async payload => {
    if (!state.voiceChannel && !state.callDmId) return;
    try {
      state.pendingTrackKinds.set(payload.caller, new Map(Object.entries(payload.mediaKinds || {})));
      const pc = await createPeer(payload.caller, false, payload.user); const entry = state.peers.get(payload.caller);
      const readyForOffer = !entry.makingOffer && (pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending);
      const collision = payload.offer?.type === 'offer' && !readyForOffer;
      entry.ignoreOffer = !entry.polite && collision;
      if (entry.ignoreOffer) return;
      if (collision && entry.polite) await pc.setLocalDescription({ type: 'rollback' });
      await pc.setRemoteDescription(payload.offer);
      await drainIceCandidates(entry);
      entry.needsNegotiation = false;
      const answer = await pc.createAnswer(); await pc.setLocalDescription(answer);
      socket.emit('answer', { target: payload.caller, answer, mediaKinds: localTrackKinds() });
      if (entry.needsNegotiation) queueMicrotask(() => negotiatePeer(entry));
    } catch (error) { console.error('WebRTC offer negotiation failed:', error?.name || 'Error', error?.message || ''); toast('Call signaling failed. Leave the call and try again.', true); }
  });
  socket.on('answer', async payload => {
    const entry = state.peers.get(payload.caller); if (!entry) return;
    try {
      state.pendingTrackKinds.set(payload.caller, new Map(Object.entries(payload.mediaKinds || {})));
      entry.isSettingRemoteAnswerPending = true;
      await entry.pc.setRemoteDescription(payload.answer);
      entry.isSettingRemoteAnswerPending = false;
      await drainIceCandidates(entry);
      if (entry.needsNegotiation) queueMicrotask(() => negotiatePeer(entry));
    } catch (error) { entry.isSettingRemoteAnswerPending = false; console.error('WebRTC answer failed:', error?.name || 'Error', error?.message || ''); }
  });
  socket.on('ice-candidate', async (candidate, caller) => {
    const entry = state.peers.get(caller); if (!entry || !candidate) return;
    if (!entry.pc.remoteDescription) { entry.pendingCandidates.push(candidate); return; }
    try { await entry.pc.addIceCandidate(candidate); } catch { /* late candidate */ }
  });
  observeVoiceStage();
  async function restoreAppPath() {
    const parts = location.pathname.split('/').filter(Boolean).map(part => { try { return decodeURIComponent(part); } catch { return part; } });
    const section = parts[1];
    if (section === 'friends' || !section) { openFriends(); return; }
    if (section === 'settings') {
      if (state.channel && state.channel.id !== state.voiceChannel?.id) state.socket.emit('leaveChannel', { channelId: state.channel.id });
      if (state.dm) state.socket.emit('leaveDm', { dmId: state.dm.id });
      state.mode = 'friends'; state.server = null; state.channel = null; state.dm = null; render(); openAccountSettings(); return;
    }
    if (section === 'channels' && parts[2]) {
      const server = state.servers.find(item => item.channels.some(channel => channel.id === parts[2]));
      if (server) { state.server = server; await selectChannel(parts[2]); return; }
    }
    if (section === 'dms' && parts[2] && state.dms.some(dm => dm.id === parts[2])) { await selectDm(parts[2]); return; }
    if (section === 'servers' && parts[2] && state.servers.some(server => server.id === parts[2])) { await selectServer(parts[2]); return; }
    state.mode = 'friends'; state.server = null; state.channel = null; state.dm = null;
    history.replaceState({}, '', `/app/friends${location.search}`);
    render();
  }
  window.addEventListener('popstate', () => { restoreAppPath().catch(error => toast(error.message, true)); });
  (async () => {
    try {
      await refresh();
      const inviteCode = document.body.dataset.invite;
      if (inviteCode) { const joined = await api(`/api/invites/${encodeURIComponent(inviteCode)}/join`, { method: 'POST', body: '{}' }); await refresh(); history.replaceState({}, '', `/app/servers/${encodeURIComponent(joined.serverId)}`); await selectServer(joined.serverId); toast('You joined the server.'); }
      else await restoreAppPath();
    }
    catch (e) { toast(e.message, true); if (e.message.includes('Sign in to continue')) location.href = '/app'; }
  })();
})();
