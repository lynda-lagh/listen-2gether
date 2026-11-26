// End-to-end check of the server: guest profiles, channels, permissions,
// synced playback, and recovery after a restart that wiped everything.
// Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 34571;
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'llt-test-'));
// The signing key is given the way a host would give it, so it survives a wiped disk.
const SESSION_SECRET = 'test-secret-that-is-long-enough';

let server;
const sockets = [];

async function startServer() {
  server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR, SESSION_SECRET },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => String(chunk).includes('running') && resolve());
    server.on('exit', (code) => reject(new Error(`server exited with ${code}`)));
  });
}

async function stopServer() {
  for (const socket of sockets.splice(0)) socket.close();
  const exited = new Promise((resolve) => server.once('exit', resolve));
  server.kill();
  await exited;
}

/** Become a guest (or rename, when a token is passed). */
async function guest(nickname, token) {
  const res = await fetch(`${BASE}/api/guest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nickname, token }),
  });
  return res.json();
}

/** Connect like a browser does: with the pass and the channel tickets it kept. */
function connect(token, tickets = []) {
  return new Promise((resolve, reject) => {
    const socket = io(BASE, { auth: { token, tickets }, transports: ['websocket'], reconnection: false });
    sockets.push(socket);
    socket.once('hello', (hello) => resolve({ socket, hello }));
    socket.once('connect_error', reject);
  });
}

const call = (socket, event, payload = {}) =>
  new Promise((resolve) => socket.emit(event, payload, resolve));

/** Wait for the next event that satisfies `match`. */
function next(socket, event, match = () => true, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, listener);
      reject(new Error(`timed out waiting for "${event}"`));
    }, timeoutMs);
    function listener(data) {
      if (!match(data)) return;
      clearTimeout(timer);
      socket.off(event, listener);
      resolve(data);
    }
    socket.on(event, listener);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const VIDEOS = ['dQw4w9WgXcQ', '9bZkp7q19f0'];

// What each "browser" keeps between visits.
const saved = {};

before(startServer);
after(async () => {
  await stopServer();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('guests: a nickname is enough, and a pass cannot be forged', async () => {
  const alice = await guest('Alice');
  assert.equal(alice.ok, true);
  assert.equal(alice.user.nickname, 'Alice');
  assert.equal((await guest('x')).ok, false, 'too short');
  assert.equal((await guest('<script>')).ok, false, 'odd characters');

  // Renaming keeps the same identity.
  const renamed = await guest('Alice B', alice.token);
  assert.equal(renamed.user.id, alice.user.id);
  assert.equal(renamed.user.nickname, 'Alice B');
  // Two people may pick the same nickname: they are still different guests.
  assert.notEqual((await guest('Alice')).user.id, alice.user.id);

  await assert.rejects(connect('not-a-real-token'), /unauthorized/);
  // Changing who the pass is for breaks its signature.
  const [body, signature] = alice.token.split('.');
  const forged = Buffer.from(JSON.stringify({ k: 'id', u: 'someone-else', n: 'Eve' })).toString('base64url');
  await assert.rejects(connect(`${forged}.${signature}`), /unauthorized/);
  assert.ok(body);

  const { hello } = await connect(renamed.token);
  assert.equal(hello.user.nickname, 'Alice B');
  saved.alice = { token: renamed.token, id: alice.user.id };
});

test('channels, permissions and synced playback', async () => {
  const bobPass = await guest('Bob');
  const { socket: alice } = await connect(saved.alice.token);
  const { socket: bob, hello: bobHello } = await connect(bobPass.token);
  assert.deepEqual(bobHello.channels, []);

  // Alice creates a channel and opens it.
  const created = await call(alice, 'channel:create', { name: 'Road trip' });
  assert.equal(created.ok, true);
  const opened = await call(alice, 'channel:open', { channelId: created.channelId });
  assert.equal(opened.state.channel.myRole, 'creator');
  const invite = opened.state.channel.invite;

  // Bob cannot open it until he uses the invite link.
  assert.equal((await call(bob, 'channel:open', { channelId: created.channelId })).ok, false);
  assert.equal((await call(bob, 'channel:join', { invite: 'nope' })).ok, false);
  const joined = await call(bob, 'channel:join', { invite });
  assert.equal(joined.channelId, created.channelId);
  const bobState = (await call(bob, 'channel:open', { channelId: created.channelId })).state;
  assert.equal(bobState.channel.myRole, 'member');
  assert.equal(bobState.members.length, 2);

  // A member adds two tracks to an idle room: the first starts for everyone.
  const bobHears = next(bob, 'playback', (p) => p.playback.isPlaying);
  const aliceHears = next(alice, 'playback', (p) => p.playback.isPlaying);
  const added = await call(bob, 'queue:addVideos', { videoIds: [...VIDEOS, 'bad id'] });
  assert.equal(added.added, 2);
  const started = await bobHears;
  await aliceHears;
  const queue = (await call(alice, 'channel:open', { channelId: created.channelId })).state.queue;
  assert.deepEqual(queue.map((item) => item.videoId), VIDEOS);
  assert.equal(started.playback.currentId, queue[0].id);

  // Members cannot control playback; admins can, and everyone is told.
  const denied = await call(bob, 'playback:pause');
  assert.equal(denied.ok, false);
  assert.equal(denied.needAdmin, true);
  assert.equal((await call(bob, 'playback:seek', { position: 30 })).ok, false);
  assert.equal((await call(bob, 'playback:next')).ok, false);

  let update = next(bob, 'playback', (p) => !p.playback.isPlaying);
  assert.equal((await call(alice, 'playback:pause')).ok, true);
  await update;

  update = next(bob, 'playback', (p) => p.playback.position === 50);
  await call(alice, 'playback:seek', { position: 50 });
  await update;

  update = next(bob, 'playback', (p) => p.playback.isPlaying);
  await call(alice, 'playback:play');
  assert.equal((await update).playback.position, 50);

  // Someone who joins later gets the live position, not the start.
  await sleep(1100);
  const carolPass = await guest('Carol');
  const { socket: carol } = await connect(carolPass.token);
  await call(carol, 'channel:join', { invite });
  const late = (await call(carol, 'channel:open', { channelId: created.channelId })).state;
  const livePosition = late.playback.position + (late.now - late.playback.updatedAt) / 1000;
  assert.equal(late.playback.isPlaying, true);
  assert.ok(livePosition >= 51 && livePosition < 54, `live position was ${livePosition}`);

  // Listening presence shows up on the member list.
  const presence = next(alice, 'members', (m) => m.members.find((x) => x.nickname === 'Carol')?.listening);
  await call(carol, 'presence:listening', { listening: true });
  await presence;

  // A stale "ended" report is ignored; a real one moves the room on.
  await call(carol, 'player:ended', { itemId: 'stale' });
  update = next(alice, 'playback', (p) => p.playback.currentId === queue[1].id);
  await call(carol, 'player:ended', { itemId: queue[0].id });
  const second = await update;
  assert.equal(second.playback.isPlaying, true);
  assert.equal(second.playback.position, 0);

  // The end of the last track stops the room.
  update = next(alice, 'playback', (p) => p.playback.currentId === null);
  await call(bob, 'player:ended', { itemId: queue[1].id });
  assert.equal((await update).playback.isPlaying, false);

  // Promote Bob: now he can control playback, and his ticket says so.
  const promoted = next(bob, 'members', (m) => m.members.find((x) => x.nickname === 'Bob')?.role === 'admin');
  const bobList = next(bob, 'channels', (list) => list[0]?.role === 'admin');
  assert.equal((await call(carol, 'member:role', { userId: bobPass.user.id, role: 'admin' })).ok, false);
  assert.equal((await call(alice, 'member:role', { userId: bobPass.user.id, role: 'admin' })).ok, true);
  await promoted;
  saved.bob = { token: bobPass.token, id: bobPass.user.id, tickets: (await bobList).map((ch) => ch.ticket) };
  update = next(alice, 'playback', (p) => p.playback.isPlaying && p.playback.currentId === queue[0].id);
  assert.equal((await call(bob, 'playback:play')).ok, true);
  await update;

  // Odd ids from a client must not be able to touch anything.
  assert.equal((await call(alice, 'member:role', { userId: '__proto__', role: 'admin' })).ok, false);
  assert.equal((await call(alice, 'channel:open', { channelId: '__proto__' })).ok, false);

  // Chat reaches everyone in the room.
  const message = next(carol, 'chat', (c) => c.message.type === 'text');
  await call(alice, 'chat:send', { text: 'hello there' });
  assert.equal((await message).message.text, 'hello there');

  // Removing a member closes the channel for them, and their old ticket is no use.
  const carolTickets = (await connect(carolPass.token)).hello.channels.map((ch) => ch.ticket);
  const closed = next(carol, 'channel:closed');
  assert.equal((await call(bob, 'member:remove', { userId: carolPass.user.id })).ok, true);
  assert.equal((await closed).reason, 'removed');
  assert.equal((await call(carol, 'channel:open', { channelId: created.channelId })).ok, false);
  assert.deepEqual((await connect(carolPass.token, carolTickets)).hello.channels, []);

  // A ticket only works for the guest it was issued to.
  const mallory = await guest('Mallory');
  assert.deepEqual((await connect(mallory.token, saved.bob.tickets)).hello.channels, []);

  // What the browsers keep for later.
  saved.alice.tickets = (await connect(saved.alice.token)).hello.channels.map((ch) => ch.ticket);
  saved.invite = invite;
  saved.channelId = created.channelId;
  saved.queue = (await call(alice, 'channel:open', { channelId: created.channelId })).state.queue;
  await sleep(700); // let the server write to disk
});

test('a normal restart keeps everything', async () => {
  await stopServer();
  await startServer();

  const { socket: bob, hello } = await connect(saved.bob.token);
  assert.equal(hello.user.nickname, 'Bob');
  assert.equal(hello.channels.length, 1);
  assert.equal(hello.channels[0].name, 'Road trip');
  assert.equal(hello.channels[0].role, 'admin');

  const state = (await call(bob, 'channel:open', { channelId: saved.channelId })).state;
  assert.deepEqual(state.queue.map((item) => item.videoId), VIDEOS);
  assert.equal(state.members.length, 2);
  assert.equal(state.wantsSnapshot, false);
  assert.ok(state.messages.some((m) => m.text === 'hello there'));
});

test('a restart that wiped the disk: browsers bring profiles, channels and queue back', async () => {
  await stopServer();
  for (const name of fs.readdirSync(DATA_DIR)) fs.rmSync(path.join(DATA_DIR, name), { recursive: true, force: true });
  await startServer();

  // Without his tickets Bob would have nothing; with them the channel is back.
  assert.deepEqual((await connect(saved.bob.token)).hello.channels, []);
  const { socket: bob, hello } = await connect(saved.bob.token, saved.bob.tickets);
  assert.equal(hello.user.nickname, 'Bob');
  assert.equal(hello.channels.length, 1);
  assert.equal(hello.channels[0].id, saved.channelId);
  assert.equal(hello.channels[0].name, 'Road trip');
  assert.equal(hello.channels[0].role, 'admin');

  // The queue comes back from the copy his browser kept, paused where it was.
  const opened = (await call(bob, 'channel:open', { channelId: saved.channelId })).state;
  assert.equal(opened.queue.length, 0);
  assert.equal(opened.wantsSnapshot, true);
  const queueBack = next(bob, 'queue', (q) => q.queue.length === 2);
  const restored = await call(bob, 'channel:restore', {
    queue: [...saved.queue, { videoId: 'not valid', title: '' }, null],
    currentId: saved.queue[1].id,
    position: 42,
  });
  assert.equal(restored.restored, true);
  assert.deepEqual((await queueBack).queue.map((item) => item.videoId), VIDEOS);
  const state = (await call(bob, 'channel:open', { channelId: saved.channelId })).state;
  assert.equal(state.playback.currentId, saved.queue[1].id);
  assert.equal(state.playback.isPlaying, false);
  assert.equal(state.playback.position, 42);
  assert.equal(state.wantsSnapshot, false);
  // A second copy is not accepted.
  assert.equal((await call(bob, 'channel:restore', { queue: saved.queue })).restored, false);

  // The owner returns later and is the owner again.
  const { socket: alice, hello: aliceHello } = await connect(saved.alice.token, saved.alice.tickets);
  assert.equal(aliceHello.channels[0].role, 'creator');
  const members = (await call(alice, 'channel:open', { channelId: saved.channelId })).state.members;
  assert.deepEqual(members.map((m) => `${m.nickname}:${m.role}`).sort(), ['Alice B:creator', 'Bob:admin']);

  // The old invite link still works for someone new.
  const dave = await guest('Dave');
  const { socket: daveSocket } = await connect(dave.token);
  const joined = await call(daveSocket, 'channel:join', { invite: saved.invite });
  assert.equal(joined.channelId, saved.channelId);

  // A channel deleted on purpose stays deleted, even for an old ticket.
  assert.equal((await call(alice, 'channel:delete')).ok, true);
  assert.deepEqual((await connect(saved.bob.token, saved.bob.tickets)).hello.channels, []);
  assert.equal((await call(daveSocket, 'channel:join', { invite: saved.invite })).ok, false);
});
