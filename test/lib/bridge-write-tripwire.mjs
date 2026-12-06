// Test-only preload (node --import): every WRITE attempt (create, write-open, mkdir, rename, link, unlink, rm, chmod...) under the bridge dir
// (A2A_BRIDGE_DIR) is recorded in TRIPWIRE_LOG and fails with EACCES - what a Claude Code sandbox does to ~/.local/state. Production code carries no switch for it.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
const ROOT = resolve(process.env.A2A_BRIDGE_DIR || '/nonexistent-bridge-root'); const LOG = process.env.TRIPWIRE_LOG;
const under = (p) => { try { const r = resolve(String(p)); return r === ROOT || r.startsWith(ROOT + '/'); } catch { return false; } };
const trip = (op, p) => { if (LOG) fs.appendFileSync(LOG, `${op} ${p}\n`); throw Object.assign(new Error(`EACCES: tripwire ${op} ${p}`), { code: 'EACCES' }); };
const writeFlags = (f) => (typeof f === 'string' ? /[wax+]/.test(f) : typeof f === 'number' ? (f & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0 : false);
const wrap = (name, test) => { const orig = fs[name]; if (typeof orig !== 'function') return; fs[name] = function (...a) { if (test(...a)) trip(name, a[0]); return orig.apply(this, a); }; };
for (const n of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'chmodSync', 'utimesSync', 'truncateSync', 'mkdtempSync', 'symlinkSync']) wrap(n, (p) => under(p));
for (const n of ['renameSync', 'linkSync', 'copyFileSync']) wrap(n, (a, b) => under(a) || under(b));
wrap('openSync', (p, f) => under(p) && writeFlags(f));
syncBuiltinESMExports();
