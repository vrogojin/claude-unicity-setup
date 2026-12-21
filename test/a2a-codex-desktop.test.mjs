// a2a-codex-desktop.test.mjs — unit tests of the EXPERIMENTAL Codex Desktop harness (docs/codex-desktop-experimental.md): the adapter (never resend on an
// unknown outcome, per-thread gate, nonce lifecycle, release), the claim-receipt read path, the answer consumer, the harness hold / opt-in releases and the
// operator CLI (probe, mcp-config, arm-nonce, user-mcp-check, enable, status). Hermetic: fake `codex` binary, temp dirs.
//   node test/a2a-codex-desktop.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, chmodSync, realpathSync, readdirSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { CodexDesktopAdapter, markerFor } from '../lib/a2a-adapters/codex-desktop.mjs';
import { issueNonce, revokeNonce, isDesktopNonce } from '../lib/a2a-desktop-state.mjs';
import { desktopRead } from '../lib/a2a-desktop-receipt.mjs';
import { defaultLedger } from '../lib/a2a-desktop-ledger.mjs';
import { DesktopAnswerConsumer } from '../lib/a2a-desktop-answer.mjs';
import { DesktopHarness, desktopStatus, desktopDoctor, a2aServersInToml, validateDesktopHarnessConfig } from '../lib/a2a-desktop-harness.mjs';
import { tomlStr, shq, resolveDeliveryId, classifyReach } from '../lib/a2a-desktop-cli.mjs';
import { answerFileOf } from '../lib/a2a-bridge-lib.mjs';
import { callTool, loadDesktopPath } from '../lib/a2a-mcp.mjs';
await loadDesktopPath();   // the MCP server loads the Desktop claim path only when A2A_DESKTOP_STATE_DIR is set; in-process tests pass the dir explicitly

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-dpf-')));
const REPO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0; let passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n   ${String(e && e.stack || e).split('\n').slice(0, 6).join('\n   ')}`); } }
const hex = (s) => createHash('sha256').update(String(s)).digest('hex');
const SELF = hex('self'); const THREAD = '019c0000-0000-7000-8000-0000000000d1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// a fake bundled `codex`: logs every argv; `queue` succeeds unless FAKE_MODE=fail (queued, then exit 1)
const ARGV = join(TMP, 'argv.jsonl'); const CODEX = join(TMP, 'codex'); const MODE = join(TMP, 'mode');
writeFileSync(CODEX, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const a = process.argv.slice(2); if (a[0] === 'queue' && a[1] === '--help') { console.log('Usage: codex queue --thread <THREAD> --message <MESSAGE>'); process.exit(0); }   // the capability probe is not a queue call: not logged
appendFileSync(${JSON.stringify(ARGV)}, JSON.stringify(a) + '\\n');
let m = 'ok'; try { m = readFileSync(${JSON.stringify(MODE)}, 'utf-8').trim(); } catch {}
if (a[0] === '--version') { console.log('codex-cli ' + (m.startsWith('version:') ? m.slice(8) : '0.174.0-alpha.17')); process.exit(0); }
if (a[0] === 'queue') {
  if (m === 'fail') process.exit(1);
  if (m === 'noreceipt') process.exit(0);
  if (m === 'hang' || m === 'hang-ignore-term') { if (m === 'hang-ignore-term') process.on('SIGTERM', () => {}); appendFileSync(${JSON.stringify(ARGV)} + '.pid', String(process.pid) + '\\n'); setInterval(() => {}, 1000); }
  else if (m === 'flood') { const chunk = 'x'.repeat(65536); for (let i = 0; i < 64; i++) process.stdout.write(chunk); setInterval(() => {}, 1000); }
  else { console.log(JSON.stringify({ queuedSubmission: { id: 'q' + Date.now() } })); process.exit(0); }
} else process.exit(64);
`); chmodSync(CODEX, 0o755);
const calls = () => (existsSync(ARGV) ? readFileSync(ARGV, 'utf-8').split('\n').filter(Boolean).length : 0);
let seq = 0;
const mk = (extra = {}) => { const stateDir = join(TMP, `st${++seq}`); mkdirSync(stateDir, { recursive: true }); writeFileSync(ARGV, ''); writeFileSync(MODE, 'ok');
  return { stateDir, ad: new CodexDesktopAdapter({ transport: 'bundled-cli', observe: 'receipt', codexBin: CODEX, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.174.0-alpha.17'], ...extra }, {}) }; };
const sub = (ad, n) => ad.submit({ identity: SELF, delivery_ref: hex(`m${n}`), prompt_ref: 'p' });
const recFile = (stateDir, n) => join(stateDir, `cdx-${markerFor(SELF, hex(`m${n}`))}.json`);

console.log('codex-desktop prototype fixes (direct regression tests)');

await t('corrupt CURRENT delivery record (unparsable or wrong shape) -> ambiguous with zero CLI calls; reconcile unknown, never absent', async () => {
  for (const content of ['{not json', '{}', '[]', JSON.stringify({ state: 'weird', threadId: THREAD })]) {
    const { stateDir, ad } = mk(); writeFileSync(recFile(stateDir, 1), content);
    const r = await sub(ad, 1); assert.equal(r.accepted, false); assert.equal(r.ambiguous, true, content); assert.equal(calls(), 0, 'no codex call at all');
    assert.equal((await ad.reconcile({ identity: SELF, delivery_ref: hex('m1') })).result, 'unknown');
  }
});

await t('an invalid-shaped record of ANOTHER delivery on the thread blocks a new send (busy, fail closed)', async () => {
  const { stateDir, ad } = mk(); writeFileSync(join(stateDir, `cdx-${'a'.repeat(24)}.json`), '{}');
  const r = await sub(ad, 2); assert.equal(r.busy, true); assert.equal(calls(), 0);
});

await t('revoked Desktop nonce: a2a_read / a2a_reply / a2a_ack answer "no such message", even where a codex-session registration for the same thread exists (no record of the codex-session harness can match a Desktop nonce)', async () => {
  const { stateDir } = mk(); const project = join(TMP, `proj${seq}`); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  const id = hex('m3'); const { nonce, hash } = issueNonce(stateDir, { marker: 'b'.repeat(24), threadId: THREAD, id20: id.slice(0, 20) });
  assert.ok(isDesktopNonce(stateDir, nonce)); revokeNonce(stateDir, hash); assert.ok(!isDesktopNonce(stateDir, nonce));
  const store = { entryFor: () => ({ harness: 'codex', project, threadId: THREAD }), findByMsg: () => [], keyFor: () => 'k' };   // worst case: the codex-session authorizer recognises this thread (it keeps its own records: nothing matches)
  const meta = { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 't1' } };
  for (const name of ['a2a_read', 'a2a_reply', 'a2a_ack']) { const r = callTool(project, name, { id: id.slice(0, 20), nonce, text: 'x' }, meta, store, stateDir); assert.equal(r.ok, false, name); assert.match(r.error, /no such message/); }
  assert.ok(!existsSync(join(inboxRootFor(project), 'session-answers', `${id}.json`)), 'no answer recorded');
});

await t('release: revoke-then-tombstone; an interrupted release (either order) is finished by a re-run and a released marker is refused by a2a_read', async () => {
  const { stateDir, ad } = mk(); const r = await sub(ad, 4); assert.equal(r.accepted, true);
  const rec = JSON.parse(readFileSync(recFile(stateDir, 4), 'utf-8')); assert.equal(rec.state, 'accepted'); assert.ok(rec.nonceHash);
  // crash AFTER the revocation, BEFORE the tombstone: accepted + dead nonce; the re-run completes it
  revokeNonce(stateDir, rec.nonceHash); assert.equal(ad.clearAccepted({ identity: SELF, delivery_ref: hex('m4') }).cleared, true);
  assert.equal(JSON.parse(readFileSync(recFile(stateDir, 4), 'utf-8')).state, 'released');
  // a legacy-order leftover: released record but the nonce file still present -> re-run revokes it (idempotent), and the read is refused meanwhile
  const { stateDir: sd2, ad: ad2 } = mk(); await sub(ad2, 5); const r5 = JSON.parse(readFileSync(recFile(sd2, 5), 'utf-8'));
  writeFileSync(recFile(sd2, 5), JSON.stringify({ ...r5, state: 'released' }));
  const nf = readdirSync(sd2).find((n) => n.startsWith('cdx-nonce-')); assert.ok(nf, 'nonce still present');
  const nonceArg = (() => { const q = readFileSync(ARGV, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((a) => a[0] === 'queue'); return JSON.parse(/a2a_read (\{[^}]*\})/.exec(q[4])[1]); })();
  const rd = desktopRead({ project: TMP, stateDir: sd2, args: nonceArg, meta: { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 't' } }, ledger: { find: () => { throw new Error('must not get this far'); } } });
  assert.equal(rd.ok, false); assert.match(rd.error, /no such message/);
  assert.equal(ad2.clearAccepted({ identity: SELF, delivery_ref: hex('m5') }).cleared, true); assert.ok(!readdirSync(sd2).some((n) => n.startsWith('cdx-nonce-')), 'revoked on the re-run');
});

await t('replaced nonce: an ambiguous attempt keeps its nonce identity, and the next attempt (after clear-ambiguous) revokes it before issuing a new one', async () => {
  const { stateDir, ad } = mk(); writeFileSync(MODE, 'fail');
  const r1 = await sub(ad, 6); assert.equal(r1.ambiguous, true);
  const rec = JSON.parse(readFileSync(recFile(stateDir, 6), 'utf-8')); assert.equal(rec.state, 'ambiguous'); assert.ok(rec.nonceHash, 'nonce hash kept on the ambiguous record');
  const oldNonce = readdirSync(stateDir).filter((n) => n.startsWith('cdx-nonce-')); assert.equal(oldNonce.length, 1);
  assert.equal(ad.clearAmbiguous({ identity: SELF, delivery_ref: hex('m6') }).cleared, true);
  assert.equal(JSON.parse(readFileSync(recFile(stateDir, 6), 'utf-8')).nonceHash, rec.nonceHash, 'kept across the operator clear');
  writeFileSync(MODE, 'ok'); const r2 = await sub(ad, 6); assert.equal(r2.accepted, true);
  const now = readdirSync(stateDir).filter((n) => n.startsWith('cdx-nonce-')); assert.equal(now.length, 1); assert.notEqual(now[0], oldNonce[0], 'the old nonce was revoked');
});

await t('causal parents: a HELD parent is pending (never delivered), a claimed one is delivered, an unreadable state dir is pending (fail closed)', async () => {
  const project = join(TMP, 'pl'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); const ib = new Inbox(inboxRootFor(project));
  const pid = hex('parent'); ib.put({ id: pid, type: 'dm', from: hex('peer'), to: SELF, body: '{}' }); ib.stage(pid, 'classified'); ib.stage(pid, 'queued', { verdict: { wake: true, kind: 'a2a.message' } }); ib.stage(pid, 'dispatched');
  const sd = join(TMP, 'pl-state'); mkdirSync(sd); const mk24 = 'c'.repeat(24);
  writeFileSync(join(sd, `cdx-${mk24}.json`), JSON.stringify({ state: 'accepted', threadId: THREAD, dref: pid }));
  writeFileSync(join(sd, `cdx-held-${mk24}.json`), JSON.stringify({ v: 1, marker: mk24, threadId: THREAD, turnId: 't' }));
  const L = defaultLedger(project);
  assert.equal(L.parentState('tid', pid, sd), 'pending', 'held parent is not delivered');
  assert.equal(L.parentState('tid', pid, join(TMP, 'no-such-dir')), 'pending', 'unreadable dir fails closed');
  writeFileSync(join(sd, `cdx-receipt-${mk24}.json`), JSON.stringify({ v: 1, marker: mk24, threadId: THREAD, turnId: 't', mid: pid }));
  assert.equal(L.parentState('tid', pid, sd), 'pending', 'a receipt without the delivered-ledger entry is not delivery');
  writeFileSync(join(sd, `cdx-mid-${pid}.json`), JSON.stringify({ v: 1, mid: pid, marker: mk24, at: new Date().toISOString() }));
  assert.equal(L.parentState('tid', pid, sd), 'delivered', 'claimed (delivered entry written) parent is delivered');
});

await t('tombstone write failure: the answer wait still ends as timeout (ledger ambiguous), nothing thrown', async () => {
  const project = join(TMP, 'tw'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const c = new DesktopAnswerConsumer({ pollMs: 20 }, { project, stateDir: join(TMP, 'tw-state'), threadId: THREAD, markerOf: () => 'a'.repeat(24) });
  const ad = dirname(answerFileOf(project, hex('tw1'))); mkdirSync(dirname(ad), { recursive: true }); rmSync(ad, { recursive: true, force: true }); writeFileSync(ad, 'not a directory');   // the tombstone cannot be written (ENOTDIR)
  const r = await c.awaitAnswer({ msgId: hex('tw1'), timeoutMs: 150 }); assert.equal(r.status, 'timeout');
});

await t('harness opt-in releaseOnWindowEnd: a window that ends with NO claim releases the delivery (nonce revoked, tombstone); a claimed one is left alone', async () => {
  const project = join(TMP, 'hr'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const stateDir = join(TMP, 'hr-state'); mkdirSync(stateDir); writeFileSync(ARGV, ''); writeFileSync(MODE, 'ok');
  const h = new DesktopHarness({ transport: 'bundled-cli', observe: 'receipt', codexBin: CODEX, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.174.0-alpha.17'], pollMs: 20, releaseOnWindowEnd: true }, { project, selfHex: SELF });   // opt-in
  const id1 = hex('hr1'); assert.equal((await h.runTurn({ msgId: id1 })).status, 'pending');
  assert.equal((await h.awaitAnswer({ msgId: id1, timeoutMs: 150 })).status, 'timeout');
  const m1 = markerFor(SELF, id1); assert.equal(JSON.parse(readFileSync(join(stateDir, `cdx-${m1}.json`), 'utf-8')).state, 'released');
  assert.ok(!readdirSync(stateDir).some((n) => n.startsWith('cdx-nonce-')), 'nonce revoked');
  const id2 = hex('hr2'); assert.equal((await h.runTurn({ msgId: id2 })).status, 'pending', 'the gate is free again');
  const m2 = markerFor(SELF, id2); writeFileSync(join(stateDir, `cdx-receipt-${m2}.json`), JSON.stringify({ v: 1, marker: m2, threadId: THREAD, turnId: 't9', mid: id2 })); writeFileSync(join(stateDir, `cdx-mid-${id2}.json`), JSON.stringify({ v: 1, mid: id2, marker: m2, at: new Date().toISOString() }));
  assert.equal((await h.awaitAnswer({ msgId: id2, timeoutMs: 150 })).status, 'timeout');
  assert.equal(JSON.parse(readFileSync(join(stateDir, `cdx-${m2}.json`), 'utf-8')).state, 'accepted', 'claimed delivery is not released');
  h.close();
});

await t('harness DEFAULT hold: window end with no claim -> held marker, nonce live, record accepted, wait continues; a late claim proceeds to the answer protocol; an operator release ends the wait as timeout', async () => {
  const project = join(TMP, 'hold'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const stateDir = join(TMP, 'hold-state'); mkdirSync(stateDir); writeFileSync(MODE, 'ok');
  const h = new DesktopHarness({ transport: 'bundled-cli', observe: 'receipt', codexBin: CODEX, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.174.0-alpha.17'], pollMs: 20, answerTimeoutSec: 1 }, { project, selfHex: SELF });
  const a = hex('hold1'); await h.runTurn({ msgId: a }); const ma = markerFor(SELF, a);
  let done = null; h.awaitAnswer({ msgId: a, timeoutMs: 150 }).then((r) => { done = r; });
  await sleep(400);
  assert.equal(done, null, 'still waiting after the window'); assert.ok(existsSync(join(stateDir, `cdx-windowend-${ma}.json`)), 'held marker');
  assert.equal(JSON.parse(readFileSync(join(stateDir, `cdx-${ma}.json`), 'utf-8')).state, 'accepted'); assert.ok(readdirSync(stateDir).some((n) => n.startsWith('cdx-nonce-')), 'nonce live');
  assert.equal(desktopStatus(stateDir).held[0].id, a);
  writeFileSync(join(stateDir, `cdx-receipt-${ma}.json`), JSON.stringify({ v: 1, marker: ma, threadId: THREAD, turnId: 't', mid: a })); writeFileSync(join(stateDir, `cdx-mid-${a}.json`), JSON.stringify({ v: 1, mid: a, marker: ma, at: new Date().toISOString() }));
  for (let i = 0; i < 60 && !done; i++) await sleep(50);
  assert.ok(done, 'a late claim moves on to the answer protocol'); assert.equal(done.status, 'timeout', 'no answer within the window after the claim');
  const b = hex('hold2'); await h.runTurn({ msgId: b }).catch(() => {}); // busy behind? the first one is claimed now: the gate is free
  let done2 = null; h.awaitAnswer({ msgId: b, timeoutMs: 100 }).then((r) => { done2 = r; }); await sleep(300); assert.equal(done2, null);
  assert.equal(h.adapter.clearAccepted({ identity: SELF, delivery_ref: b }).cleared, true);
  for (let i = 0; i < 40 && !done2; i++) await sleep(50);
  assert.equal(done2?.status, 'timeout', 'operator release ends the held wait (ledger ambiguous)'); h.close();
});

await t('harness shutdown releases every outstanding UNCLAIMED delivery (idempotent), leaves claimed ones, and can be switched off', async () => {
  const project = join(TMP, 'sd'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const mkH = (extra = {}) => { const stateDir = join(TMP, `sd-state${++seq}`); mkdirSync(stateDir); writeFileSync(MODE, 'ok'); return { stateDir, h: new DesktopHarness({ transport: 'bundled-cli', observe: 'receipt', codexBin: CODEX, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.174.0-alpha.17'], ...extra }, { project, selfHex: SELF }) }; };
  const stateOf = (sd, id) => JSON.parse(readFileSync(join(sd, `cdx-${markerFor(SELF, id)}.json`), 'utf-8')).state;
  { const { stateDir, h } = mkH(); const a = hex('sd0'); await h.runTurn({ msgId: a }); h.close({ reason: 'signal' }); assert.equal(stateOf(stateDir, a), 'accepted', 'DEFAULT: an operator shutdown releases nothing (ambiguous stays held)'); }
  { const { stateDir, h } = mkH({ releaseOnShutdown: true }); const a = hex('sd1'); assert.equal((await h.runTurn({ msgId: a })).status, 'pending');
    h.close(); assert.equal(stateOf(stateDir, a), 'accepted', 'a close without a signal (lease lost, teardown) releases nothing');
    h.close({ reason: 'signal' }); assert.equal(stateOf(stateDir, a), 'released'); assert.ok(!readdirSync(stateDir).some((n) => n.startsWith('cdx-nonce-')));
    assert.equal(h.releaseOutstanding(), 1, 'a second release on a released record still converges (idempotent)'); assert.equal(stateOf(stateDir, a), 'released'); }
  { const { stateDir, h } = mkH({ releaseOnShutdown: true }); const b = hex('sd2'); await h.runTurn({ msgId: b }); const m = markerFor(SELF, b);
    writeFileSync(join(stateDir, `cdx-receipt-${m}.json`), JSON.stringify({ v: 1, marker: m, threadId: THREAD, turnId: 't', mid: b })); writeFileSync(join(stateDir, `cdx-mid-${b}.json`), JSON.stringify({ v: 1, mid: b, marker: m, at: new Date().toISOString() }));
    h.close({ reason: 'signal' }); assert.equal(stateOf(stateDir, b), 'accepted', 'a claimed delivery is not released'); }
  { const { stateDir, h } = mkH({ releaseOnShutdown: false }); const c = hex('sd3'); await h.runTurn({ msgId: c }); h.close({ reason: 'signal' }); assert.equal(stateOf(stateDir, c), 'accepted', 'explicit false keeps the pointer alive'); }
});

await t('probe jq checks: absent jq -> FAIL with the install text while every other check still runs; CRLF-unless-b jq passes via -b; a jq without -b fails (the shim line is never FAIL off Windows)', async () => {
  const { spawnSync, execFileSync } = await import('node:child_process');
  const realJq = (() => { try { return execFileSync('bash', ['-c', 'command -v jq'], { encoding: 'utf-8' }).trim(); } catch { return ''; } })();
  const probe = (PATH) => spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'probe', '--codex-bin', CODEX], { encoding: 'utf-8', env: { ...process.env, PATH } });
  // no jq at all: only bash and the few tools the probe's bash lines use
  const nojq = join(TMP, 'nojq'); mkdirSync(nojq);
  for (const tool of ['bash', 'od', 'tr', 'printf', 'env', 'sed', 'cat']) { try { const w = execFileSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf-8' }).trim(); if (w.startsWith('/')) execFileSync('ln', ['-s', w, join(nojq, tool)]); } catch {} }
  let r = probe(nojq);
  assert.notEqual(r.status, 0); assert.match(r.stdout, /^FAIL jq: jq present: no .*winget install --id jqlang\.jq -e/m); assert.match(r.stdout, /^(PASS|INFO) jq shim: /m, 'off Windows the shim line is never FAIL');
  for (const line of ['node', 'line endings', 'bash', 'codex --version']) assert.match(r.stdout, new RegExp(`^(PASS|FAIL|INFO) ${line}`, 'm'), `still reports ${line}`);
  assert.match(r.stdout, /^PASS checkout: /m, 'every ported module imports');
  if (!realJq) return;
  const crlf = join(TMP, 'jq-crlf'); const old = join(TMP, 'jq-old'); mkdirSync(crlf); mkdirSync(old);
  writeFileSync(join(crlf, 'jq'), `#!/bin/bash\nif [ "\${1:-}" = -b ]; then shift; exec "${realJq}" "$@"; fi\n"${realJq}" "$@" | sed 's/$/\\r/'; exit \${PIPESTATUS[0]}\n`, { mode: 0o755 });
  writeFileSync(join(old, 'jq'), `#!/bin/bash\nfor a in "$@"; do [ "$a" = -b ] && { echo "jq: Unknown option: -b" >&2; exit 2; }; done\n[ "\${1:-}" = --version ] && { echo jq-1.6; exit 0; }\n"${realJq}" "$@" | sed 's/$/\\r/'; exit \${PIPESTATUS[0]}\n`, { mode: 0o755 });
  r = probe(`${crlf}:${process.env.PATH}`);
  assert.match(r.stdout, /^PASS jq: jq present: yes; version: .*; emits CRLF without -b: yes; with -b: no$/m); assert.match(r.stdout, /^INFO bash\+jq \(no shim\): raw jq output does NOT compare equal/m);
  r = probe(`${old}:${process.env.PATH}`);
  assert.match(r.stdout, /^FAIL jq: jq present: yes; version: jq-1\.6; emits CRLF without -b: yes; with -b: n\/a \(-b rejected: jq older than 1\.7\)\. install the official jq 1\.7 or newer/m);
});

await t('mcp-config writes the PROJECT-LOCAL block (DIR/.codex/config.toml, create-only, needs a .git project root, state dir pinned); --target global is a marked fallback', async () => {
  const { spawnSync } = await import('node:child_process');
  const project = join(TMP, 'mcpp'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const ws = join(TMP, "desk ws o'neil"); mkdirSync(ws); const sd = join(TMP, 'mcp-state'); mkdirSync(sd);
  const run = (...a) => spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'mcp-config', '--project', project, ...a], { encoding: 'utf-8' });
  let r = run('--workspace', ws, '--state-dir', sd, '--write'); assert.notEqual(r.status, 0); assert.match(r.stderr, /no \.git/);
  mkdirSync(join(ws, '.git'));
  r = run('--state-dir', sd); assert.notEqual(r.status, 0); assert.match(r.stderr, /--workspace/);
  r = run('--workspace', ws, '--state-dir', sd, '--write'); assert.equal(r.status, 0, r.stderr);
  const f = join(ws, '.codex', 'config.toml'); const toml = readFileSync(f, 'utf-8');
  assert.match(toml, /^\[mcp_servers\.a2a\]$/m); assert.match(toml, /default_tools_approval_mode = "approve"/); assert.ok(toml.includes(JSON.stringify(sd)), 'state dir pinned'); assert.ok(toml.includes(JSON.stringify(project)));
  r = run('--workspace', ws, '--state-dir', sd, '--write'); assert.notEqual(r.status, 0, 'never overwrites'); assert.match(r.stderr, /already exists/);
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify({ codexDesktop: { stateDir: join(TMP, 'other-state') } }));
  r = run('--workspace', ws, '--state-dir', sd); assert.notEqual(r.status, 0); assert.match(r.stderr, /differs from codexDesktop\.stateDir/);
  r = run('--target', 'global'); assert.equal(r.status, 0); assert.match(r.stdout, /FALLBACK/); assert.match(r.stdout, /STOP and flag/);
});

await t('hold never ends by itself (timer chunks re-arm, no cancelled/ambiguous); after a late claim the FULL answer window applies even when the worker handed in a short remaining window', async () => {
  const project = join(TMP, 'hold2'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const stateDir = join(TMP, 'hold2-state'); mkdirSync(stateDir); writeFileSync(MODE, 'ok');
  const h = new DesktopHarness({ transport: 'bundled-cli', observe: 'receipt', codexBin: CODEX, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.174.0-alpha.17'], pollMs: 20, answerTimeoutSec: 2 }, { project, selfHex: SELF });
  h.holdChunkMs = 40;   // many timer chunks within the test
  const a = hex('hc1'); await h.runTurn({ msgId: a }); const ma = markerFor(SELF, a);
  let done = null; h.awaitAnswer({ msgId: a, timeoutMs: 50 }).then((r) => { done = r; });   // a recovery wait: only 50 ms "left"
  await sleep(600); assert.equal(done, null, 'still held after ~15 timer chunks (never cancelled, never ambiguous by itself)');
  const tClaim = Date.now();
  writeFileSync(join(stateDir, `cdx-receipt-${ma}.json`), JSON.stringify({ v: 1, marker: ma, threadId: THREAD, turnId: 't', mid: a })); writeFileSync(join(stateDir, `cdx-mid-${a}.json`), JSON.stringify({ v: 1, mid: a, marker: ma, at: new Date().toISOString() }));
  for (let i = 0; i < 120 && !done; i++) await sleep(50);
  assert.ok(done); assert.equal(done.status, 'timeout');
  assert.ok(Date.now() - tClaim >= 1500, `the claimed delivery got the full 2 s window, not the 50 ms remainder (${Date.now() - tClaim} ms)`);
  h.close();
});

await t('arm nonce: a2a_read with it takes the DESKTOP path (refusal without the id in quotes) which proves A2A_DESKTOP_STATE_DIR; the dummy nonce takes the generic path; --clear revokes it', async () => {
  const { spawnSync } = await import('node:child_process');
  const project = join(TMP, 'arm'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  const stateDir = join(TMP, 'arm-state'); mkdirSync(stateDir);
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify({ harness: 'codex-desktop', codexDesktop: { stateDir, bindings: { [SELF]: THREAD } } }));
  const run = (...x) => spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'arm-nonce', '--project', project, ...x], { encoding: 'utf-8' });
  const r = run('--server-name', 'a2a_proto_test'); assert.equal(r.status, 0, r.stderr);
  const nonce = /"nonce":"([0-9a-f]{24})"/.exec(r.stdout)[1]; assert.match(r.stdout, /MCP server a2a_proto_test/); assert.match(r.stdout, /^expected \(exactly\): no such message for this session$/m);
  const meta = { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 'arm-turn' } };
  const store = { entryFor: () => null };
  const d = callTool(project, 'a2a_read', { id: '00000000000000000000', nonce }, meta, store, stateDir); assert.equal(d.ok, false); assert.equal(d.error, 'no such message for this session');
  const g = callTool(project, 'a2a_read', { id: '00000000000000000000', nonce: 'x' }, meta, store, stateDir); assert.equal(g.ok, false); assert.equal(g.error, 'no such message "00000000000000000000" for this session');
  const g2 = callTool(project, 'a2a_read', { id: '00000000000000000000', nonce }, meta, store, null); assert.equal(g2.error, 'no such message "00000000000000000000" for this session', 'without A2A_DESKTOP_STATE_DIR the arm nonce takes the generic path');
  // the REAL stdio server started WITHOUT A2A_DESKTOP_STATE_DIR never takes the Desktop path, even for a live Desktop nonce
  const env = { ...process.env, A2A_BRIDGE_DIR: join(TMP, 'arm-bridge') }; delete env.A2A_DESKTOP_STATE_DIR;
  const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a2a_read', arguments: { id: '00000000000000000000', nonce }, _meta: meta } }) + '\n';
  const srv = spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-mcp.mjs'), '--project', project], { encoding: 'utf-8', env, input: line, timeout: 20000 });
  const resp = JSON.parse(srv.stdout.split('\n').find((l) => l.includes('"id":1')));
  assert.equal(resp.result.isError, true); assert.match(resp.result.content[0].text, /no such message "00000000000000000000"/, 'generic (codex-session) refusal, not the Desktop one');
  const srv2 = spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-mcp.mjs'), '--project', project], { encoding: 'utf-8', env: { ...env, A2A_DESKTOP_STATE_DIR: stateDir }, input: line, timeout: 20000 });
  assert.match(JSON.parse(srv2.stdout.split('\n').find((l) => l.includes('"id":1'))).result.content[0].text, /^no such message for this session/, 'with the env the same call takes the Desktop path');
  assert.notEqual(run().status, 0, 'a second arm nonce needs --clear first');
  assert.equal(run('--clear').status, 0); assert.ok(!readdirSync(stateDir).some((n) => n.startsWith('cdx-nonce-')), 'revoked');
  assert.ok(!readdirSync(stateDir).some((n) => n.startsWith('cdx-receipt-')), 'the arm check writes no receipt');
});

await t('TOML strings: DEL is escaped, lone surrogates refused; mcp-config refuses a symlinked .codex', async () => {
  const { spawnSync, execFileSync } = await import('node:child_process');
  assert.equal(tomlStr('a\x7fb'), '"a\\u007Fb"'); assert.throws(() => tomlStr('a\ud800b')); assert.equal(tomlStr('😀'), '"😀"');
  const project = join(TMP, 'mcpl'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const ws = join(TMP, 'mcpl-ws'); mkdirSync(join(ws, '.git'), { recursive: true }); const target = join(TMP, 'elsewhere'); mkdirSync(target); execFileSync('ln', ['-s', target, join(ws, '.codex')]);
  const r = spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'mcp-config', '--project', project, '--workspace', ws, '--state-dir', join(TMP, 'x-state'), '--write'], { encoding: 'utf-8' });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /symlink/); assert.ok(!existsSync(join(target, 'config.toml')));
});

await t('the pointer names the project-local MCP server when mcpServerName is set (generic wording otherwise); mcpServerName is validated', async () => {
  const project = join(TMP, 'ptr'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const mkh = (extra) => { const stateDir = join(TMP, `ptr-state${++seq}`); mkdirSync(stateDir); writeFileSync(ARGV, ''); writeFileSync(MODE, 'ok'); return new DesktopHarness({ transport: 'bundled-cli', observe: 'receipt', codexBin: CODEX, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.174.0-alpha.17'], ...extra }, { project, selfHex: SELF }); };
  const lastMsg = () => { const q = readFileSync(ARGV, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x[0] === 'queue').pop(); return q[4]; };
  await mkh({ mcpServerName: 'a2a_proto_1234abcd' }).runTurn({ msgId: hex('ptr1') });
  assert.match(lastMsg(), /Read it with the MCP server a2a_proto_1234abcd tool a2a_read \{"id":"[0-9a-f]{20}","nonce":"[0-9a-f]{24}"\}/);
  await mkh({}).runTurn({ msgId: hex('ptr2') }); assert.match(lastMsg(), /Read it with the a2a MCP tool a2a_read \{/);
  const base = { transport: 'bundled-cli', observe: 'receipt', codexBin: CODEX, stateDir: TMP, bindings: { [SELF]: THREAD } };
  for (const bad of ['', 'a b', 'x'.repeat(41), 'a;b']) assert.ok(validateDesktopHarnessConfig({ ...base, mcpServerName: bad }).some((e) => /mcpServerName/.test(e)), JSON.stringify(bad));
  assert.ok(!validateDesktopHarnessConfig({ ...base, mcpServerName: 'a2a_proto_1234abcd' }).some((e) => /mcpServerName/.test(e)));
});

await t('close() during a hold: the wait ends as cancelled, nothing is released (record accepted, nonce live) and the id stays outstanding', async () => {
  const project = join(TMP, 'hclose'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const stateDir = join(TMP, 'hclose-state'); mkdirSync(stateDir); writeFileSync(MODE, 'ok');
  const h = new DesktopHarness({ transport: 'bundled-cli', observe: 'receipt', codexBin: CODEX, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.174.0-alpha.17'], pollMs: 20 }, { project, selfHex: SELF });
  const a = hex('hc-close'); await h.runTurn({ msgId: a }); let done = null; h.awaitAnswer({ msgId: a, timeoutMs: 50 }).then((r) => { done = r; });
  await sleep(200); assert.equal(done, null); h.close({ reason: 'signal' }); for (let i = 0; i < 20 && !done; i++) await sleep(20);
  assert.equal(done?.status, 'cancelled'); assert.equal(JSON.parse(readFileSync(join(stateDir, `cdx-${markerFor(SELF, a)}.json`), 'utf-8')).state, 'accepted');
  assert.ok(readdirSync(stateDir).some((n) => n.startsWith('cdx-nonce-')), 'nonce live'); assert.ok(h.outstanding.has(a));
});

await t('arm-nonce refuses when a ledger record id starts with the arm id; --clear revokes even without a tracking hash; empty --server-name refused', async () => {
  const { spawnSync } = await import('node:child_process');
  const project = join(TMP, 'arm2'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  const stateDir = join(TMP, 'arm2-state'); mkdirSync(stateDir);
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify({ harness: 'codex-desktop', codexDesktop: { stateDir, bindings: { [SELF]: THREAD } } }));
  const run = (...x) => spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'arm-nonce', '--project', project, ...x], { encoding: 'utf-8' });
  let r = run('--server-name', ''); assert.notEqual(r.status, 0); assert.match(r.stderr, /empty is refused/);
  r = run(); assert.equal(r.status, 0, r.stderr);
  writeFileSync(join(stateDir, 'desktop-arm-nonce.json'), '{"v":1}');   // tracking file damaged: no hash
  r = run('--clear'); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /revoked \(1\)/); assert.ok(!readdirSync(stateDir).some((n) => n.startsWith('cdx-nonce-')));
  const ib = new Inbox(inboxRootFor(project)); const real = '00000000000000000000' + hex('real').slice(0, 44);
  ib.put({ id: real, type: 'dm', from: hex('peer'), to: SELF, body: '{}' });
  r = run(); assert.notEqual(r.status, 0); assert.match(r.stderr, /could match it/); assert.ok(!readdirSync(stateDir).some((n) => n.startsWith('cdx-nonce-')), 'no nonce issued');
});

await t('a2a* MCP servers in a user config are found in every TOML form; user-mcp-check exits 1 then', async () => {
  const { spawnSync } = await import('node:child_process');
  const toml = '[mcp_servers.a2a]\n[mcp_servers."a2a x"]\n[mcp_servers.\'a2a_lit\']\nmcp_servers.a2a_dot = { command = "n" }\n[mcp_servers]\na2a_inline = { command = "x" }\nother = {}\n[profiles.p]\na2a_not = 1\n[mcp_servers.serena]\n';
  assert.deepEqual(a2aServersInToml(toml).sort(), ['a2a', 'a2a x', 'a2a_dot', 'a2a_inline', 'a2a_lit']);
  assert.deepEqual(a2aServersInToml('[mcp_servers.serena]\ncommand = "x"\n'), []);
  assert.deepEqual(a2aServersInToml('mcp_servers = { a2a = { command = "n" }, other = { command = "x" } }\n').sort(), ['a2a'], 'top-level inline table');
  assert.deepEqual(a2aServersInToml('[profiles.work.mcp_servers.a2a_p]\ncommand = "n"\n'), ['a2a_p'], 'profile-scoped table');
  assert.deepEqual(a2aServersInToml('[mcp_servers.myname]\ncommand = "node"\nargs = ["C:/x/lib/a2a-mcp.mjs", "--project", "p"]\n[mcp_servers.serena]\nargs = ["s"]\n'), ['myname'], 'any server that runs a2a-mcp.mjs');
  assert.deepEqual(a2aServersInToml('[mcp_servers]\nzz = { command = "node", args = ["/lib/a2a-mcp.mjs"] }\n'), ['zz'], 'inline entry running a2a-mcp.mjs');
  const ch = join(TMP, 'codexhome'); mkdirSync(ch); writeFileSync(join(ch, 'config.toml'), '[mcp_servers]\na2a = { command = "node" }\n');
  let r = spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'user-mcp-check'], { encoding: 'utf-8', env: { ...process.env, CODEX_HOME: ch } });
  assert.equal(r.status, 1); assert.match(r.stdout, /STOP: .* a2a/);
  writeFileSync(join(ch, 'config.toml'), '[mcp_servers.serena]\n');
  r = spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'user-mcp-check'], { encoding: 'utf-8', env: { ...process.env, CODEX_HOME: ch } }); assert.equal(r.status, 0);
  const ch2 = join(TMP, 'codexhome-dir'); mkdirSync(join(ch2, 'config.toml'), { recursive: true });   // unreadable as a file (EISDIR)
  r = spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'user-mcp-check'], { encoding: 'utf-8', env: { ...process.env, CODEX_HOME: ch2 } });
  assert.equal(r.status, 2, 'fail closed'); assert.match(r.stdout, /STOP: cannot read/);
  r = spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'user-mcp-check'], { encoding: 'utf-8', env: { ...process.env, CODEX_HOME: join(TMP, 'no-codex-home') } }); assert.equal(r.status, 0, 'no config file at all is fine');
});

await t('enable records --mcp-server-name (and refuses a bad one); a2a-wake.sh forwards it', async () => {
  const { spawnSync } = await import('node:child_process');
  const project = join(TMP, 'en'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  const run = (...x) => spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'enable', '--project', project, '--thread-id', THREAD, '--codex-bin', CODEX, '--state-dir', join(TMP, 'en-state'), ...x], { encoding: 'utf-8' });
  let r = run('--mcp-server-name', 'bad name'); assert.notEqual(r.status, 0); assert.match(r.stderr, /mcpServerName/);
  r = run('--mcp-server-name', 'a2a_proto_abcd1234'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /node '[^']*lib[\\/]a2a-desktop-cli\.mjs' arm-nonce --project '[^']+' --server-name a2a_proto_abcd1234/, 'the full CLI path and the project, single-quoted for Git Bash');
  assert.equal(shq("C:\\Users\\o'b x\\p"), `'C:\\Users\\o'\\''b x\\p'`, 'backslashes, spaces and quotes survive');
  assert.doesNotMatch(r.stdout, /--write/, 'the create-only mcp-config step is not repeated'); assert.match(r.stdout, /step 3a/); assert.doesNotMatch(r.stdout, /restart Desktop/);
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(project, '.claude/agent/a2a-wake.json'), 'utf-8')), codexDesktop: { ...JSON.parse(readFileSync(join(project, '.claude/agent/a2a-wake.json'), 'utf-8')).codexDesktop, holdRetryMs: 1, maxReissues: 2 } }));
  const pr = spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'probe', '--project', project, '--codex-bin', CODEX], { encoding: 'utf-8' });
  assert.equal((pr.stdout.match(/^INFO obsolete config keys: codexDesktop\.holdRetryMs, codexDesktop\.maxReissues are ignored/mg) || []).length, 1, 'the probe warns once about ignored keys');
  assert.equal(JSON.parse(readFileSync(join(project, '.claude/agent/a2a-wake.json'), 'utf-8')).codexDesktop.mcpServerName, 'a2a_proto_abcd1234');
  r = run(); assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(readFileSync(join(project, '.claude/agent/a2a-wake.json'), 'utf-8')).codexDesktop.mcpServerName, 'a2a_proto_abcd1234', 're-running enable without the flag keeps the saved name');
  assert.match(readFileSync(join(REPO_DIR, 'claude_conf/hooks/a2a-wake.sh'), 'utf-8'), /--mcp-server-name\) MSN="\$2"/);
});

await t('operator helpers: TOML strings round-trip any path, unique id prefixes resolve, status separates submitting from ambiguous with full ids', async () => {
  for (const p of ["C:\\Users\\o'brien\\a2a", 'C:\\a "b"\\c', '/home/x/y']) assert.equal(JSON.parse(tomlStr(p)), p);
  const { stateDir, ad } = mk(); await sub(ad, 7); await sub(ad, 8);   // the second is busy (serial gate): only one record
  assert.equal(resolveDeliveryId(stateDir, hex('m7').slice(0, 10)).id, hex('m7')); assert.match(resolveDeliveryId(stateDir, 'abc').error, /at least 8/); assert.match(resolveDeliveryId(stateDir, '00000000').error, /no delivery/);
  writeFileSync(join(stateDir, `cdx-${'d'.repeat(24)}.json`), JSON.stringify({ state: 'intent', threadId: THREAD, dref: hex('m9'), updatedAt: new Date().toISOString() }));
  writeFileSync(join(stateDir, `cdx-${'e'.repeat(24)}.json`), JSON.stringify({ state: 'ambiguous', threadId: THREAD, dref: hex('m10') }));
  const st = desktopStatus(stateDir); assert.deepEqual(st.submitting.map((u) => u.id), [hex('m9')]); assert.deepEqual(st.ambiguous.map((u) => u.id), [hex('m10')]); assert.equal(st.unclaimed[0].id, hex('m7'));
});

await t('probe reach classification: PASS only for a rejection naming the random uuid; accepted, config/connection errors and unnamed messages are not PASS', async () => {
  const u = '3f2b0c1e-0000-4000-8000-000000000abc';
  assert.equal(classifyReach({ code: 1, out: `Error: thread not found: ${u}` }, u)[0], 'PASS');
  assert.equal(classifyReach({ code: 1, out: 'Error: configuration file not found' }, u)[0], 'INFO');
  assert.equal(classifyReach({ code: 1, out: 'thread not found' }, u)[0], 'INFO', 'must name the generated uuid');
  assert.equal(classifyReach({ code: 0, out: '{"queuedSubmission":{"id":"x"}}' }, u)[0], 'FAIL');
  assert.equal(classifyReach({ code: 1, out: 'proxy: (os error 10050)' }, u)[0], 'FAIL');
  assert.equal(classifyReach({ code: null, err: 'ETIMEDOUT', out: '' }, u)[0], 'FAIL');
  for (const out of [`no app server is running; thread ${u} not found`, `Codex Desktop is not running (thread ${u} not found)`, `unknown thread ${u} (local fallback store)`, `thread ${u} not found in local rollout store`, `offline: thread ${u} not found`]) assert.equal(classifyReach({ code: 1, out }, u)[0], 'FAIL', out);
  for (const out of [`failed to connect to app server for thread ${u}: control socket not found`, `thread ${u}: No such file or directory (os error 2)`, `started embedded server. error: thread ${u} not found`, `Error: thread not found: ${u} | stderr: connection refused`]) assert.equal(classifyReach({ code: 1, out }, u)[0], 'FAIL', out);
  assert.match(classifyReach({ code: 1, out: `Error: thread not found: ${u}` }, u)[1], /does not prove it is DESKTOP/);
});

await sleep(10);
await t('doctor view: a clean state dir is healthy; an unreadable one is degraded; an a2a server in the user Codex config is a note', async () => {
  const { stateDir } = mk(); const home = join(TMP, 'doc-home'); mkdirSync(join(home, '.codex'), { recursive: true });
  let d = desktopDoctor({ stateDir }, { HOME: home }); assert.deepEqual(d.degraded, []); assert.deepEqual(d.notes, []); assert.equal(d.report.unclaimed, 0);
  writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.a2a]\ncommand = "node"\n');
  d = desktopDoctor({ stateDir }, { HOME: home }); assert.equal(d.notes[0].code, 'codex_user_config_a2a_server');
  const bad = join(TMP, 'doc-bad'); writeFileSync(bad, 'x');
  d = desktopDoctor({ stateDir: bad }, { HOME: join(TMP, 'none') }); assert.ok(d.degraded.some((x) => x.code === 'codex_desktop_state_unreadable'));
});

await t('bundled CLI: non-zero exit / timeout / output flood after spawn are AMBIGUOUS, reconcile stays unknown (never absent), nothing is resent', async () => {
  for (const [mode, extra, why] of [['fail', {}, /exit_1/], ['hang', { cliTimeoutMs: 300, killGraceMs: 100 }, /timeout/], ['flood', { cliMaxOutputBytes: 1000, killGraceMs: 100 }, /output_cap/]]) {
    const { ad } = mk(extra); writeFileSync(MODE, mode); const t0 = Date.now();
    const r = await sub(ad, 1); assert.equal(r.accepted, false, mode); assert.equal(r.ambiguous, true, mode); assert.match(r.error, why); assert.ok(Date.now() - t0 < 5000, `${mode} bounded`);
    assert.equal((await ad.reconcile({ identity: SELF, delivery_ref: hex('m1') })).result, 'unknown', `${mode}: never absent`);
    writeFileSync(MODE, 'ok'); const n = calls(); const again = await sub(ad, 1); assert.equal(again.ambiguous, true); assert.equal(calls(), n, `${mode}: never resent`);
  }
});

await t('bundled CLI: a child that ignores the first kill is force-killed after the grace (timeout path)', async () => {
  const { ad } = mk({ cliTimeoutMs: 400, killGraceMs: 200 }); writeFileSync(MODE, 'hang-ignore-term'); try { rmSync(ARGV + '.pid'); } catch {}
  const r = await sub(ad, 34); assert.equal(r.ambiguous, true); assert.match(r.error, /timeout/);
  const pid = Number(readFileSync(ARGV + '.pid', 'utf-8').trim().split('\n').pop()); const dead = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
  const t0 = Date.now(); while (!dead() && Date.now() - t0 < 4000) await sleep(50);
  const ok = dead(); if (!ok) try { process.kill(pid, 'SIGKILL'); } catch {}
  assert.ok(ok, 'the forced kill reached the child');
});

await t('bundled CLI spawn options: every child is started with shell:false and an argv array (version probe and queue)', async () => {
  const { spawn } = await import('node:child_process'); const seen = [];
  const { stateDir } = mk(); writeFileSync(MODE, 'ok');
  const ad = new CodexDesktopAdapter({ transport: 'bundled-cli', observe: 'receipt', codexBin: CODEX, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.174.0-alpha.17'] }, { spawn: (cmd, args, opts) => { seen.push({ cmd, args, opts }); return spawn(cmd, args, opts); } });
  const r = await sub(ad, 35); assert.equal(r.accepted, true);
  assert.ok(seen.length >= 2); for (const c of seen) { assert.equal(c.opts.shell, false); assert.ok(Array.isArray(c.args)); assert.equal(c.cmd, CODEX); }
  assert.ok(seen.some((c) => c.args[0] === 'queue')); assert.ok(seen.some((c) => c.args[0] === '--version'));
});

const recState = (sd, id) => JSON.parse(readFileSync(join(sd, `cdx-${markerFor(SELF, id)}.json`), 'utf-8')).state;
await t('bundled CLI: exit 0 WITHOUT a printed receipt is still accepted (note says so); a definite spawn failure is not sent (rejected, reconcile absent); an unsupported version is refused before any queue call', async () => {
  { const { ad, stateDir } = mk(); writeFileSync(MODE, 'noreceipt'); const r = await sub(ad, 1); assert.equal(r.accepted, true); assert.match(r.note, /printed no receipt/); assert.match(r.queue_receipt, /:q:cli:/); assert.equal(recState(stateDir, hex('m1')), 'accepted'); }
  { const { spawn } = await import('node:child_process'); const { stateDir } = mk();
    const ad = new CodexDesktopAdapter({ transport: 'bundled-cli', observe: 'receipt', codexBin: CODEX, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.174.0-alpha.17'] }, { spawn: (cmd, args, opts) => { if (args[0] === 'queue' && args[1] !== '--help') throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }); return spawn(cmd, args, opts); } });
    const r = await sub(ad, 2); assert.equal(r.accepted, false); assert.equal(r.ambiguous, undefined); assert.match(r.error, /cli_spawn_failed:ENOENT \(nothing sent\)/);
    assert.equal(recState(stateDir, hex('m2')), 'rejected'); assert.equal((await ad.reconcile({ identity: SELF, delivery_ref: hex('m2') })).result, 'absent'); }
  { const { ad } = mk(); writeFileSync(MODE, 'version:0.174.0-alpha.18');
    const r = await sub(ad, 3); assert.equal(r.accepted, false); assert.match(r.error, /0\.174\.0-alpha\.18|version/);
    assert.equal(readFileSync(ARGV, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x[0] === 'queue').length, 0, 'no queue call for a refused version'); }
});

await t('helper paths from Git Bash: MSYS forms are converted for native Node, other non-native forms are flagged by probe and doctor (injected win32)', async () => {
  const { nativePath, sphereHelperOf, helperPathProblem } = await import('../lib/a2a-platform.mjs');
  assert.equal(nativePath('/c/Users/o b/clone/lib/sphere-helper.mjs', 'win32'), 'C:\\Users\\o b\\clone\\lib\\sphere-helper.mjs');
  assert.equal(nativePath('/cygdrive/d/x/y.mjs', 'win32'), 'D:\\x\\y.mjs'); assert.equal(nativePath('C:\\a\\b', 'win32'), 'C:\\a\\b');
  assert.equal(nativePath('/c/Users/x', 'linux'), '/c/Users/x', 'POSIX hosts are untouched');
  assert.equal(sphereHelperOf('/fallback.mjs', { TEAM_SPHERE_HELPER: '/c/w/h.mjs' }, 'win32'), 'C:\\w\\h.mjs'); assert.equal(sphereHelperOf('/fallback.mjs', {}, 'linux'), '/fallback.mjs');
  assert.equal(helperPathProblem('/c/Users/x/h.mjs', 'win32').level, 'info', 'an MSYS form is converted automatically: INFO, not FAIL'); assert.match(helperPathProblem('/c/Users/x/h.mjs', 'win32').text, /MSYS-style.*converted to C:\\Users\\x\\h\.mjs/);
  assert.equal(helperPathProblem('/home/x/h.mjs', 'win32').level, 'fail'); assert.match(helperPathProblem('/home/x/h.mjs', 'win32').text, /not a native Windows absolute path/);
  // nativePath edge cases: multi-letter roots, a bare drive, UNC and backslash forms are handled as documented in a2a-platform.mjs
  assert.equal(nativePath('/tmp/x', 'win32'), '/tmp/x'); assert.equal(nativePath('/c', 'win32'), 'C:\\'); assert.equal(nativePath('/c/', 'win32'), 'C:\\'); assert.equal(nativePath('/cygdrive/c', 'win32'), 'C:\\');
  assert.equal(nativePath('\\\\server\\share\\h.mjs', 'win32'), '\\\\server\\share\\h.mjs'); assert.equal(nativePath('\\c\\x', 'win32'), '\\c\\x');
  assert.equal(helperPathProblem('C:\\Users\\x\\h.mjs', 'win32'), null); assert.equal(helperPathProblem('/home/x/h.mjs', 'linux'), null); assert.equal(helperPathProblem(undefined, 'win32'), null);
  const { spawnSync } = await import('node:child_process');
  const probe = (hp) => spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'probe', '--codex-bin', CODEX], { encoding: 'utf-8', env: { ...process.env, A2A_PROBE_PLATFORM: 'win32', ...(hp ? { TEAM_SPHERE_HELPER: hp } : {}) } });
  assert.match(probe('/c/Users/x/clone/lib/sphere-helper.mjs').stdout, /^INFO helper path: TEAM_SPHERE_HELPER is MSYS-style POSIX path/m);
  assert.match(probe('/home/x/clone/lib/sphere-helper.mjs').stdout, /^FAIL helper path: TEAM_SPHERE_HELPER is not a native Windows absolute path/m);
  assert.match(probe('C:\\Users\\x\\clone\\lib\\sphere-helper.mjs').stdout, /^PASS helper path: /m);
  assert.doesNotMatch(spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), 'probe', '--codex-bin', CODEX], { encoding: 'utf-8', env: { ...process.env, TEAM_SPHERE_HELPER: '/c/x' } }).stdout, /helper path/, 'not checked off Windows');
  const { stateDir } = mk();
  const dm = desktopDoctor({ stateDir }, { HOME: join(TMP, 'none'), TEAM_SPHERE_HELPER: '/c/x/h.mjs' }, 'win32'); assert.ok(dm.notes.some((d) => d.code === 'codex_desktop_helper_path') && !dm.degraded.some((d) => d.code === 'codex_desktop_helper_path'), 'MSYS form: a note');
  assert.ok(desktopDoctor({ stateDir }, { HOME: join(TMP, 'none'), TEAM_SPHERE_HELPER: '/home/x/h.mjs' }, 'win32').degraded.some((d) => d.code === 'codex_desktop_helper_path'), 'no native form: degraded');
  assert.ok(!desktopDoctor({ stateDir }, { HOME: join(TMP, 'none'), TEAM_SPHERE_HELPER: '/c/x/h.mjs' }, 'linux').degraded.some((d) => d.code === 'codex_desktop_helper_path'));
});

await t('proactive send entry: mcp-config --with-send / --send-only emit a PROMPT-mode `<name>_send` block (--surface send), append once; user-mcp-check --workspace rejects a non-prompt *_send entry', async () => {
  const { spawnSync } = await import('node:child_process'); const { sendEntryProblems } = await import('../lib/a2a-desktop-harness.mjs');
  const project = join(TMP, 'sendp'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); const ws = join(TMP, 'send-ws'); mkdirSync(join(ws, '.git'), { recursive: true }); const sd = join(TMP, 'send-state'); mkdirSync(sd);
  const cli = (...a) => spawnSync(process.execPath, [join(REPO_DIR, 'lib/a2a-desktop-cli.mjs'), ...a], { encoding: 'utf-8', env: { ...process.env, CODEX_HOME: join(TMP, 'send-codex-home') } });
  let r = cli('mcp-config', '--project', project, '--state-dir', sd, '--server-name', 'a2a_proto_ab12cd34', '--with-send', '--target', 'global'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\[mcp_servers\.a2a_proto_ab12cd34\]$/m); assert.match(r.stdout, /^\[mcp_servers\.a2a_proto_ab12cd34_send\]$/m); assert.match(r.stdout, /"--surface", "send"/);
  assert.equal(sendEntryProblems(r.stdout).length, 0); assert.match(r.stdout.split('_send]')[0].split('[mcp_servers.a2a_proto_ab12cd34]')[1], /approve/, 'the answer entry stays auto-approve');
  r = cli('mcp-config', '--project', project, '--workspace', ws, '--state-dir', sd, '--server-name', 'a2a_proto_ab12cd34', '--send-only', '--write'); assert.notEqual(r.status, 0); assert.match(r.stderr, /run step 3a first/);
  assert.equal(cli('mcp-config', '--project', project, '--workspace', ws, '--state-dir', sd, '--server-name', 'a2a_proto_ab12cd34', '--write').status, 0);
  r = cli('mcp-config', '--project', project, '--workspace', ws, '--state-dir', sd, '--server-name', 'a2a_proto_ab12cd34', '--send-only', '--write'); assert.equal(r.status, 0, r.stderr);
  const f = join(ws, '.codex', 'config.toml'); const toml = readFileSync(f, 'utf-8'); assert.equal((toml.match(/\[mcp_servers\./g) || []).length, 2); assert.equal(sendEntryProblems(toml).length, 0);
  r = cli('mcp-config', '--project', project, '--workspace', ws, '--state-dir', sd, '--server-name', 'a2a_proto_ab12cd34', '--send-only', '--write'); assert.notEqual(r.status, 0); assert.match(r.stderr, /refusing to add it twice/);
  assert.equal(cli('mcp-config', '--project', project, '--state-dir', sd, '--server-name', 'x'.repeat(36), '--with-send', '--target', 'global').status, 2, 'the _send name must still fit the server-name rule');
  r = cli('user-mcp-check', '--workspace', ws); assert.equal(r.status, 0, r.stdout); assert.match(r.stdout, /no non-prompt \*_send entry/);
  writeFileSync(f, toml.replace(/default_tools_approval_mode = "prompt"/, 'default_tools_approval_mode = "approve"')); r = cli('user-mcp-check', '--workspace', ws); assert.equal(r.status, 1); assert.match(r.stdout, /must be a \[mcp_servers\.a2a_proto_ab12cd34_send\] table/);
  for (const bad of ['[mcp_servers.a2a_x_send]\ncommand = "n"\n', 'mcp_servers.a2a_x_send = { command = "n", default_tools_approval_mode = "prompt" }\n', '[mcp_servers.a2a_x_send]\ndefault_tools_approval_mode = "writes"\n']) assert.equal(sendEntryProblems(bad).length, 1, bad);
  assert.equal(sendEntryProblems('[mcp_servers.a2a_x_send]\ndefault_tools_approval_mode = "prompt"\n').length, 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
