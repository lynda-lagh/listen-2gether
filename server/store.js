// Where the server keeps things. All data lives in memory (`db`) and is
// written to data/db.json shortly after each change.
//
// On a host whose disk is wiped at every restart this file disappears too.
// That is fine: visitors' browsers hold signed passes for their profile and
// channels (see auth.js), and the server rebuilds from those.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Some hosts only allow writing to the temporary folder: use it when the
// normal data folder cannot be written to.
function pickDataDir() {
  const wanted = process.env.DATA_DIR || path.join(ROOT, 'data');
  try {
    fs.mkdirSync(wanted, { recursive: true });
    fs.accessSync(wanted, fs.constants.W_OK);
    const probe = path.join(wanted, '.write-test');
    fs.writeFileSync(probe, '');
    fs.rmSync(probe);
    return wanted;
  } catch {
    const fallback = path.join(os.tmpdir(), 'lets-listen-together-data');
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}
export const DATA_DIR = pickDataDir();
const FILE = path.join(DATA_DIR, 'db.json');
const BACKUP = path.join(DATA_DIR, 'db.backup.json');
const TMP = path.join(DATA_DIR, 'db.tmp.json');

const emptyData = () => ({ users: {}, channels: {}, deletedChannels: {} });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(FILE) && !fs.existsSync(BACKUP)) return emptyData();
  for (const file of [FILE, BACKUP]) {
    try {
      const data = { ...emptyData(), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
      // Keep a copy of the last file that loaded cleanly.
      if (file === FILE) fs.copyFileSync(FILE, BACKUP);
      return data;
    } catch (err) {
      console.error(`[store] could not read ${path.basename(file)}: ${err.message}`);
    }
  }
  // Both files unreadable: keep them for inspection instead of overwriting.
  const stamp = Date.now();
  for (const file of [FILE, BACKUP]) {
    if (fs.existsSync(file)) fs.renameSync(file, `${file}.corrupt-${stamp}`);
  }
  console.error('[store] starting with an empty database; old files kept as *.corrupt-*');
  return emptyData();
}

export const db = load();

async function write() {
  const json = JSON.stringify(db);
  await fs.promises.writeFile(TMP, json);
  // Renaming can briefly fail on Windows when a sync tool or antivirus holds
  // the file, so retry before falling back to a direct write.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.promises.rename(TMP, FILE);
      return;
    } catch {
      await sleep(120);
    }
  }
  await fs.promises.writeFile(FILE, json);
}

let timer = null;
let dirty = false;
let writes = Promise.resolve(); // writes happen one after another

function flush() {
  timer = null;
  if (!dirty) return writes;
  dirty = false;
  writes = writes.then(write).catch((err) => {
    console.error(`[store] save failed, will retry: ${err.message}`);
    dirty = true;
    if (!timer) timer = setTimeout(flush, 5000);
  });
  return writes;
}

/** Schedule a write. Cheap to call after every change. */
export function save() {
  dirty = true;
  if (!timer) timer = setTimeout(flush, 400);
}

/** Write right now and wait for it; used when the server is shutting down. */
export function flushNow() {
  clearTimeout(timer);
  timer = null;
  return flush();
}
