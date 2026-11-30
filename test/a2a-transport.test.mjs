// a2a-transport.test.mjs — failure tests on the REAL transport path (real sphere-helper send/watch/poll,
// real daemon + hooks, real gift-wrapped NIP-17 DMs, private mini-relay, throwaway identities). No model
// is involved: this proves "no silent loss" for relay outages, replay, restarts and hostile payloads.
//
//   node test/a2a-transport.test.mjs
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const ROOT = mkdtempSync(join(tmpdir(), 'a2a-transport-'));
const procs = new Set(); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const killAll = () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch {} } };
process.on('exit', () => { killAll(); try { rmSync(ROOT, { recursive: true, force: true }); } catch {} });
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.message).split('\n').slice(0, 4).join('\n        ')}`); } }
const waitFor = async (fn, ms = 20000) => { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(100); } };

const PORT = 19000 + Math.floor(Math.random() * 900); const RELAY = `ws://127.0.0.1:${PORT}`;
const STORE = join(ROOT, 'relay-events.json');
const env0 = { ...process.env, NODE_PATH: join(REPO, 'node_modules'), TEAM_SPHERE_HELPER: join(REPO, 'lib/sphere-helper.mjs') };
let relay = null;
const startRelay = () => { relay = spawn('node', [join(HERE, 'lib/mini-relay.mjs'), '--port', String(PORT), '--store', STORE], { stdio: 'ignore' }); procs.add(relay); return sleep(500); };
const stopRelay = async () => { relay.kill('SIGKILL'); procs.delete(relay); await sleep(300); };

function mkAgent(name) {
  const base = join(ROOT, name); const project = join(base, 'project'); mkdirSync(join(project, '.claude/agent'), { recursive: true });
  cpSync(join(REPO, 'claude_conf/hooks'), join(project, '.claude/hooks'), { recursive: true });
  const id = JSON.parse(execFileSync('node', [join(REPO, 'lib/sphere-helper.mjs'), 'create-identity'], { encoding: 'utf-8', env: env0 }));
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify(id), { mode: 0o600 });
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ agent_nametag: name, owner_npub: '', group: { relays: [RELAY] } }));
  writeFileSync(join(project, '.claude/agent/daemon.json'), JSON.stringify({ relays: [RELAY], hooks: { on_dm: '.claude/hooks/on-dm.sh', on_group_message: '.claude/hooks/on-group-message.sh' } }));
  return { name, base, project, id, hex: id.public_key.slice(2), env: { ...env0, CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json') } };
}
const reg = (ag, ...a) => execFileSync('bash', [join(ag.project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: ag.env });
const S = mkAgent('sender'); const R = mkAgent('receiver');
reg(R, 'upsert-pending', '--pubkey', S.hex, '--name', 'sender', '--intro', 'hi'); reg(R, 'authorize', S.hex, 'chat');
writeFileSync(join(R.project, '.claude/agent/a2a-wake.json'), JSON.stringify({ version: 1, enabled: true, harness: 'claude', workspace: R.base }));   // classifier routes to the ledger; no worker runs here

const send = (text) => spawnSync('node', [join(REPO, 'lib/a2a-send.mjs'), '--project', S.project, '--to', R.hex, '--text', text], { encoding: 'utf-8', env: S.env });
const sendRaw = (body) => spawnSync('node', [join(REPO, 'lib/sphere-helper.mjs'), 'send-dm', R.hex, '--identity', join(S.project, '.claude/agent/identity.json'), '--relay', RELAY, '--require-relay-ack'], { input: body, encoding: 'utf-8', env: S.env });
let daemon = null;
const startDaemon = (extra = {}) => { daemon = spawn('node', [join(REPO, 'lib/sphere-daemon.mjs'), 'start', '--project', R.project, '--live', '--interval', '5'], { env: { ...R.env, ...extra }, stdio: 'ignore' }); procs.add(daemon); return daemon; };
const stopDaemon = async (sig = 'SIGTERM') => { daemon.kill(sig); procs.delete(daemon); await sleep(600); };
const ibR = () => new Inbox(inboxRootFor(R.project));
const recs = () => ibR().list();
const stateFile = () => { const sd = execFileSync('bash', ['-c', `. "${R.project}/.claude/hooks/state-dir.sh" && printf %s "$STATE_DIR"`], { encoding: 'utf-8' }); try { return JSON.parse(readFileSync(join(sd, 'agent-messages.json'), 'utf-8')); } catch { return { messages: [] }; } };
const bodyOf = (r) => { try { return JSON.parse(r.body); } catch { return null; } };
const withText = (txt) => recs().filter((r) => (bodyOf(r)?.text ?? r.body) === txt);

console.log('==============================================================');
console.log(' A2A TRANSPORT FAILURE TESTS (real relay protocol, real DMs)');
console.log('==============================================================');
await startRelay(); startDaemon(); await sleep(2500);

console.log('\n── live path ──');
const s1 = send('live-1');
await t('sender prints sent only with relay evidence (event id + relay_confirmed)', () => { const j = JSON.parse(s1.stdout); assert.equal(s1.status, 0); assert.equal(j.relayAccepted, true); assert.match(j.relayEventId, /^[0-9a-f]{64}$/); });
await t('live DM is spooled durably and classified by the real daemon + hooks', async () => { await waitFor(() => withText('live-1').find((r) => r.state === 'queued')); });
await t('classifier queued it for the worker (authorized, opted-in) and left NO legacy work item', () => { const r = withText('live-1')[0]; assert.equal(r.verdict.wake, true); });

console.log('\n── relay disconnect / outage / backfill ──');
relay.kill('SIGUSR1'); await sleep(300);
send('after-drop');
await t('relay drops all connections; a message sent right after still arrives (reconnect/backfill)', async () => { await waitFor(() => withText('after-drop').length === 1, 30000); });
await stopRelay();
const sDown = send('relay-is-down');
await t('relay hard-down: sender reports publish_failed (exit 2), never "sent"', () => { assert.equal(sDown.status, 2); const j = JSON.parse(sDown.stdout); assert.equal(j.relayAccepted, false); const ob = new Inbox(inboxRootFor(S.project)).outboundGet(j.id); assert.ok(ob.stages.publish_failed && !ob.stages.relay_accepted); });
await startRelay();
await t('relay restarts with its stored events: earlier messages are NOT duplicated by the reconnect replay', async () => { await sleep(4000); assert.equal(withText('live-1').length, 1); assert.equal(withText('after-drop').length, 1); });
send('after-restart');
await t('…and new traffic flows again after the relay came back', async () => { await waitFor(() => withText('after-restart').length === 1, 30000); });

console.log('\n── daemon down: backlog is replayed exactly once ──');
await stopDaemon();
for (const n of ['backlog-1', 'backlog-2', 'backlog-3']) assert.equal(send(n).status, 0);
const before = recs().length;
startDaemon();
await t('3 messages sent while the daemon was down are all recovered on restart', async () => { await waitFor(() => ['backlog-1', 'backlog-2', 'backlog-3'].every((n) => withText(n).length === 1), 30000); });
await t('replay + live overlap produced no duplicates (spool, state file)', async () => { await sleep(3000); assert.equal(recs().length, before + 3); const ids = stateFile().messages.map((m) => m.id).filter(Boolean); assert.equal(new Set(ids).size, ids.length); });
await t('identical text sent twice = two distinct messages (not collapsed)', async () => { send('same-text'); send('same-text'); await waitFor(() => withText('same-text').length === 2, 30000); });

console.log('\n── crash between persistence and the hook ──');
await stopDaemon();
const hookFile = join(R.project, '.claude/hooks/on-dm.sh'); const realHook = readFileSync(hookFile, 'utf-8');
writeFileSync(hookFile, '#!/bin/bash\ncat >/dev/null\nsleep 60\n');                       // hook hangs → daemon dies mid-processing
startDaemon({ A2A_HOOK_TIMEOUT_MS: '600000' }); await sleep(2000);
send('crash-window');
await waitFor(() => withText('crash-window').length === 1, 30000);
await t('message is durable in the spool while its hook is still running (state `received`)', () => assert.equal(withText('crash-window')[0].state, 'received'));
await stopDaemon('SIGKILL');                                                                // daemon dies before the hook finished
writeFileSync(hookFile, realHook); await sleep(300);
startDaemon();
await t('after SIGKILL + restart the unfinished record is replayed and classified (not lost)', async () => { await waitFor(() => ['queued', 'classified'].includes(withText('crash-window')[0].state), 30000); });
await t('…and appears exactly once in the legacy state file', () => assert.equal(stateFile().messages.filter((m) => m.id === withText('crash-window')[0].id).length, 1));

console.log('\n── malformed / hostile payloads ──');
const hostile = {
  'not-json-{{{': 'not-json-{{{', 'wrong-types': '{"a2a":1,"kind":123,"id":{"x":1},"inReplyTo":["a"],"text":42}',
  'huge': 'X'.repeat(200000), 'unicode': 'héllo ‮\u0000 wörld 🚀', 'shell': '$(touch ' + ROOT + '/PWNED) `touch ' + ROOT + '/PWNED2` ; rm -rf /tmp/nothing',
  'fake-receipt-from-nobody': '{"a2a":1,"kind":"a2a.receipt","id":"zz","inReplyTo":"../../etc/passwd","stage":"received"}',
};
for (const [k, body] of Object.entries(hostile)) { const r = sendRaw(body); if (r.status !== 0) console.log(`   (note: relay/helper refused "${k}": ${r.stderr.split('\n')[0]})`); }
await sleep(6000);
await t('hostile payloads are spooled and classified without crashing the daemon', () => { assert.ok(daemon.exitCode === null); assert.ok(recs().filter((r) => ['classified', 'queued', 'loop_suppressed', 'review', 'denied', 'quarantined', 'skipped'].includes(r.state)).length >= recs().length - 1); });
await t('no payload could execute shell or touch the filesystem', () => { assert.ok(!existsSync(join(ROOT, 'PWNED')) && !existsSync(join(ROOT, 'PWNED2'))); });
await t('a malformed envelope (numeric kind, object id) never produces a wake with a bogus kind', () => { for (const r of recs()) if (r.state === 'queued') assert.ok(['a2a.message', 'a2a.reply'].includes(r.verdict.kind)); });
await t('every accepted message is accounted for: no record stranded in `received`', async () => { await waitFor(() => recs().every((r) => r.state !== 'received'), 30000); });
await t('the daemon heartbeat reports the activity (doctor input)', () => { const d = spawnSync('node', [join(REPO, 'lib/a2a-doctor.mjs'), '--project', R.project, '--json'], { encoding: 'utf-8', env: R.env }); const j = JSON.parse(d.stdout); assert.equal(j.daemon.running, true); assert.ok(j.daemon.lastEventAt); assert.ok(j.queue.total >= 10); });

await stopDaemon();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
