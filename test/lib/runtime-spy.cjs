// runtime-spy.cjs — a `node --require` preload for the "key-free and network-free" proof of the proactive send MCP surface: it records, into $A2A_SPY_LOG, every file the process opens or
// reads by path, every socket connect and every child-process spawn, AFTER module loading is done by node itself (the ESM loader's own reads are not application behaviour).
// `syncBuiltinESMExports` makes the wrapped functions visible to `import { readFileSync } from 'node:fs'`.
const fs = require('node:fs'); const net = require('node:net'); const cp = require('node:child_process'); const { syncBuiltinESMExports } = require('node:module');
const log = process.env.A2A_SPY_LOG; let busy = false;
const note = (kind, what) => { if (busy) return; busy = true; try { fs.appendFileSync(log, `${kind} ${String(what)}\n`); } catch { /* the spy never breaks the process */ } finally { busy = false; } };   // the spy's own writes are not recorded
for (const name of ['openSync', 'readFileSync', 'readFile', 'createReadStream', 'statSync', 'lstatSync', 'readdirSync']) {
  const orig = fs[name]; fs[name] = function spied(p, ...rest) { if (typeof p === 'string' || p instanceof URL || Buffer.isBuffer(p)) note('fs', `${name} ${p}`); return orig.call(this, p, ...rest); };
}
const oc = net.Socket.prototype.connect; net.Socket.prototype.connect = function spiedConnect(...a) { const t0 = a[0]; const t = Array.isArray(t0) ? t0[0] : t0; note('net', `connect ${typeof t === 'string' ? t : t && t.path ? t.path : `tcp:${t && (t.host || t.port)}`}`); return oc.apply(this, a); };
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) { const orig = cp[name]; cp[name] = function spiedCp(...a) { const opts = a.slice(1).find((x) => x && typeof x === 'object' && !Array.isArray(x)); note('spawn', JSON.stringify({ api: name, cmd: String(a[0]), args: Array.isArray(a[1]) ? a[1].map(String) : [], shell: /^(exec|execSync)$/.test(name) || !!(opts && opts.shell) })); return orig.apply(this, a); }; }
syncBuiltinESMExports();
