#!/usr/bin/env node
// a2a-scale-bench.mjs — how per-message cost grows with spool size (NOT in CI: timings are noisy; hermetic, temp dir, fake harness/relay).
//   node test/a2a-scale-bench.mjs [--n 1000,10000] [--active 5] [--runs 20]
// Per N it prints median / p95 in ms for: receive (put + classified + queued), drain-one (a worker drain that processes one queued
// message; registry re-check and harness are stubbed), pump-one (one reply to the fake relay), idle tick (drain + pump, nothing to do),
// plus the Inbox.io counters (inbox + outbox records parsed / names listed) per operation. The outbox holds as many settled `sent` records as the inbox holds history (plus 3 pending). The history mix is in test/lib/scale-spool.mjs.
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Inbox } from '../lib/a2a-inbox.mjs';
import { scaleProject } from './lib/scale-spool.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const SIZES = String(arg('n', '1000,10000')).split(',').map(Number); const ACTIVE = Number(arg('active', 5)); const RUNS = Number(arg('runs', 20));
const TMP = mkdtempSync(join(tmpdir(), 'a2a-bench-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
async function measure(fn, setup = async () => {}) {   // setup is untimed; -> median/p95 ms and median counters
  const ms = []; const parses = []; const dirents = [];
  for (let i = 0; i < RUNS + 1; i++) {
    await setup(); const b = { ...Inbox.io }; const t0 = performance.now(); await fn(); const dt = performance.now() - t0;
    if (i === 0) continue;   // warm-up
    ms.push(dt); parses.push(Inbox.io.parses + Inbox.io.outParses - b.parses - b.outParses); dirents.push(Inbox.io.dirents + Inbox.io.outDirents - b.dirents - b.outDirents);
  }
  return { med: pct(ms, 0.5), p95: pct(ms, 0.95), parses: pct(parses, 0.5), dirents: pct(dirents, 0.5) };
}

console.log(`n=history records; ${RUNS} runs after one warm-up; ms`);
console.log('n        op          median     p95   parses  dirents');
for (const n of SIZES) {
  const P = scaleProject(join(TMP, `n${n}`), { n, maxPerPeerPerMin: 1e6, outboxSent: n, outboxPending: 3 }); const w = P.worker(); await w.start();
  w.recheck = async () => ({ ok: true, caps: ['chat'], label: 'peer' });   // the registry spawns cost the same at every n: keep them out of the measurement
  for (let i = 0; i < ACTIVE; i++) P.queue();
  await w.drain(); await w.pump();   // warm caches, settle the active set
  const rows = {
    'receive': await measure(async () => { P.queue(); }),
    'drain-one': await measure(() => w.drain(), async () => { P.queue(); }),
    'pump-one': await measure(() => w.pump(), async () => { P.queue(); await w.drain(); }),
    'idle-tick': await measure(async () => { await w.drain(); await w.pump(); }),
  };
  for (const [op, r] of Object.entries(rows)) console.log(`${String(n).padEnd(8)} ${op.padEnd(11)} ${r.med.toFixed(1).padStart(7)} ${r.p95.toFixed(1).padStart(7)} ${String(r.parses).padStart(7)} ${String(r.dirents).padStart(8)}`);
  w.stop();
}
