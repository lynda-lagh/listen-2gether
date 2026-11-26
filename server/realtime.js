// Channels, chat, the shared queue and synced playback, over Socket.IO.
//
// The server is the single source of truth for what is playing. A channel's
// playback is stored as { currentId, isPlaying, position, updatedAt }: the
// position (seconds) was correct at `updatedAt`, and while playing it advances
// with the clock. Anyone who joins late computes the live position from that.
import { db, save } from './store.js';
import {
  AppError,
  newId,
  userFromToken,
  issueIdentity,
  issueTicket,
  readTicket,
  issueInvite,
  readInvite,
} from './auth.js';
import * as resolver from './resolver.js';

const MAX_QUEUE = 500; // tracks per channel
const MAX_IMPORT = 200; // tracks added by one link
const MAX_MESSAGES = 200; // chat history kept per channel
const MAX_CHANNELS = 50; // channels one person can be in
const EMPTY_PAUSE_MS = 30_000; // pause this long after the last person leaves
const NOT_PLAYABLE_CODES = [100, 101, 150]; // YouTube: removed / embedding disabled

export function setupRealtime(io) {
  const room = (channelId) => `ch:${channelId}`;
  const userRoom = (userId) => `user:${userId}`;

  // ---------------------------------------------------------------- helpers

  // Look up a client-supplied id without ever touching inherited properties.
  const own = (object, key) => (typeof key === 'string' && Object.hasOwn(object, key) ? object[key] : undefined);
  const roleOf = (ch, userId) => ch.members[userId]?.role || null;
  const isAdmin = (ch, userId) => ['creator', 'admin'].includes(roleOf(ch, userId));
  const nicknameOf = (userId) => db.users[userId]?.nickname || 'Someone';
  const currentItem = (ch) => ch.queue.find((item) => item.id === ch.playback.currentId) || null;

  function livePosition(ch, now = Date.now()) {
    const pb = ch.playback;
    const position = pb.isPlaying ? pb.position + (now - pb.updatedAt) / 1000 : pb.position;
    return Math.max(0, position);
  }

  function channelList(userId) {
    return Object.values(db.channels)
      .filter((ch) => ch.members[userId])
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((ch) => ({
        id: ch.id,
        name: ch.name,
        role: ch.members[userId].role,
        // The browser keeps this ticket. If the server ever restarts with an
        // empty memory, the ticket proves the membership and role again.
        ticket: issueTicket(ch, userId, ch.members[userId].role),
      }));
  }

  // ------------------------------------- rebuilding after a wiped restart

  const emptyPlayback = () => ({ currentId: null, isPlaying: false, position: 0, updatedAt: Date.now() });

  /** Recreate a channel the server no longer remembers, from a signed ticket or invite. */
  function restoreChannel(channelId, name) {
    if (!/^[A-Za-z0-9_-]{6,24}$/.test(channelId) || Object.hasOwn(db.deletedChannels, channelId)) return null;
    const ch = {
      id: channelId,
      name: String(name || 'Channel').slice(0, 40),
      invite: issueInvite(channelId, name),
      createdAt: Date.now(),
      members: {},
      queue: [],
      playback: emptyPlayback(),
      messages: [],
      // Rebuilt from browsers: memberships and the queue are being collected
      // again as people come back.
      restored: true,
      removed: {},
    };
    db.channels[channelId] = ch;
    return ch;
  }

  /** Give a returning visitor their channels back, from the tickets their browser kept. */
  function restoreFromTickets(userId, tickets) {
    if (!Array.isArray(tickets)) return;
    let changed = false;
    for (const raw of tickets.slice(0, MAX_CHANNELS)) {
      const ticket = readTicket(raw);
      if (!ticket || ticket.userId !== userId) continue;
      const ch = own(db.channels, ticket.channelId) || restoreChannel(ticket.channelId, ticket.name);
      if (!ch || ch.members[userId]) continue;
      // A channel that never lost its data knows its members: not being one
      // means this person left or was removed, and an old ticket changes nothing.
      if (!ch.restored) continue;
      if ((ch.removed?.[userId] || 0) > ticket.issuedAt) continue;
      let role = ['creator', 'admin', 'member'].includes(ticket.role) ? ticket.role : 'member';
      const hasOwner = Object.values(ch.members).some((member) => member.role === 'creator');
      if (role === 'creator' && hasOwner) role = 'admin';
      ch.members[userId] = { role, joinedAt: Date.now() };
      broadcastMembers(ch);
      changed = true;
    }
    if (changed) save();
  }

  // Invite links made by older versions were random codes. Give those
  // channels a signed invite, and keep honouring the old code.
  for (const ch of Object.values(db.channels)) {
    if (readInvite(ch.invite)) continue;
    ch.legacyInvite = ch.invite;
    ch.invite = issueInvite(ch.id, ch.name);
    save();
  }

  const sendChannelList = (userId) => io.to(userRoom(userId)).emit('channels', channelList(userId));

  function socketsIn(ch) {
    const ids = io.sockets.adapter.rooms.get(room(ch.id));
    if (!ids) return [];
    return [...ids].map((id) => io.sockets.sockets.get(id)).filter(Boolean);
  }

  function membersPayload(ch) {
    const online = new Set();
    const listening = new Set();
    for (const socket of socketsIn(ch)) {
      online.add(socket.data.userId);
      if (socket.data.listening) listening.add(socket.data.userId);
    }
    const rank = { creator: 0, admin: 1, member: 2 };
    return Object.entries(ch.members)
      .map(([id, member]) => ({
        id,
        nickname: nicknameOf(id),
        role: member.role,
        online: online.has(id),
        listening: listening.has(id),
      }))
      .sort((a, b) => rank[a.role] - rank[b.role] || a.nickname.localeCompare(b.nickname));
  }

  const publicItem = (item) => ({
    id: item.id,
    source: item.source,
    videoId: item.videoId,
    title: item.title,
    artist: item.artist,
    duration: item.duration,
    status: item.status,
    addedBy: item.addedBy,
  });

  const broadcastMembers = (ch) =>
    io.to(room(ch.id)).emit('members', { channelId: ch.id, members: membersPayload(ch) });
  const broadcastQueue = (ch) =>
    io.to(room(ch.id)).emit('queue', { channelId: ch.id, queue: ch.queue.map(publicItem) });
  const broadcastItem = (ch, item) =>
    io.to(room(ch.id)).emit('queue:item', { channelId: ch.id, item: publicItem(item) });

  function broadcastPlayback(ch) {
    io.to(room(ch.id)).emit('playback', { channelId: ch.id, playback: ch.playback, now: Date.now() });
    scheduleAdvance(ch);
    save();
  }

  function postMessage(ch, message) {
    const full = { id: newId(6), at: Date.now(), ...message };
    ch.messages.push(full);
    if (ch.messages.length > MAX_MESSAGES) ch.messages.splice(0, ch.messages.length - MAX_MESSAGES);
    io.to(room(ch.id)).emit('chat', { channelId: ch.id, message: full });
    save();
  }
  const postSystem = (ch, text) => postMessage(ch, { type: 'system', text });

  // One playback/queue change at a time per channel, so two people pressing
  // buttons at the same moment cannot leave the room in a mixed-up state.
  const locks = new Map();
  function withLock(channelId, fn) {
    const previous = locks.get(channelId) || Promise.resolve();
    const run = previous.then(fn);
    const tail = run.catch(() => {});
    locks.set(channelId, tail);
    tail.then(() => {
      if (locks.get(channelId) === tail) locks.delete(channelId);
    });
    return run;
  }

  // ------------------------------------------------- finding tracks to play

  // Spotify tracks arrive as names only ("pending") and are matched to a
  // YouTube video in the background, a few at a time.
  const resolving = new Map(); // item id -> promise
  const jobs = [];
  let activeJobs = 0;

  function ensureResolved(ch, item) {
    if (item.status !== 'pending') return Promise.resolve();
    if (!resolving.has(item.id)) {
      resolving.set(
        item.id,
        resolveItem(ch, item).finally(() => resolving.delete(item.id)),
      );
    }
    return resolving.get(item.id);
  }

  async function resolveItem(ch, item) {
    try {
      if (!item.videoId) {
        const hit = await resolver.findOnYouTube(item);
        if (hit) {
          item.videoId = hit.videoId;
          if (hit.duration) item.duration = hit.duration;
          item.status = 'ready';
        } else {
          item.status = 'failed';
        }
      } else {
        // Video known but not its title (playlist read by the browser).
        const info = await resolver.ytVideoInfo(item.videoId);
        item.title = info.title;
        item.artist = info.artist;
        item.status = 'ready';
      }
    } catch (err) {
      item.attempts = (item.attempts || 0) + 1;
      if (err.code === 'NOT_EMBEDDABLE' || err.code === 'NOT_FOUND') {
        item.status = 'failed';
        if (!item.title) item.title = 'Unavailable video';
      } else if (item.attempts >= 3) {
        // Give up on the lookup. A known video can still be tried by the player.
        item.status = item.videoId ? 'ready' : 'failed';
        if (!item.title) item.title = 'YouTube video';
      }
    }
    if (item.status !== 'pending' && ch.queue.includes(item)) {
      broadcastItem(ch, item);
      save();
    }
  }

  function enqueueResolve(ch, item) {
    jobs.push({ channelId: ch.id, itemId: item.id });
    pumpJobs();
  }

  function pumpJobs() {
    while (activeJobs < 3 && jobs.length) {
      const job = jobs.shift();
      const ch = db.channels[job.channelId];
      const item = ch?.queue.find((entry) => entry.id === job.itemId);
      if (!item || item.status !== 'pending') continue;
      activeJobs++;
      ensureResolved(ch, item)
        .catch(() => {})
        .finally(() => {
          activeJobs--;
          // Still pending means a temporary failure: try again a bit later.
          if (item.status === 'pending' && ch.queue.includes(item)) {
            setTimeout(() => enqueueResolve(ch, item), 5000);
          }
          setTimeout(pumpJobs, 250);
        });
    }
  }

  // --------------------------------------------------------------- playback

  function setCurrent(ch, item, { play = true } = {}) {
    ch.playback = {
      currentId: item ? item.id : null,
      isPlaying: !!item && play,
      position: 0,
      updatedAt: Date.now(),
    };
    broadcastPlayback(ch);
  }

  /** Start the first playable track at or after `index` (or before, with step -1). */
  async function playFrom(ch, index, step = 1) {
    for (let i = index; i >= 0 && i < ch.queue.length; i += step) {
      const item = ch.queue[i];
      if (!item.videoId) {
        // A track that could not be matched earlier gets one more try now
        // that it is actually needed: the earlier failure may have been temporary.
        if (item.status === 'failed') {
          item.status = 'pending';
          item.attempts = 2;
        }
        await ensureResolved(ch, item);
      }
      if (item.videoId && item.status !== 'failed' && ch.queue.includes(item)) {
        setCurrent(ch, item);
        return true;
      }
    }
    return false;
  }

  async function playNext(ch) {
    const index = ch.queue.findIndex((item) => item.id === ch.playback.currentId);
    if (!(await playFrom(ch, index + 1))) setCurrent(ch, null); // end of the queue
  }

  function pause(ch) {
    if (!ch.playback.isPlaying) return;
    const item = currentItem(ch);
    const position = Math.min(livePosition(ch), item?.duration > 0 ? item.duration : Infinity);
    ch.playback = { ...ch.playback, isPlaying: false, position, updatedAt: Date.now() };
    broadcastPlayback(ch);
  }

  // Safety net: if nobody's player reports the end of a track, move on a few
  // seconds after it should have finished.
  const advanceTimers = new Map();
  function scheduleAdvance(ch) {
    clearTimeout(advanceTimers.get(ch.id));
    advanceTimers.delete(ch.id);
    const item = currentItem(ch);
    if (!ch.playback.isPlaying || !item || !(item.duration > 0)) return;
    const expectedId = item.id;
    const delay = Math.max(1, item.duration - livePosition(ch) + 4) * 1000;
    advanceTimers.set(
      ch.id,
      setTimeout(() => {
        advanceTimers.delete(ch.id);
        withLock(ch.id, async () => {
          if (!db.channels[ch.id] || ch.playback.currentId !== expectedId || !ch.playback.isPlaying) return;
          if (livePosition(ch) < item.duration) return scheduleAdvance(ch);
          await playNext(ch);
        }).catch((err) => console.error('[advance]', err));
      }, delay),
    );
  }

  // When the last person leaves, let the music run for a short while (they may
  // just be reconnecting), then pause so the queue is not played to nobody.
  const emptyTimers = new Map();
  function scheduleEmptyCheck(ch) {
    if (emptyTimers.has(ch.id) || !ch.playback.isPlaying || socketsIn(ch).length) return;
    emptyTimers.set(
      ch.id,
      setTimeout(() => {
        emptyTimers.delete(ch.id);
        if (!db.channels[ch.id] || socketsIn(ch).length) return;
        withLock(ch.id, async () => pause(ch)).catch(() => {});
      }, EMPTY_PAUSE_MS),
    );
  }
  function cancelEmptyCheck(ch) {
    clearTimeout(emptyTimers.get(ch.id));
    emptyTimers.delete(ch.id);
  }

  function forgetChannelTimers(channelId) {
    clearTimeout(advanceTimers.get(channelId));
    clearTimeout(emptyTimers.get(channelId));
    advanceTimers.delete(channelId);
    emptyTimers.delete(channelId);
  }

  // After a restart: pick up where things were.
  for (const ch of Object.values(db.channels)) {
    scheduleAdvance(ch);
    scheduleEmptyCheck(ch);
    for (const item of ch.queue) if (item.status === 'pending') enqueueResolve(ch, item);
  }

  // ------------------------------------------------------------------ queue

  async function addItems(ch, userId, rawItems, label) {
    return withLock(ch.id, async () => {
      if (!ch.members[userId]) throw new AppError('You are no longer in this channel.');
      const space = MAX_QUEUE - ch.queue.length;
      if (space <= 0) throw new AppError(`The queue is full (${MAX_QUEUE} tracks). Remove some first.`);
      const items = rawItems.slice(0, Math.min(space, MAX_IMPORT)).map((raw) => ({
        id: newId(6),
        source: raw.source,
        videoId: raw.videoId || null,
        title: String(raw.title || '').slice(0, 200),
        artist: String(raw.artist || '').slice(0, 200),
        duration: Number(raw.duration) || 0,
        status: raw.status,
        addedBy: userId,
      }));
      if (!items.length) throw new AppError('No playable tracks were found at that link.');

      const firstIndex = ch.queue.length;
      ch.queue.push(...items);
      broadcastQueue(ch);
      const who = nicknameOf(userId);
      if (items.length === 1) postSystem(ch, `${who} added “${items[0].title || 'a track'}”`);
      else postSystem(ch, `${who} added ${items.length} tracks${label ? ` from “${label}”` : ''}`);

      for (const item of items) if (item.status === 'pending') enqueueResolve(ch, item);
      // Nothing playing: start with what was just added.
      if (!ch.playback.currentId) await playFrom(ch, firstIndex);
      save();
      return { added: items.length, skipped: rawItems.length - items.length };
    });
  }

  // ------------------------------------------------------------ connections

  io.use((socket, next) => {
    const user = userFromToken(socket.handshake.auth?.token);
    if (!user) return next(new Error('unauthorized'));
    // Remember the nickname while the server is up, to show next to messages.
    if (db.users[user.id]?.nickname !== user.nickname) {
      db.users[user.id] = { ...db.users[user.id], id: user.id, nickname: user.nickname };
      save();
    }
    socket.data.userId = user.id;
    socket.data.channelId = null;
    socket.data.listening = false;
    next();
  });

  function leaveOpenChannel(socket) {
    const channelId = socket.data.channelId;
    if (!channelId) return;
    socket.leave(room(channelId));
    socket.data.channelId = null;
    socket.data.listening = false;
    const ch = db.channels[channelId];
    if (ch) {
      broadcastMembers(ch);
      scheduleEmptyCheck(ch);
    }
  }

  /** Close a channel on every device of one person (they left or were removed). */
  function ejectUser(ch, userId, reason) {
    for (const socket of socketsIn(ch)) {
      if (socket.data.userId !== userId) continue;
      socket.leave(room(ch.id));
      socket.data.channelId = null;
      socket.data.listening = false;
    }
    io.to(userRoom(userId)).emit('channel:closed', { channelId: ch.id, reason });
    sendChannelList(userId);
  }

  function deleteChannel(ch, reason) {
    const memberIds = Object.keys(ch.members);
    for (const socket of socketsIn(ch)) {
      socket.leave(room(ch.id));
      socket.data.channelId = null;
      socket.data.listening = false;
    }
    delete db.channels[ch.id];
    // Remember the deletion (for 90 days) so an old ticket cannot bring it back.
    db.deletedChannels[ch.id] = Date.now();
    for (const [id, at] of Object.entries(db.deletedChannels)) {
      if (Date.now() - at > 90 * 24 * 3600 * 1000) delete db.deletedChannels[id];
    }
    forgetChannelTimers(ch.id);
    for (const id of memberIds) {
      io.to(userRoom(id)).emit('channel:closed', { channelId: ch.id, reason });
      sendChannelList(id);
    }
    save();
  }

  function channelState(ch, userId) {
    return {
      channel: { id: ch.id, name: ch.name, invite: ch.invite, myRole: roleOf(ch, userId) },
      members: membersPayload(ch),
      queue: ch.queue.map(publicItem),
      playback: ch.playback,
      messages: ch.messages,
      now: Date.now(),
      // Rebuilt after a restart and still without its queue: ask this
      // browser for the copy it kept.
      wantsSnapshot: !!ch.restored && !ch.queueRestored && ch.queue.length === 0,
    };
  }

  io.on('connection', (socket) => {
    const userId = socket.data.userId;
    socket.join(userRoom(userId));
    restoreFromTickets(userId, socket.handshake.auth?.tickets);
    socket.emit('hello', {
      user: { id: userId, nickname: nicknameOf(userId) },
      token: issueIdentity(userId, nicknameOf(userId)),
      channels: channelList(userId),
    });

    // Small flood guard: at most 40 actions per 5 seconds per connection.
    let windowStart = Date.now();
    let actions = 0;

    /** Register an action. Errors never crash the server; they go back to the sender. */
    function handle(event, fn) {
      socket.on(event, async (payload, ack) => {
        if (typeof payload === 'function') [ack, payload] = [payload, {}];
        const reply = typeof ack === 'function' ? ack : () => {};
        try {
          const now = Date.now();
          if (now - windowStart > 5000) [windowStart, actions] = [now, 0];
          if (++actions > 40) throw new AppError('Slow down a little.');
          const data = payload && typeof payload === 'object' ? payload : {};
          reply({ ok: true, ...(await fn(data)) });
        } catch (err) {
          if (err instanceof AppError) return reply({ ok: false, error: err.message, ...err.extra });
          console.error(`[${event}]`, err);
          reply({ ok: false, error: 'Something went wrong. Please try again.' });
        }
      });
    }

    /** The channel this connection has open; the sender must still be a member. */
    function openChannel() {
      const ch = db.channels[socket.data.channelId];
      if (!ch || !ch.members[userId]) throw new AppError('Open a channel first.');
      return ch;
    }
    function requireAdmin(ch) {
      if (!isAdmin(ch, userId)) {
        throw new AppError('Only admins can control the music here. Ask an admin.', { needAdmin: true });
      }
    }

    // ------------------------------------------------------------ channels

    handle('channel:create', async ({ name }) => {
      const clean = String(name ?? '').replace(/\s+/g, ' ').trim();
      if (clean.length < 1 || clean.length > 40) throw new AppError('Channel names are 1 to 40 characters.');
      if (channelList(userId).length >= MAX_CHANNELS) throw new AppError('You are in too many channels.');
      const id = newId();
      const ch = {
        id,
        name: clean,
        invite: issueInvite(id, clean),
        createdAt: Date.now(),
        members: { [userId]: { role: 'creator', joinedAt: Date.now() } },
        queue: [],
        playback: emptyPlayback(),
        messages: [],
        removed: {},
      };
      db.channels[ch.id] = ch;
      save();
      sendChannelList(userId);
      return { channelId: ch.id };
    });

    handle('channel:join', async ({ invite }) => {
      // An invite is a signed pass for one channel, so it still works after a
      // restart that made the server forget the channel.
      const pass = readInvite(invite);
      const ch = pass
        ? own(db.channels, pass.channelId) || restoreChannel(pass.channelId, pass.name)
        : Object.values(db.channels).find((entry) => entry.legacyInvite && entry.legacyInvite === invite);
      if (!ch) throw new AppError('That invite link is not valid any more.');
      if (!ch.members[userId]) {
        if (channelList(userId).length >= MAX_CHANNELS) throw new AppError('You are in too many channels.');
        ch.members[userId] = { role: 'member', joinedAt: Date.now() };
        if (ch.removed) delete ch.removed[userId];
        postSystem(ch, `${nicknameOf(userId)} joined the channel`);
        broadcastMembers(ch);
        sendChannelList(userId);
        save();
      }
      return { channelId: ch.id };
    });

    handle('channel:open', async ({ channelId }) => {
      const ch = own(db.channels, channelId);
      if (!ch || !ch.members[userId]) throw new AppError('You are not in that channel.', { gone: true });
      if (socket.data.channelId !== ch.id) leaveOpenChannel(socket);
      socket.join(room(ch.id));
      socket.data.channelId = ch.id;
      cancelEmptyCheck(ch);
      broadcastMembers(ch);
      return { state: channelState(ch, userId) };
    });

    handle('channel:close', async () => {
      leaveOpenChannel(socket);
    });

    // A member's browser hands back the queue it remembered, for a channel
    // rebuilt after a restart. Only the first copy is used, and only once.
    handle('channel:restore', async ({ queue, currentId, position, playing, age }) => {
      const ch = openChannel();
      return withLock(ch.id, async () => {
        if (!ch.restored || ch.queueRestored || ch.queue.length) return { restored: false };
        ch.queueRestored = true;
        const items = [];
        const seen = new Set();
        for (const raw of Array.isArray(queue) ? queue.slice(0, MAX_QUEUE) : []) {
          if (!raw || typeof raw !== 'object') continue;
          const videoId = resolver.isVideoId(raw.videoId) ? raw.videoId : null;
          const title = String(raw.title ?? '').slice(0, 200);
          if (!videoId && !title) continue;
          const keepId = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{6,16}$/.test(raw.id) && !seen.has(raw.id);
          const id = keepId ? raw.id : newId(6);
          seen.add(id);
          const duration = Number(raw.duration);
          items.push({
            id,
            source: raw.source === 'spotify' ? 'spotify' : 'youtube',
            videoId,
            title,
            artist: String(raw.artist ?? '').slice(0, 200),
            duration: Number.isFinite(duration) && duration > 0 && duration < 86400 ? Math.round(duration) : 0,
            // Tracks still without a video go back to being matched.
            status: videoId ? 'ready' : 'pending',
            addedBy: typeof raw.addedBy === 'string' ? raw.addedBy.slice(0, 32) : userId,
          });
        }
        if (!items.length) return { restored: false };

        ch.queue = items;
        for (const item of items) if (item.status === 'pending') enqueueResolve(ch, item);
        const current = items.find((item) => item.id === currentId && item.videoId);
        const savedAt = Number(position);
        const elapsed = Number(age) / 1000;
        // If music was playing moments ago (a quick restart), carry on from
        // where it would be by now. Otherwise come back paused where it was.
        const resume = !!current && playing === true && Number.isFinite(elapsed) && elapsed >= 0 && elapsed < 180;
        let at = current && Number.isFinite(savedAt) && savedAt > 0 ? savedAt : 0;
        if (resume) at += elapsed;
        if (current?.duration > 0) at = Math.min(at, current.duration);
        ch.playback = { currentId: current ? current.id : null, isPlaying: resume, position: at, updatedAt: Date.now() };
        broadcastQueue(ch);
        broadcastPlayback(ch);
        postSystem(
          ch,
          resume
            ? 'The server restarted, so the chat history is gone. The music carries on.'
            : 'The server restarted, so the chat history is gone. The queue was recovered: an admin can press play to continue.',
        );
        return { restored: true };
      });
    });

    handle('channel:leave', async () => {
      const ch = openChannel();
      const wasCreator = roleOf(ch, userId) === 'creator';
      delete ch.members[userId];
      (ch.removed ||= {})[userId] = Date.now(); // tickets from before this moment no longer count
      const remaining = Object.entries(ch.members);
      if (!remaining.length) {
        ejectUser(ch, userId, 'left');
        deleteChannel(ch, 'left');
        return;
      }
      if (wasCreator) {
        // Hand the channel to the longest-standing admin, else member.
        const byAge = (a, b) => a[1].joinedAt - b[1].joinedAt;
        const heir =
          remaining.filter(([, member]) => member.role === 'admin').sort(byAge)[0] || remaining.sort(byAge)[0];
        heir[1].role = 'creator';
        postSystem(ch, `${nicknameOf(userId)} left. ${nicknameOf(heir[0])} now owns the channel`);
        sendChannelList(heir[0]);
      } else {
        postSystem(ch, `${nicknameOf(userId)} left the channel`);
      }
      ejectUser(ch, userId, 'left');
      broadcastMembers(ch);
      scheduleEmptyCheck(ch);
      save();
    });

    handle('channel:delete', async () => {
      const ch = openChannel();
      if (roleOf(ch, userId) !== 'creator') throw new AppError('Only the channel owner can delete it.');
      deleteChannel(ch, 'deleted');
    });

    // ------------------------------------------------------------- members

    handle('member:role', async ({ userId: targetId, role }) => {
      const ch = openChannel();
      const target = own(ch.members, targetId);
      if (!target || targetId === userId || target.role === 'creator') throw new AppError('That is not possible.');
      if (!['admin', 'member'].includes(role)) throw new AppError('Unknown role.');
      const mine = roleOf(ch, userId);
      // Admins can promote members; only the owner can demote an admin.
      const allowed = mine === 'creator' || (mine === 'admin' && role === 'admin');
      if (!allowed) throw new AppError('You do not have permission to do that.');
      if (target.role === role) return;
      target.role = role;
      postSystem(ch, `${nicknameOf(targetId)} is now ${role === 'admin' ? 'an admin' : 'a member'}`);
      broadcastMembers(ch);
      sendChannelList(targetId);
      save();
    });

    handle('member:remove', async ({ userId: targetId }) => {
      const ch = openChannel();
      const target = own(ch.members, targetId);
      if (!target || targetId === userId || target.role === 'creator') throw new AppError('That is not possible.');
      const mine = roleOf(ch, userId);
      const allowed = mine === 'creator' || (mine === 'admin' && target.role === 'member');
      if (!allowed) throw new AppError('You do not have permission to do that.');
      delete ch.members[targetId];
      (ch.removed ||= {})[targetId] = Date.now();
      postSystem(ch, `${nicknameOf(targetId)} was removed from the channel`);
      ejectUser(ch, targetId, 'removed');
      broadcastMembers(ch);
      scheduleEmptyCheck(ch);
      save();
    });

    // ---------------------------------------------------------------- chat

    handle('chat:send', async ({ text }) => {
      const ch = openChannel();
      const clean = String(text ?? '').trim().slice(0, 1000);
      if (!clean) return;
      postMessage(ch, { type: 'text', userId, nickname: nicknameOf(userId), text: clean });
    });

    // --------------------------------------------------------------- queue

    handle('queue:add', async ({ url }) => {
      const ch = openChannel();
      const link = resolver.parseLink(url);
      if (!link) {
        throw new AppError('Paste a YouTube or Spotify link: a song, an album or a playlist.');
      }

      const single = async (videoId) => {
        let info = { title: 'YouTube video', artist: '' };
        try {
          info = await resolver.ytVideoInfo(videoId);
        } catch (err) {
          if (err.code === 'NOT_EMBEDDABLE') {
            throw new AppError('That video does not allow playing outside YouTube. Try another upload of the song.');
          }
          if (err.code === 'NOT_FOUND') throw new AppError('That video could not be found.');
        }
        return [{ source: 'youtube', videoId, status: 'ready', ...info }];
      };

      if (link.kind === 'yt-video') {
        return addItems(ch, userId, await single(link.videoId), '');
      }

      if (link.kind === 'yt-playlist') {
        let playlist = null;
        try {
          playlist = await resolver.ytPlaylist(link.listId);
        } catch {
          /* fall through to the browser-side fallback below */
        }
        if (!playlist?.items.length) {
          // The page could not be read here. The sender's browser can ask the
          // YouTube player for the list instead (see queue:addVideos).
          throw new AppError('That playlist could not be read. Is it public?', {
            needClientPlaylist: link.listId,
            fallbackVideoId: link.videoId,
          });
        }
        const items = playlist.items.map((video) => ({ source: 'youtube', status: 'ready', ...video }));
        return addItems(ch, userId, items, playlist.title);
      }

      // Spotify: read the track names, then match each one on YouTube.
      let entity;
      try {
        entity = await resolver.spotifyEntity(link.type, link.id);
      } catch {
        throw new AppError('That Spotify link could not be read. Is it public?');
      }
      const items = entity.tracks.map((track) => ({ source: 'spotify', status: 'pending', ...track }));
      return addItems(ch, userId, items, link.type === 'track' ? '' : entity.title);
    });

    // Search YouTube by song or artist name. The sender picks a result,
    // which then comes back through queue:add as an ordinary link.
    let lastSearchAt = 0;
    handle('search', async ({ query }) => {
      openChannel();
      const clean = String(query ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
      if (clean.length < 2) throw new AppError('Type a song or artist name to search.');
      if (Date.now() - lastSearchAt < 1000) throw new AppError('One search at a time, please.');
      lastSearchAt = Date.now();
      let results;
      try {
        results = await resolver.ytSearch(clean);
      } catch {
        throw new AppError('The search did not work. Check the connection and try again.');
      }
      return { results: results.slice(0, 8) };
    });

    // Video ids of a playlist, read by the sender's own YouTube player.
    handle('queue:addVideos', async ({ videoIds }) => {
      const ch = openChannel();
      if (!Array.isArray(videoIds)) throw new AppError('No videos received.');
      const unique = [...new Set(videoIds.filter(resolver.isVideoId))].slice(0, MAX_IMPORT);
      const items = unique.map((videoId) => ({
        source: 'youtube',
        videoId,
        title: '',
        artist: '',
        // "pending" here only means the title is still being looked up.
        status: 'pending',
      }));
      return addItems(ch, userId, items, '');
    });

    handle('queue:remove', async ({ itemId }) => {
      const ch = openChannel();
      return withLock(ch.id, async () => {
        const item = ch.queue.find((entry) => entry.id === itemId);
        if (!item) return;
        if (!isAdmin(ch, userId) && item.addedBy !== userId) {
          throw new AppError('You can only remove tracks you added. Ask an admin.');
        }
        if (ch.playback.currentId === item.id) {
          if (!isAdmin(ch, userId)) throw new AppError('Only admins can remove the track that is playing.');
          await playNext(ch);
        }
        ch.queue.splice(ch.queue.indexOf(item), 1);
        broadcastQueue(ch);
        save();
      });
    });

    handle('queue:clear', async () => {
      const ch = openChannel();
      requireAdmin(ch);
      return withLock(ch.id, async () => {
        ch.queue = [];
        setCurrent(ch, null);
        broadcastQueue(ch);
        postSystem(ch, `${nicknameOf(userId)} cleared the queue`);
      });
    });

    handle('queue:play', async ({ itemId }) => {
      const ch = openChannel();
      requireAdmin(ch);
      return withLock(ch.id, async () => {
        const item = ch.queue.find((entry) => entry.id === itemId);
        if (!item) return;
        if (item.status === 'failed') {
          // Picked by hand: allow another try.
          item.status = item.videoId ? 'ready' : 'pending';
          item.attempts = 2;
        }
        if (!item.videoId) await ensureResolved(ch, item);
        if (!item.videoId || item.status === 'failed') {
          throw new AppError('That track could not be found on YouTube.');
        }
        if (ch.queue.includes(item)) setCurrent(ch, item);
      });
    });

    // ------------------------------------------------------------ playback

    handle('playback:play', async () => {
      const ch = openChannel();
      requireAdmin(ch);
      return withLock(ch.id, async () => {
        if (!currentItem(ch)) {
          if (!(await playFrom(ch, 0))) throw new AppError('Add a song first.');
          return;
        }
        if (ch.playback.isPlaying) return;
        const item = currentItem(ch);
        const atEnd = item.duration > 0 && ch.playback.position >= item.duration - 1;
        ch.playback = {
          ...ch.playback,
          isPlaying: true,
          position: atEnd ? 0 : ch.playback.position,
          updatedAt: Date.now(),
        };
        broadcastPlayback(ch);
      });
    });

    handle('playback:pause', async () => {
      const ch = openChannel();
      requireAdmin(ch);
      return withLock(ch.id, async () => pause(ch));
    });

    handle('playback:seek', async ({ position }) => {
      const ch = openChannel();
      requireAdmin(ch);
      return withLock(ch.id, async () => {
        const item = currentItem(ch);
        const target = Number(position);
        if (!item || !Number.isFinite(target)) return;
        const max = item.duration > 0 ? Math.max(0, item.duration - 1) : Infinity;
        ch.playback = { ...ch.playback, position: Math.min(Math.max(0, target), max), updatedAt: Date.now() };
        broadcastPlayback(ch);
      });
    });

    handle('playback:next', async () => {
      const ch = openChannel();
      requireAdmin(ch);
      return withLock(ch.id, async () => playNext(ch));
    });

    handle('playback:previous', async () => {
      const ch = openChannel();
      requireAdmin(ch);
      return withLock(ch.id, async () => {
        const index = ch.queue.findIndex((item) => item.id === ch.playback.currentId);
        if (index < 0) return;
        // Like most players: go back a track only near the start of this one.
        if (livePosition(ch) > 4 || !(await playFrom(ch, index - 1, -1))) {
          ch.playback = { ...ch.playback, position: 0, updatedAt: Date.now() };
          broadcastPlayback(ch);
        }
      });
    });

    // ------------------------------------------- reports from each player

    // A player reached the end of the current track: move the room on.
    handle('player:ended', async ({ itemId }) => {
      const ch = openChannel();
      return withLock(ch.id, async () => {
        const item = currentItem(ch);
        if (!item || item.id !== itemId) return; // someone else already reported it
        // Ignore a report that comes implausibly early.
        if (item.duration > 0 && livePosition(ch) < item.duration - 10) return;
        await playNext(ch);
      });
    });

    // A player could not play the current track at all: skip it for everyone.
    handle('player:error', async ({ itemId, code }) => {
      const ch = openChannel();
      if (!NOT_PLAYABLE_CODES.includes(Number(code))) return;
      return withLock(ch.id, async () => {
        const item = currentItem(ch);
        if (!item || item.id !== itemId) return;
        item.status = 'failed';
        broadcastItem(ch, item);
        postSystem(ch, `“${item.title}” cannot be played here, skipping`);
        await playNext(ch);
      });
    });

    // Players tell us how long a track really is (links do not always say).
    handle('player:duration', async ({ itemId, duration }) => {
      const ch = openChannel();
      const item = ch.queue.find((entry) => entry.id === itemId);
      const seconds = Number(duration);
      if (!item || !Number.isFinite(seconds) || seconds <= 0 || seconds > 86400) return;
      if (Math.abs((item.duration || 0) - seconds) < 1.5) return;
      item.duration = Math.round(seconds);
      broadcastItem(ch, item);
      if (ch.playback.currentId === item.id) scheduleAdvance(ch);
      save();
    });

    // "I can actually hear the music" (shown on avatars).
    handle('presence:listening', async ({ listening }) => {
      const ch = openChannel();
      const value = !!listening;
      if (socket.data.listening === value) return;
      socket.data.listening = value;
      broadcastMembers(ch);
    });

    socket.on('disconnect', () => leaveOpenChannel(socket));
  });
}
