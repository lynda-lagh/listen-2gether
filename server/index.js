// Let's Listen Together: web server entry point.
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import { flushNow } from './store.js';
import { AppError, cleanNickname, issueIdentity, newId, userFromToken } from './auth.js';
import { setupRealtime } from './realtime.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT) || 3000;

// A bug in one request should be logged, not take the whole room down.
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));
process.on('uncaughtException', (err) => console.error('[uncaughtException]', err));

const app = express();
// Behind a hosting provider's proxy, set TRUST_PROXY=1 so the visitor's own
// address is seen instead of the proxy's.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));

// Become a guest, or rename yourself. There are no accounts: the answer is a
// signed pass that the browser keeps (see auth.js). Sending the current pass
// along keeps the same identity under a new nickname.
app.post('/api/guest', (req, res) => {
  try {
    const nickname = cleanNickname(req.body?.nickname);
    const current = userFromToken(req.body?.token);
    const id = current ? current.id : newId();
    res.json({ ok: true, token: issueIdentity(id, nickname), user: { id, nickname } });
  } catch (err) {
    if (err instanceof AppError) return res.status(400).json({ ok: false, error: err.message });
    console.error('[guest]', err);
    res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' });
  }
});

// Lets a hosting provider check that the server is up.
app.get('/healthz', (req, res) => res.type('text').send('ok'));

app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 400_000 });
setupRealtime(io);

server.listen(PORT, () => {
  console.log(`Let's Listen Together is running: http://localhost:${PORT}`);
});

// Hosts send a stop signal before restarting or putting the server to sleep:
// save everything first.
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 8000).unref(); // do not hang forever
  // Close the live connections so every page reconnects straight away (to the
  // new copy of the server, when this is a redeploy), then save and stop.
  io.close();
  flushNow().finally(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
