// Guest profiles without accounts.
//
// Nobody signs up. A visitor picks a nickname and receives a signed "pass"
// that their browser keeps. The server can check a pass with its secret key
// alone, so it does not need to remember anyone. The same idea covers
// channels: each member's browser keeps a signed ticket for every channel
// they are in, and an invite link is a signed pass for one channel. After a
// restart that wiped the server's memory, these are enough to rebuild.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, db } from './store.js';

/** An error whose message is safe to show to the person using the app. */
export class AppError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.extra = extra;
  }
}

export const newId = (bytes = 8) => crypto.randomBytes(bytes).toString('base64url');

// The key that signs every pass. It must stay the same across restarts, or
// every browser's saved profile stops being recognised. On a host whose disk
// is wiped on restart, set SESSION_SECRET in the host's settings.
function loadSecret() {
  const fromEnv = process.env.SESSION_SECRET;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  if (fromEnv) console.warn('[auth] SESSION_SECRET is too short (16 characters minimum); ignoring it.');

  const file = path.join(DATA_DIR, 'secret.txt');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (saved.length >= 16) return saved;
  } catch {
    /* not created yet */
  }
  const fresh = crypto.randomBytes(32).toString('base64url');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, fresh);
  console.log('[auth] SESSION_SECRET is not set: created a key in the data folder.');
  console.log('[auth] On a host that wipes its disk on restart, set SESSION_SECRET or saved profiles will be lost.');
  return fresh;
}
const SECRET = loadSecret();

const mac = (text) => crypto.createHmac('sha256', SECRET).update(text).digest('base64url');

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${mac(body)}`;
}

/** The payload of a pass we signed, or null if it is not genuine. */
function verify(token, kind) {
  if (typeof token !== 'string' || token.length > 2000) return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(mac(body));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return payload && payload.k === kind ? payload : null;
  } catch {
    return null;
  }
}

export function cleanNickname(raw) {
  const nickname = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!/^[\p{L}\p{N} _.\-]{2,20}$/u.test(nickname)) {
    throw new AppError('Nicknames are 2 to 20 characters: letters, numbers, spaces, dots, - and _.');
  }
  return nickname;
}

// ------------------------------------------------------------------ profile

/** A pass that says "this browser is guest <userId>, called <nickname>". */
export function issueIdentity(userId, nickname) {
  return sign({ k: 'id', u: userId, n: nickname });
}

export function userFromToken(token) {
  const pass = verify(token, 'id');
  if (pass) return { id: String(pass.u), nickname: String(pass.n) };
  return legacyUser(token);
}

// Earlier versions used nickname + password and kept sessions on the server.
// A browser still holding one of those sessions keeps its profile: it is
// recognised here once and handed a pass right away.
function legacyUser(token) {
  if (typeof token !== 'string' || !db.sessions) return null;
  const session = db.sessions[crypto.createHash('sha256').update(token).digest('hex')];
  const user = session && db.users[session.userId];
  return user ? { id: user.id, nickname: user.nickname } : null;
}

// ------------------------------------------------------------------ channels

/** A ticket that says "guest <userId> is a <role> of channel <id>". */
export function issueTicket(channel, userId, role) {
  return sign({ k: 'ch', c: channel.id, n: channel.name, u: userId, r: role, t: Date.now() });
}

export function readTicket(token) {
  const ticket = verify(token, 'ch');
  if (!ticket) return null;
  return { channelId: String(ticket.c), name: String(ticket.n), userId: String(ticket.u), role: ticket.r, issuedAt: Number(ticket.t) || 0 };
}

/** The code inside an invite link: "the bearer may join channel <id>". */
export function issueInvite(channelId, name) {
  return sign({ k: 'inv', c: channelId, n: name });
}

export function readInvite(token) {
  const invite = verify(token, 'inv');
  return invite ? { channelId: String(invite.c), name: String(invite.n) } : null;
}
