// a2a-intake-accounting.test.mjs - the REAL daemon against a stub transport helper: every relay input is admitted durably or rejected into the
// private quarantine, every poll cycle leaves its counts in intake/status.json, and an incomplete or rejecting poll is never an empty success.
// Incident shape: valid signed replies whose thread ts is unix MILLISECONDS (1798032457660...) must all reach the spool.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, cpSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stateDirFor } from '../lib/sphere-daemon.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-acct-')));
const kids = []; const stateDirs = [];
process.on('exit', () => { for (const c of kids) { try { c.kill('SIGKILL'); } catch { /* gone */ } } try { rmSync(TMP, { recursive: true, force: true }); } catch { /* temp */ } for (const d of stateDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000) { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout waiting for condition'); await sleep(150); } }

const SELF = 'b'.repeat(64); const PEER = 'a'.repeat(64);
const hex = (n) => n.toString(16).padStart(64, '0');
const STUB = `import { readFileSync } from 'node:fs';
const i = process.argv.indexOf('--identity'); const dir = process.argv[i + 1].replace(/identity\\.json$/, '');
if (process.argv[2] === 'check-messages') {
  let raw = ''; try { raw = readFileSync(dir + 'stub-poll.json', 'utf-8'); } catch { raw = '{"messages":[],"complete":true}'; }
  if (raw === 'FAIL') { process.exit(1); }
  process.stdout.write(raw);
} else if (process.argv[2] === 'watch') setInterval(() => {}, 1 << 30);
`;
function mkProject(name) {
  const root = join(TMP, name); const P = join(root, 'project'); const L = join(root, 'lib');
  mkdirSync(join(P, '.claude', 'agent'), { recursive: true }); mkdirSync(join(P, '.claude', 'hooks'), { recursive: true });
  cpSync(join(HERE, '..', 'lib'), L, { recursive: true });
  writeFileSync(join(L, 'sphere-helper.mjs'), STUB);
  writeFileSync(join(P, '.claude', 'hooks', 'noop.sh'), '#!/bin/bash\ncat >/dev/null\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(P, '.claude', 'agent', 'identity.json'), JSON.stringify({ public_key: `02${SELF}`, npub: 'npub1x' }));
  writeFileSync(join(P, '.claude', 'agent', 'config.json'), JSON.stringify({ agent_nametag: 'me', owner_npub: '', owner_nametag: '', group: { relays: ['ws://127.0.0.1:1'] } }));
  writeFileSync(join(P, '.claude', 'agent', 'daemon.json'), JSON.stringify({ relays: ['ws://127.0.0.1:1'], hooks: { on_dm: '.claude/hooks/noop.sh', on_group_message: '.claude/hooks/noop.sh' } }));
  const sd = stateDirFor(P); rmSync(sd, { recursive: true, force: true }); mkdirSync(sd, { recursive: true }); stateDirs.push(sd);
  return { P, L, a2a: join(P, '.claude', 'agent', 'a2a') };
}
const poll = (pr, v) => writeFileSync(join(pr.P, '.claude', 'agent', 'stub-poll.json'), typeof v === 'string' ? v : JSON.stringify(v));
function start(pr) { const c = spawn(process.execPath, [join(pr.L, 'sphere-daemon.mjs'), 'start', '--project', pr.P, '--interval', '1'], { cwd: pr.P, stdio: 'ignore' }); kids.push(c); return c; }
const status = (pr) => { try { return JSON.parse(readFileSync(join(pr.a2a, 'intake', 'status.json'), 'utf-8')); } catch { return null; } };
const spooled = (pr) => { try { return readdirSync(join(pr.a2a, 'inbox')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort(); } catch { return []; } };
const msg = (n, extra = {}) => ({ id: hex(n), type: 'dm', from: PEER, to: SELF, body: JSON.stringify({ thread: { ts: 1798032457660 + (n % 2) }, text: `reply ${n}` }), timestamp: '2026-12-23T10:00:00.000Z', wrap_created_at: 1798032457 - n, ...extra });
const stop = async (c) => { c.kill('SIGKILL'); await sleep(100); };

await t('incident shape: five valid signed replies (unix-ms thread ts, equal ts, out of order, one replayed) are all spooled and counted', async () => {
  const pr = mkProject('incident');
  const five = [5, 3, 4, 1, 2].map((n) => msg(n));
  poll(pr, { messages: [...five, five[0]], complete: true });   // the first reply is offered twice (relay replay)
  const d = start(pr);
  const st = await until(() => { const s = status(pr); return s && s.last.received === 6 ? s : null; });
  assert.deepEqual(spooled(pr), [1, 2, 3, 4, 5].map(hex), 'none dropped, the replay deduped by id');
  assert.equal(st.last.valid, 5); assert.equal(st.last.duplicate, 1); assert.equal(st.last.rejected, 0); assert.equal(st.outcome, 'ok');
  await stop(d);
});

await t('rejected inputs (helper-side bad time, daemon-side bad outer time) are quarantined, counted, never spooled; the good message is admitted', async () => {
  const pr = mkProject('rejected');
  const hostile = `${'X'.repeat(400)}\n‮\x1b[31m`;
  poll(pr, {
    messages: [msg(1), msg(2, { wrap_created_at: '1798032457' }), msg(3, { wrap_created_at: 1.5 })], complete: true, rejected_total: 1,
    rejected: [{ id: hex(9), type: 'dm', reason: 'time_not_integer', from: PEER, body: hostile }],
  });
  const d = start(pr);
  const st = await until(() => { const s = status(pr); return s && s.last.received >= 4 ? s : null; });
  assert.equal(st.outcome, 'rejected', 'not an empty or ok success'); assert.equal(st.last.rejected, 3); assert.equal(st.last.valid, 1);
  assert.deepEqual(spooled(pr), [hex(1)], 'a rejected input never becomes an inbox record (no hook, no model)');
  const rdir = join(pr.a2a, 'intake', 'rejected'); const recs = readdirSync(rdir).map((f) => JSON.parse(readFileSync(join(rdir, f), 'utf-8')));
  assert.equal(recs.length, 3); for (const r of recs) { assert.ok(r.excerpt.length <= 80); assert.match(r.excerpt, /^[\x20-\x7e]*$/); }
  if (process.platform !== 'win32') for (const f of readdirSync(rdir)) assert.equal(statSync(join(rdir, f)).mode & 0o777, 0o600);
  await stop(d);
});

await t('partial relay answer: counted as incomplete, never an empty success; the message is still admitted', async () => {
  const pr = mkProject('partial');
  poll(pr, { messages: [msg(1)], complete: false, relays: [{ relay: 'wss://down', connected: false, eose: false }, { relay: 'wss://up', connected: true, eose: true }] });
  const d = start(pr);
  const st = await until(() => status(pr));
  assert.equal(st.outcome, 'incomplete'); assert.equal(st.complete, false); assert.equal(st.last.incomplete, 1); assert.equal(st.last.valid, 1);
  assert.deepEqual(spooled(pr), [hex(1)]);
  await stop(d);
});

await t('a failed poll (helper exits non-zero) is recorded as incomplete; an empty complete poll is `empty`; recovery backfills the gap', async () => {
  const pr = mkProject('gap');
  poll(pr, 'FAIL');
  const d = start(pr);
  const st1 = await until(() => status(pr));
  assert.equal(st1.outcome, 'incomplete'); assert.equal(st1.last.incomplete, 1); assert.equal(st1.last.received, 0);
  assert.equal(existsSync(join(stateDirFor(pr.P), 'poll-cursor.json')), false, 'cursor not advanced past a failed poll');
  poll(pr, { messages: [msg(7), msg(6)], complete: true });   // the relay still holds both: next poll delivers them
  await until(() => spooled(pr).length === 2);
  poll(pr, { messages: [], complete: true });
  const st2 = await until(() => { const s = status(pr); return s && s.outcome === 'empty' ? s : null; });
  assert.ok(st2.totals.valid >= 2 && st2.totals.incomplete >= 1 && st2.cycles >= 3);
  await stop(d);
});

if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); } console.log('\nall passed');
process.exit(0);
