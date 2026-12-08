// Test-only preload (node --import): every WRITE attempt (create, write-open, mkdir, rename, link, unlink, rm, chmod...) under the bridge dir
// (A2A_BRIDGE_DIR) is recorded in TRIPWIRE_LOG and fails with EACCES - what a Claude Code sandbox does to ~/.local/state. Production code carries no switch for it.
// Covers the sync API, the callback API and fs.promises (review round 17: an async write path must not slip past the tripwire).
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
const ROOT = resolve(process.env.A2A_BRIDGE_DIR || '/nonexistent-bridge-root'); const LOG = process.env.TRIPWIRE_LOG;
const under = (p) => { try { const r = resolve(String(p)); return r === ROOT || r.startsWith(ROOT + '/'); } catch { return false; } };
const eacces = (op, p) => { if (LOG) fs.appendFileSync(LOG, `${op} ${p}\n`); return Object.assign(new Error(`EACCES: tripwire ${op} ${p}`), { code: 'EACCES' }); };
const writeFlags = (f) => (typeof f === 'string' ? /[wax+]/.test(f) : typeof f === 'number' ? (f & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0 : false);
const PATH1 = (p) => under(p); const PATH2 = (a, b) => under(a) || under(b);
const SYNC1 = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'chmodSync', 'utimesSync', 'truncateSync', 'mkdtempSync', 'symlinkSync'];
const SYNC2 = ['renameSync', 'linkSync', 'copyFileSync'];
const wrapSync = (name, test) => { const orig = fs[name]; if (typeof orig !== 'function') return; fs[name] = function (...a) { if (test(...a)) throw eacces(name, a[0]); return orig.apply(this, a); }; };
for (const n of SYNC1) wrapSync(n, PATH1);
for (const n of SYNC2) wrapSync(n, PATH2);
wrapSync('openSync', (p, f) => under(p) && writeFlags(f));
// callback API: the callback receives the EACCES error (asynchronously), the real call is never made
const wrapCb = (name, test) => { const orig = fs[name]; if (typeof orig !== 'function') return; fs[name] = function (...a) { if (test(...a)) { const cb = a[a.length - 1]; const e = eacces(name, a[0]); if (typeof cb === 'function') process.nextTick(cb, e); return undefined; } return orig.apply(this, a); }; };
for (const n of ['writeFile', 'appendFile', 'mkdir', 'rm', 'rmdir', 'unlink', 'chmod', 'utimes', 'truncate', 'mkdtemp', 'symlink']) wrapCb(n, PATH1);
for (const n of ['rename', 'link', 'copyFile']) wrapCb(n, PATH2);
wrapCb('open', (p, f) => under(p) && writeFlags(typeof f === 'function' ? 'r' : f));
// fs.promises: rejects
const P = fs.promises;
const wrapPr = (name, test) => { const orig = P[name]; if (typeof orig !== 'function') return; P[name] = function (...a) { if (test(...a)) return Promise.reject(eacces(`promises.${name}`, a[0])); return orig.apply(this, a); }; };
for (const n of ['writeFile', 'appendFile', 'mkdir', 'rm', 'rmdir', 'unlink', 'chmod', 'utimes', 'truncate', 'mkdtemp', 'symlink']) wrapPr(n, PATH1);
for (const n of ['rename', 'link', 'copyFile']) wrapPr(n, PATH2);
wrapPr('open', (p, f) => under(p) && writeFlags(f));
syncBuiltinESMExports();
