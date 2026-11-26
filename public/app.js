// Let's Listen Together: browser app.
import * as player from './player.js';

const $ = (id) => document.getElementById(id);

/** Build an element. Text always goes in as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && key !== 'list') node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child != null && child !== false) node.append(child);
  }
  return node;
}

const ICONS = {
  play: '<svg viewBox="0 0 24 24"><path class="fill" d="M8 5.5v13l11-6.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path class="fill" d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>',
  volume: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9zM16.5 8.5a5 5 0 0 1 0 7"/></svg>',
  muted: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9zM16 9.5l5 5M21 9.5l-5 5"/></svg>',
  remove: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  bigger: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/></svg>',
  smaller: '<svg viewBox="0 0 24 24"><path d="M19 11h-6V5M13 11l7-7M5 13h6v6M11 13l-7 7"/></svg>',
  fullscreen: '<svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  exitFullscreen: '<svg viewBox="0 0 24 24"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>',
};
const setIcon = (node, name) => {
  if (node.dataset.icon === name) return;
  node.dataset.icon = name;
  node.innerHTML = ICONS[name]; // fixed strings above, never user text
};

const store = {
  get: (key) => {
    try {
      return localStorage.getItem(`llt.${key}`);
    } catch {
      return null;
    }
  },
  set: (key, value) => {
    try {
      if (value == null) localStorage.removeItem(`llt.${key}`);
      else localStorage.setItem(`llt.${key}`, value);
    } catch {
      /* private browsing: carry on without saving */
    }
  },
};

const state = {
  token: store.get('token'),
  me: null,
  channels: [],
  room: null, // { channel, members, queue, playback, messages }
  clockOffset: 0, // server clock minus this device's clock, in ms
  tab: 'queue',
  pendingInvite: null,
  volume: Number(store.get('volume') ?? 80),
  muted: store.get('muted') === '1',
  seeking: false,
  openMenu: null,
};
let socket = null;

// ------------------------------------------------------------------ helpers

function toast(text, kind = 'info') {
  const node = el('div', { class: `toast ${kind}` }, text);
  $('toasts').append(node);
  setTimeout(() => node.remove(), 4500);
}

let bannerTimer = null;
/** Show (or with no text, hide) the bar at the top. `delay` waits before showing it. */
function banner(text, delay = 0) {
  clearTimeout(bannerTimer);
  const show = () => {
    $('banner').hidden = !text;
    $('banner').textContent = text || '';
  };
  if (text && delay) bannerTimer = setTimeout(show, delay);
  else show();
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
}

function avatar(user, { listening = false, online = null } = {}) {
  let hash = 0;
  for (const char of user.id || user.nickname) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const node = el('span', { class: 'avatar' }, (user.nickname || '?').trim().charAt(0).toUpperCase());
  node.style.background = `hsl(${hash % 360} 55% 42%)`;
  if (listening) {
    node.append(el('span', { class: 'eq badge', title: 'Listening now' }, el('i'), el('i'), el('i')));
  } else if (online) {
    node.append(el('span', { class: 'dot', title: 'Online' }));
  }
  return node;
}

/** Send an action to the server and wait for its answer. */
function call(event, payload = {}, timeoutMs = 20000) {
  return new Promise((resolve) => {
    if (!socket?.connected) return resolve({ ok: false, error: 'Not connected. Trying to reconnect…' });
    socket.timeout(timeoutMs).emit(event, payload, (err, res) => {
      resolve(err ? { ok: false, error: 'The server took too long to answer. Try again.' } : res);
    });
  });
}

/** Like call(), but shows the error as a toast. Returns the answer. */
async function act(event, payload, timeoutMs) {
  const res = await call(event, payload, timeoutMs);
  if (!res.ok && res.error) toast(res.error, 'error');
  return res;
}

const myRole = () => state.room?.channel.myRole || null;
const amAdmin = () => ['creator', 'admin'].includes(myRole());
const currentItem = () => state.room?.queue.find((item) => item.id === state.room.playback.currentId) || null;

function livePosition() {
  const pb = state.room?.playback;
  if (!pb) return 0;
  const now = Date.now() + state.clockOffset;
  return Math.max(0, pb.isPlaying ? pb.position + (now - pb.updatedAt) / 1000 : pb.position);
}

function setView(view) {
  $('app').dataset.view = view;
}

// ------------------------------------------------------------------ profile
//
// There are no accounts. Choosing a nickname gives this browser a signed pass
// (the "token"), and the server hands out a signed ticket for every channel
// we are in. Both are kept here, in the browser. If the server restarts with
// an empty memory, sending them back is what restores our profile and channels.

function showAuth(message) {
  $('app').hidden = true;
  $('auth').hidden = false;
  $('auth-error').hidden = !message;
  $('auth-error').textContent = message || '';
  if (state.pendingInvite) {
    $('auth-lead').textContent = 'You have been invited to a channel. Choose a nickname to join.';
  }
  $('auth-nickname').focus();
}

/** Ask the server for a pass under this nickname. Keeps our identity if we already have one. */
async function requestPass(nickname) {
  let res;
  try {
    res = await fetch('/api/guest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname, token: state.token }),
    });
  } catch {
    throw new Error('Cannot reach the server. Check your connection.');
  }
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
  state.token = data.token;
  store.set('token', data.token);
}

$('auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('auth-submit');
  button.disabled = true;
  try {
    await requestPass($('auth-nickname').value);
    connect();
  } catch (err) {
    $('auth-error').hidden = false;
    $('auth-error').textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

// Change nickname: same profile, same channels, new name.
$('rename').addEventListener('click', () => {
  $('name-input').value = state.me?.nickname || '';
  $('name-dialog').showModal();
  $('name-input').select();
});

$('name-form').addEventListener('submit', async () => {
  const nickname = $('name-input').value.trim();
  if (!nickname || nickname === state.me?.nickname) return;
  try {
    await requestPass(nickname);
    connect(); // reconnect so everyone sees the new name
  } catch (err) {
    toast(err.message, 'error');
  }
});

function forgetSession() {
  state.token = null;
  store.set('token', null);
  store.set('channels', null);
  store.set('lastChannel', null);
  socket?.disconnect();
  socket = null;
  state.me = null;
  state.channels = [];
  closeRoom();
  banner('');
}

/** The channel tickets this browser holds. */
function savedTickets() {
  try {
    return JSON.parse(store.get('channels') || '[]')
      .map((channel) => channel.ticket)
      .filter(Boolean);
  } catch {
    return [];
  }
}

function rememberChannels(channels) {
  state.channels = channels;
  store.set('channels', JSON.stringify(channels));
  // Drop queue copies of channels we are no longer in.
  const mine = new Set(channels.map((channel) => `llt.snap.${channel.id}`));
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('llt.snap.') && !mine.has(key)) localStorage.removeItem(key);
    }
  } catch {
    /* storage unavailable */
  }
}

// ---------------------------------------------- a copy of the queue, kept here
//
// The browser keeps a copy of the open channel's queue. After a server
// restart that lost it, the first member to come back hands their copy over.

let snapshotTimer = null;
function scheduleSnapshot() {
  snapshotTimer ||= setTimeout(() => {
    snapshotTimer = null;
    saveSnapshot();
  }, 1500);
}

function saveSnapshot() {
  const room = state.room;
  if (!room || room.awaitingRestore) return;
  const key = `snap.${room.channel.id}`;
  if (!room.queue.length) {
    // An empty queue the server is still waiting to rebuild is not "cleared".
    if (!room.wantsSnapshot) store.set(key, null);
    return;
  }
  room.wantsSnapshot = false;
  store.set(
    key,
    JSON.stringify({
      queue: room.queue.map(({ id, source, videoId, title, artist, duration, addedBy }) => ({
        id,
        source,
        videoId,
        title,
        artist,
        duration,
        addedBy,
      })),
      currentId: room.playback.currentId,
      position: Math.floor(livePosition()),
      playing: room.playback.isPlaying,
      savedAt: Date.now(),
    }),
  );
}
// While music plays, keep the remembered position fresh.
setInterval(() => state.room?.playback.isPlaying && saveSnapshot(), 15000);

async function offerSnapshot(channelId) {
  let snapshot = null;
  try {
    snapshot = JSON.parse(store.get(`snap.${channelId}`) || 'null');
  } catch {
    /* unreadable copy: nothing to offer */
  }
  if (!snapshot?.queue?.length) return;
  state.room.awaitingRestore = true;
  // How old the copy is, so the server can carry on from the right moment.
  const age = Math.max(0, Date.now() - (snapshot.savedAt || 0));
  await call('channel:restore', { ...snapshot, age: snapshot.savedAt ? age : null });
  if (state.room?.channel.id === channelId) state.room.awaitingRestore = false;
}

// --------------------------------------------------------------- connection

function connect() {
  socket?.disconnect();
  // Sent again on every reconnect, so a restarted server gets the tickets too.
  socket = window.io({
    auth: (send) => send({ token: state.token, tickets: savedTickets() }),
    // A WebSocket first; plain requests only on networks that block it.
    transports: ['websocket', 'polling'],
  });

  socket.on('hello', async ({ user, token, channels }) => {
    state.me = user;
    if (token) {
      state.token = token;
      store.set('token', token);
    }
    rememberChannels(channels);
    banner('');
    $('auth').hidden = true;
    $('app').hidden = false;
    $('me-nickname').textContent = user.nickname;
    $('me-avatar').replaceWith(Object.assign(avatar(user), { id: 'me-avatar' }));
    renderChannels();

    // First an invite link, if the page was opened through one.
    if (state.pendingInvite) {
      const invite = state.pendingInvite;
      state.pendingInvite = null;
      history.replaceState(null, '', location.pathname); // the invite is used: tidy the address bar
      const res = await act('channel:join', { invite });
      if (res.ok) return openChannel(res.channelId);
    }
    // Otherwise (also after a reconnect) go back to where we were.
    const last = state.room?.channel.id || store.get('lastChannel');
    if (last && state.channels.some((ch) => ch.id === last)) openChannel(last, { keepView: !!state.room });
    else closeRoom();
  });

  socket.on('connect_error', (err) => {
    if (err.message === 'unauthorized') {
      // The server does not recognise our pass (its signing key changed).
      forgetSession();
      showAuth('The server no longer recognises the profile saved in this browser. Choose a nickname to start again.');
    } else {
      banner('Cannot reach the server. Retrying…', 3000);
    }
  });

  socket.on('disconnect', (reason) => {
    // Hosts cut long connections now and then and the page reconnects within
    // a second or two, so only mention it if it lasts.
    if (reason !== 'io client disconnect') banner('Connection lost. Reconnecting…', 3000);
  });

  socket.on('channels', (channels) => {
    rememberChannels(channels);
    renderChannels();
  });

  // Updates for the open channel. Anything for another channel is stale.
  const forRoom = (handler) => (data) => {
    if (state.room && data.channelId === state.room.channel.id) handler(data);
  };

  socket.on(
    'members',
    forRoom(({ members }) => {
      state.room.members = members;
      const me = members.find((member) => member.id === state.me.id);
      const roleChanged = me && me.role !== state.room.channel.myRole;
      if (me) state.room.channel.myRole = me.role;
      renderMembers();
      renderRoomHead();
      if (roleChanged) {
        renderQueue();
        renderPlayback();
      }
    }),
  );

  socket.on(
    'queue',
    forRoom(({ queue }) => {
      state.room.queue = queue;
      renderQueue();
      renderPlayback();
      scheduleSnapshot();
    }),
  );

  socket.on(
    'queue:item',
    forRoom(({ item }) => {
      const index = state.room.queue.findIndex((entry) => entry.id === item.id);
      if (index < 0) return;
      state.room.queue[index] = item;
      renderQueue();
      if (item.id === state.room.playback.currentId) renderPlayback();
      scheduleSnapshot();
    }),
  );

  socket.on(
    'playback',
    forRoom(({ playback, now }) => {
      state.clockOffset = now - Date.now();
      const trackChanged = playback.currentId !== state.room.playback.currentId;
      state.room.playback = playback;
      renderPlayback();
      if (trackChanged) renderQueue({ reveal: true });
      scheduleSnapshot();
    }),
  );

  socket.on(
    'chat',
    forRoom(({ message }) => {
      state.room.messages.push(message);
      appendMessage(message, true);
    }),
  );

  socket.on('channel:closed', ({ channelId, reason }) => {
    if (state.room?.channel.id !== channelId) return;
    if (reason === 'removed') toast('You were removed from that channel.', 'error');
    if (reason === 'deleted') toast('That channel was deleted.');
    closeRoom();
  });
}

// ----------------------------------------------------------------- channels

function renderChannels() {
  const list = $('channel-list');
  list.replaceChildren(
    ...state.channels.map((ch) =>
      el(
        'li',
        {},
        el(
          'button',
          {
            class: `channel ${state.room?.channel.id === ch.id ? 'active' : ''}`,
            onclick: () => openChannel(ch.id),
          },
          el('span', { class: 'channel-icon' }, ch.name.charAt(0).toUpperCase()),
          el('span', { class: 'channel-name' }, ch.name),
          ch.role !== 'member' && el('span', { class: 'tag' }, ch.role === 'creator' ? 'owner' : 'admin'),
        ),
      ),
    ),
  );
  $('no-channels').hidden = state.channels.length > 0;
}

async function openChannel(channelId, { keepView = false } = {}) {
  const res = await call('channel:open', { channelId });
  if (!res.ok) {
    if (res.gone) store.set('lastChannel', null);
    if (res.error) toast(res.error, 'error');
    if (state.room?.channel.id === channelId) closeRoom();
    return;
  }
  state.room = res.state;
  state.clockOffset = res.state.now - Date.now();
  store.set('lastChannel', channelId);
  $('welcome').hidden = true;
  $('room').hidden = false;
  $('app').classList.add('has-room');
  if (!keepView) setView('chat');
  renderChannels();
  renderRoomHead();
  renderMessages();
  renderMembers();
  renderQueue({ reveal: true });
  renderPlayback();
  // The server lost this channel's queue in a restart: hand over our copy.
  // Otherwise make sure we hold a copy of what the server has.
  if (res.state.wantsSnapshot) offerSnapshot(channelId);
  else scheduleSnapshot();
  // A new connection starts as "not listening": say so if the music never stopped here.
  if (player.isListening()) call('presence:listening', { listening: true });
}

function closeRoom() {
  if (state.room && socket?.connected) socket.emit('channel:close');
  state.room = null;
  $('welcome').hidden = false;
  $('room').hidden = true;
  $('app').classList.remove('has-room');
  clearSearch();
  setView('channels');
  player.sync(null);
  renderChannels();
}

$('new-channel').addEventListener('click', () => {
  $('create-name').value = '';
  $('create-dialog').showModal();
});

$('create-form').addEventListener('submit', async () => {
  const res = await act('channel:create', { name: $('create-name').value });
  if (res.ok) openChannel(res.channelId);
});

for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}

const inviteUrl = () => `${location.origin}/?invite=${encodeURIComponent(state.room.channel.invite)}`;

$('invite').addEventListener('click', () => {
  $('invite-link').value = inviteUrl();
  $('invite-share').hidden = !navigator.share;
  $('invite-dialog').showModal();
  $('invite-link').select();
});

$('invite-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(inviteUrl());
    toast('Invite link copied.');
    $('invite-dialog').close();
  } catch {
    $('invite-link').select();
    toast('Select the link and copy it.', 'error');
  }
});

$('invite-share').addEventListener('click', () => {
  navigator
    .share({ title: "Let's Listen Together", text: `Join “${state.room.channel.name}”`, url: inviteUrl() })
    .catch(() => {});
});

$('leave-channel').addEventListener('click', async () => {
  if (!confirm(`Leave “${state.room.channel.name}”? You will need an invite link to come back.`)) return;
  await act('channel:leave');
});

$('delete-channel').addEventListener('click', async () => {
  if (!confirm(`Delete “${state.room.channel.name}” for everyone? This cannot be undone.`)) return;
  await act('channel:delete');
});

function renderRoomHead() {
  const { channel, members } = state.room;
  $('room-name').textContent = channel.name;
  const listening = members.filter((member) => member.listening).length;
  const parts = [`${members.length} member${members.length === 1 ? '' : 's'}`];
  if (listening) parts.push(`${listening} listening`);
  $('room-sub').textContent = parts.join(' · ');
}

// --------------------------------------------------------------------- chat

function messageNode(message) {
  if (message.type === 'system') return el('div', { class: 'msg system' }, message.text);
  const mine = message.userId === state.me.id;
  const member = state.room.members.find((entry) => entry.id === message.userId);
  const nickname = member?.nickname || message.nickname;
  const time = new Date(message.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return el(
    'div',
    { class: `msg ${mine ? 'mine' : ''}` },
    !mine && avatar({ id: message.userId, nickname }),
    el(
      'div',
      { class: 'bubble' },
      !mine && el('strong', {}, nickname),
      el('p', {}, message.text),
      el('time', {}, time),
    ),
  );
}

function renderMessages() {
  const box = $('messages');
  box.replaceChildren(...state.room.messages.map(messageNode));
  if (!state.room.messages.length) {
    box.append(el('p', { class: 'empty-note center-note' }, 'No messages yet. Say hi!'));
  }
  box.scrollTop = box.scrollHeight;
}

function appendMessage(message, fromEvent) {
  const box = $('messages');
  box.querySelector('.center-note')?.remove();
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  box.append(messageNode(message));
  if (nearBottom || !fromEvent || message.userId === state.me.id) box.scrollTop = box.scrollHeight;
}

$('composer').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('message-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';

  // A YouTube or Spotify link pasted here goes to the queue, not the chat.
  if (looksLikeLink(text)) {
    const button = event.submitter || $('composer').querySelector('button');
    button.disabled = true;
    toast('Reading the link…');
    const added = await addLink(text);
    button.disabled = false;
    if (!added && !input.value) input.value = text;
    return;
  }

  const res = await act('chat:send', { text });
  if (!res.ok && !input.value) input.value = text; // do not lose what was typed
});

// ------------------------------------------------------------------ members

function renderMembers() {
  const { members } = state.room;
  const mine = myRole();
  $('member-count').textContent = members.length;
  $('delete-channel').hidden = mine !== 'creator';

  $('members').replaceChildren(
    ...members.map((member) => {
      const isMe = member.id === state.me.id;
      const actions = [];
      if (!isMe && member.role !== 'creator') {
        if (member.role === 'member' && amAdmin()) {
          actions.push(['Make admin', () => act('member:role', { userId: member.id, role: 'admin' })]);
        }
        if (member.role === 'admin' && mine === 'creator') {
          actions.push(['Make member', () => act('member:role', { userId: member.id, role: 'member' })]);
        }
        if (mine === 'creator' || (mine === 'admin' && member.role === 'member')) {
          actions.push([
            'Remove from channel',
            () => confirm(`Remove ${member.nickname} from the channel?`) && act('member:remove', { userId: member.id }),
          ]);
        }
      }
      const status = member.listening ? 'listening' : member.online ? 'online' : 'offline';
      return el(
        'li',
        { class: `member ${member.online ? '' : 'offline'}` },
        avatar(member, member),
        el(
          'div',
          { class: 'member-text' },
          el('strong', {}, member.nickname, isMe && el('span', { class: 'you' }, ' (you)')),
          el('small', {}, `${member.role === 'creator' ? 'owner' : member.role} · ${status}`),
        ),
        actions.length > 0 &&
          el(
            'details',
            {
              class: 'menu',
              open: state.openMenu === member.id,
              ontoggle: (event) => {
                if (event.target.open) state.openMenu = member.id;
                else if (state.openMenu === member.id) state.openMenu = null;
              },
            },
            el('summary', { 'aria-label': `Actions for ${member.nickname}` }, '⋯'),
            el(
              'div',
              { class: 'menu-items' },
              actions.map(([label, run]) =>
                el(
                  'button',
                  {
                    onclick: () => {
                      state.openMenu = null;
                      run();
                    },
                  },
                  label,
                ),
              ),
            ),
          ),
      );
    }),
  );
}

// -------------------------------------------------------------------- queue

const thumbnail = (videoId) => `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;

function renderQueue({ reveal = false } = {}) {
  const { queue, playback } = state.room;
  const admin = amAdmin();
  $('queue-count').textContent = queue.length || '';
  $('queue-empty').hidden = queue.length > 0;
  $('clear-queue').hidden = !admin || queue.length === 0;

  $('queue').replaceChildren(
    ...queue.map((item) => {
      const current = item.id === playback.currentId;
      const canRemove = admin || (item.addedBy === state.me.id && !current);
      let detail = item.artist || '';
      if (item.status === 'failed') detail = 'Not available';
      else if (!item.videoId) detail = `${detail ? `${detail} · ` : ''}finding on YouTube…`;
      const title = item.title || (item.status === 'pending' ? 'Loading title…' : 'Untitled');

      return el(
        'li',
        { class: `track ${current ? 'current' : ''} ${item.status === 'failed' ? 'failed' : ''}`, 'data-id': item.id },
        el(
          'button',
          {
            class: 'track-main',
            title: admin ? 'Play this now' : 'Only admins can pick what plays',
            onclick: () => {
              if (current) return;
              if (!admin) return toast('Only admins can pick what plays. Ask an admin.', 'error');
              act('queue:play', { itemId: item.id });
            },
          },
          item.videoId
            ? el('img', { class: 'thumb', src: thumbnail(item.videoId), alt: '', loading: 'lazy' })
            : el('span', { class: 'thumb placeholder' }),
          el(
            'span',
            { class: 'track-text' },
            el('strong', {}, title),
            el('small', {}, item.source === 'spotify' && el('span', { class: 'tag spotify' }, 'Spotify'), detail),
          ),
          current
            ? el('span', { class: `eq ${playback.isPlaying ? '' : 'still'}` }, el('i'), el('i'), el('i'))
            : el('span', { class: 'track-time' }, item.duration ? formatTime(item.duration) : ''),
        ),
        canRemove &&
          el('button', {
            class: 'icon-btn small',
            title: 'Remove from the queue',
            'aria-label': `Remove ${title}`,
            innerHTML: ICONS.remove,
            onclick: () => act('queue:remove', { itemId: item.id }),
          }),
      );
    }),
  );

  // Bring the playing track into view by scrolling the list only (never the page).
  const playingRow = reveal && $('queue').querySelector('.current');
  if (playingRow) {
    const box = playingRow.closest('.tab-body');
    const row = playingRow.getBoundingClientRect();
    const frame = box.getBoundingClientRect();
    if (row.top < frame.top || row.bottom > frame.bottom) {
      box.scrollTop += row.top - frame.top - frame.height / 3;
    }
  }
}

$('clear-queue').addEventListener('click', () => {
  if (confirm('Remove every track from the queue?')) act('queue:clear');
});

/** Is this text a YouTube or Spotify link (and nothing else)? */
function looksLikeLink(text) {
  if (/\s/.test(text)) return false;
  return (
    /^spotify:(track|album|playlist):/i.test(text) ||
    /^(https?:\/\/)?([\w-]+\.)*(youtube\.com|youtube-nocookie\.com|youtu\.be|open\.spotify\.com)\//i.test(text)
  );
}

/** Add a song, album or playlist link to the queue. Resolves to true when it worked. */
async function addLink(url) {
  let res = await call('queue:add', { url }, 40000);
  if (!res.ok && res.needClientPlaylist) {
    // The server could not read the playlist: ask the YouTube player here.
    const videoIds = await player.readPlaylist(res.needClientPlaylist);
    if (videoIds.length) res = await call('queue:addVideos', { videoIds }, 40000);
    else if (res.fallbackVideoId) {
      res = await call('queue:add', { url: `https://youtu.be/${res.fallbackVideoId}` }, 40000);
      if (res.ok) toast('The playlist could not be read, so only this one song was added.');
    }
  }
  if (!res.ok) {
    toast(res.error || 'That link could not be added.', 'error');
    return false;
  }
  toast(res.added > 1 ? `Added ${res.added} tracks to the queue.` : 'Added to the queue.');
  if (res.skipped > 0) toast(`${res.skipped} more did not fit (200 per link, 500 in a queue).`);
  return true;
}

function clearSearch() {
  $('search-results').hidden = true;
  $('search-list').replaceChildren();
}

function renderSearch(query, results) {
  $('search-title').textContent = results.length ? `Results for “${query}”` : `Nothing found for “${query}”`;
  $('search-list').replaceChildren(
    ...results.map((video) =>
      el(
        'li',
        { class: 'track' },
        el(
          'button',
          {
            class: 'track-main',
            title: 'Add to the queue',
            onclick: async (event) => {
              const row = event.currentTarget;
              row.disabled = true;
              if (await addLink(`https://youtu.be/${video.videoId}`)) row.closest('li').classList.add('added');
              else row.disabled = false;
            },
          },
          el('img', { class: 'thumb', src: thumbnail(video.videoId), alt: '', loading: 'lazy' }),
          el('span', { class: 'track-text' }, el('strong', {}, video.title), el('small', {}, video.artist)),
          el('span', { class: 'track-time' }, video.duration ? formatTime(video.duration) : ''),
          el('span', { class: 'add-mark', 'aria-hidden': 'true' }, '+'),
        ),
      ),
    ),
  );
  $('search-results').hidden = false;
}

$('search-close').addEventListener('click', clearSearch);

// The box in the player panel takes a link, or a song / artist name to search.
$('add-input').addEventListener('input', () => {
  const text = $('add-input').value.trim();
  $('add-button').textContent = text && !looksLikeLink(text) ? 'Search' : 'Add';
});

$('add-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('add-input');
  const button = $('add-button');
  const text = input.value.trim();
  if (!text || !state.room) return;

  const isLink = looksLikeLink(text);
  button.disabled = true;
  button.textContent = isLink ? 'Adding…' : 'Searching…';
  try {
    if (isLink) {
      if (await addLink(text)) input.value = '';
    } else {
      const res = await act('search', { query: text }, 20000);
      if (res.ok) renderSearch(text, res.results);
    }
  } finally {
    button.disabled = false;
    input.dispatchEvent(new Event('input')); // restore the button label
  }
});

// ----------------------------------------------------------------- playback

function renderPlayback() {
  const item = currentItem();
  const playing = !!item && state.room.playback.isPlaying;
  const admin = amAdmin();

  const title = item ? item.title || 'Loading title…' : 'Nothing playing';
  $('now-title').textContent = title;
  $('now-artist').textContent = item?.artist || '';
  $('mini-title').textContent = title;
  $('mini-sub').textContent = item
    ? item.artist || (playing ? 'Playing' : 'Paused')
    : 'Paste a YouTube or Spotify link in the chat to start';
  $('mini-thumb').hidden = !item?.videoId;
  if (item?.videoId) $('mini-thumb').src = thumbnail(item.videoId);
  $('player-idle').hidden = !!item;
  document.title = item ? `${playing ? '▶ ' : ''}${title} · Let's Listen Together` : "Let's Listen Together";

  for (const id of ['play', 'mini-play']) {
    setIcon($(id), playing ? 'pause' : 'play');
    $(id).classList.toggle('locked', !admin);
  }
  for (const id of ['previous', 'next']) $(id).classList.toggle('locked', !admin);
  $('seek').disabled = !admin || !item || !(item.duration > 0);
  $('role-note').hidden = admin;
  $('queue').querySelector('.current .eq')?.classList.toggle('still', !playing);

  player.sync(
    item?.videoId
      ? { itemId: item.id, videoId: item.videoId, playing: state.room.playback.isPlaying, position: livePosition }
      : null,
  );
  tick();
}

/** Keep the clock, seek bar and mini progress bar moving. */
function tick() {
  if (!state.room) return;
  const item = currentItem();
  const duration = item?.duration || 0;
  const position = item ? Math.min(livePosition(), duration || Infinity) : 0;
  $('time-total').textContent = formatTime(duration);
  $('mini-bar').style.width = duration ? `${Math.min(100, (position / duration) * 100)}%` : '0%';
  if (state.seeking) return;
  $('time-now').textContent = formatTime(position);
  $('seek').max = Math.max(1, Math.floor(duration));
  $('seek').value = duration ? Math.floor(position) : 0; // length not known yet: stay at the start
}
setInterval(tick, 500);

function requireAdmin() {
  if (amAdmin()) return true;
  toast('Only admins can control the music here. Ask an admin.', 'error');
  return false;
}

function togglePlay(event) {
  event.stopPropagation();
  if (!state.room || !requireAdmin()) return;
  const playing = currentItem() && state.room.playback.isPlaying;
  act(playing ? 'playback:pause' : 'playback:play');
}
$('play').addEventListener('click', togglePlay);
$('mini-play').addEventListener('click', togglePlay);
$('next').addEventListener('click', () => requireAdmin() && act('playback:next'));
$('previous').addEventListener('click', () => requireAdmin() && act('playback:previous'));

$('seek').addEventListener('input', () => {
  state.seeking = true;
  $('time-now').textContent = formatTime(Number($('seek').value));
});
$('seek').addEventListener('change', async () => {
  await act('playback:seek', { position: Number($('seek').value) });
  state.seeking = false;
});

function applyVolume() {
  const volume = state.muted ? 0 : state.volume;
  player.setVolume(volume);
  setIcon($('mute'), volume === 0 ? 'muted' : 'volume');
  $('volume').value = volume;
}
$('volume').addEventListener('input', () => {
  state.volume = Number($('volume').value);
  state.muted = state.volume === 0;
  store.set('volume', String(state.volume));
  store.set('muted', state.muted ? '1' : '0');
  applyVolume();
});
$('mute').addEventListener('click', () => {
  state.muted = !state.muted;
  if (!state.muted && state.volume === 0) state.volume = 50;
  store.set('muted', state.muted ? '1' : '0');
  applyVolume();
});

// Browsers block sound until the visitor interacts with the page. When that
// happens the player is covered by a "Tap to listen along" button.
let unblockTries = 0;
$('unblock').addEventListener('click', () => {
  unblockTries++;
  player.resume();
  if (unblockTries >= 2) {
    // Some phones only start a video from a tap on the video itself.
    $('player').classList.add('direct');
    $('unblock').hidden = true;
    toast('Tap the video itself to start the sound.');
  }
});

player.initPlayer('yt', state.muted ? 0 : state.volume, {
  onEnded: (itemId) => itemId && call('player:ended', { itemId }),
  onError: (itemId, code) => {
    if (!itemId) return;
    if ([100, 101, 150].includes(code)) call('player:error', { itemId, code });
    else toast('This device had trouble playing the video.', 'error');
  },
  onDuration: (itemId, duration) => {
    const item = state.room?.queue.find((entry) => entry.id === itemId);
    if (item && Math.abs((item.duration || 0) - duration) >= 1.5) call('player:duration', { itemId, duration });
  },
  onListening: (listening) => {
    if (state.room) call('presence:listening', { listening });
    if (listening) {
      unblockTries = 0;
      $('player').classList.remove('direct');
      applyVolume();
    }
  },
  onBlocked: (blocked) => {
    if ($('player').classList.contains('direct')) return;
    $('unblock').hidden = !blocked;
  },
  onUnavailable: () => toast('YouTube could not be loaded. Check your connection or ad blocker.', 'error'),
});
applyVolume();

// -------------------------------------------------------------- player size

/** Normal or big player. The choice is remembered on this device. */
function setBigPlayer(big) {
  $('app').classList.toggle('big-player', big);
  store.set('bigPlayer', big ? '1' : '0');
  const button = $('size-toggle');
  setIcon(button, big ? 'smaller' : 'bigger');
  button.title = big ? 'Smaller player' : 'Bigger player';
  button.setAttribute('aria-label', button.title);
}
$('size-toggle').addEventListener('click', () => setBigPlayer(!$('app').classList.contains('big-player')));
setBigPlayer(store.get('bigPlayer') === '1');

function showFullscreenState() {
  const on = document.fullscreenElement === $('player');
  const button = $('fullscreen');
  setIcon(button, on ? 'exitFullscreen' : 'fullscreen');
  button.title = on ? 'Leave full screen' : 'Full screen';
  button.setAttribute('aria-label', button.title);
}
// Some phones cannot put part of a page in full screen: hide the button there.
$('fullscreen').hidden = !document.fullscreenEnabled;
$('fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else $('player').requestFullscreen().catch(() => toast('Full screen is not available here.', 'error'));
});
document.addEventListener('fullscreenchange', showFullscreenState);
showFullscreenState();

// --------------------------------------------------------------- navigation

function setTab(tab) {
  state.tab = tab;
  $('tab-queue').setAttribute('aria-selected', String(tab === 'queue'));
  $('tab-members').setAttribute('aria-selected', String(tab === 'members'));
  $('pane-queue').hidden = tab !== 'queue';
  $('pane-members').hidden = tab !== 'members';
}
$('tab-queue').addEventListener('click', () => setTab('queue'));
$('tab-members').addEventListener('click', () => setTab('members'));

$('to-channels').addEventListener('click', () => setView('channels'));
$('to-player').addEventListener('click', () => setView('player'));
$('to-chat').addEventListener('click', () => setView('chat'));
$('mini').addEventListener('click', () => setView('player'));

// --------------------------------------------------------------------- boot

const params = new URLSearchParams(location.search);
if (params.get('invite')) state.pendingInvite = params.get('invite');

if (state.token) connect();
else showAuth();
