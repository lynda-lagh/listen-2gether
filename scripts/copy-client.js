// Copies Socket.IO's browser script into public/vendor/, so the page can load
// it as an ordinary file and it always matches the installed server version.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const from = path.join(root, 'node_modules', 'socket.io', 'client-dist', 'socket.io.min.js');
const to = path.join(root, 'public', 'vendor', 'socket.io.min.js');
fs.mkdirSync(path.dirname(to), { recursive: true });
fs.copyFileSync(from, to);
console.log(`copied ${path.relative(root, from)} -> ${path.relative(root, to)}`);
