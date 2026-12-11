// a2a-proactive-unattended.test.mjs — the OPT-IN unattended window of the proactive send: ONLY a2a_send on the dedicated `_send` entry may run without a click, for a short, explicit,
// operator-chosen time, with tighter caps, one chat / peer / thread, an audit log, and a revocation that also stops a message that was materialized but not yet published.
// Hermetic: temp project, hooks, the real CLI and MCP handlers, injected guard / recipient / gate.   node test/a2a-proactive-unattended.test.mjs
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { tmpRoot, cleanup } from './lib/proactive-fixture.mjs';
const TMP = tmpRoot(); process.env.XDG_STATE_HOME = join(TMP, 'xdg'); process.env.A2A_PROACTIVE_WAIT_MS = '0'; process.on('exit', () => cleanup(TMP));
const { proactiveWorld, meta, PEER, SELF, DESKTOP_THREAD, REPO } = await import('./lib/proactive-fixture.mjs');
const { runCli } = await import('../lib/a2a-proactive-cli.mjs');
const { callSend, callStatus } = await import('../lib/a2a-mcp-send.mjs');
const { policyFileOf, readPolicyFile, grantStatus, unattendedState, effectiveLimits, policyProblems, MAX_UNATTENDED_MS } = await import('../lib/a2a-proactive.mjs');
const grantOf = (project) => readPolicyFile(project).policy.grants[0];
const { listIntents, readIntent, readAudit, proactiveHealth } = await import('../lib/a2a-proactive-store.mjs');
const { ProactiveSendConsumer, publishCheck } = await import('../lib/a2a-proactive-worker.mjs');
const { sendEntryProblems, unattendedEntryFindings } = await import('../lib/a2a-desktop-harness.mjs');
const { outboxIdFor } = await import('../lib/a2a-thread.mjs');
let failed = 0; let seq = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${String(e.stack || e).split('\n').slice(0, 7).join('\n    ')}`); } }
const GENERIC = 'a2a_send is not available for this session';
const ALLOW = { check: () => ({ ok: true, reason: null }) };
// a world with an ALLOWED policy (the operator verb) so the policy is exactly what the CLI writes
async function world(allowArgs = ['--expires', '8h', '--min-interval-sec', '0', '--max-unanswered', '2']) {
  const w = await proactiveWorld(join(TMP, `w${++seq}`)); Object.assign(process.env, w.env);
  const cli = (...a) => runCli([...a, '--project', w.project]); w.cli = cli;
  const r = cli('allow', '--peer', PEER, '--thread', w.tid.slice(0, 12), '--yes', ...allowArgs); assert.equal(r.code, 0, r.err);
  w.ws = join(w.base, 'desk ws'); mkdirSync(join(w.ws, '.git'), { recursive: true });
  w.send = (args, turn = `turn-${++seq}`) => callSend({ project: w.project, args, meta: meta(turn), stateDir: w.stateDir, waitMs: 0 });
  w.on = (...a) => cli('unattended-on', '--yes', '--workspace', w.ws, ...a);
  w.mcp = (...a) => spawnSync(process.execPath, [join(REPO, 'lib/a2a-desktop-cli.mjs'), ...a], { encoding: 'utf-8', env: { ...process.env, ...w.env, CODEX_HOME: join(w.base, 'codex-home') } });
  w.consumer = (o = {}) => new ProactiveSendConsumer({ project: w.project, hooksDir: join(w.project, '.claude/hooks'), rt: w.rt, guard: async () => ({ allow: true }), canSendTo: ALLOW, ...o });
  w.setUnattended = (patch) => { const f = JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8')); f.grants[0].unattended = { ...f.grants[0].unattended, ...patch }; writeFileSync(policyFileOf(w.project), JSON.stringify(f), { mode: 0o600 }); };
  return w;
}
const ownMsgs = (w) => w.rt.store.listMessages(w.tid).map((r) => r.msg).filter((m) => m.author === SELF);

await t('unattended-on needs --yes, a MANDATORY --expires of at most 8h, bounded tighter caps, a live policy; the window can never outlive the policy', async () => {
  const w = await world();
  assert.equal(runCli(['unattended-on', '--expires', '2h', '--project', w.project]).code, 2, '--yes');
  assert.match(w.on().err, /--expires is mandatory/); assert.match(w.on('--expires', '9h').err, /at most 8h/); assert.match(w.on('--expires', '0h').err, /greater than 0/);
  assert.match(w.on('--expires', '2h', '--per-hour', '7').err, /--per-hour must be/); assert.match(w.on('--expires', '2h', '--max-unanswered', '3').err, /--max-unanswered must be/); assert.match(w.on('--expires', '2h', '--min-interval-sec', '5').err, /does not apply/);
  assert.match(w.cli('unattended-on', '--yes', '--expires', '2h', '--workspace', 'relative/dir').err, /mandatory/); assert.match(w.cli('unattended-on', '--yes', '--expires', '2h').err, /mandatory/, '--workspace is required');
  assert.equal(grantOf(w.project).unattended, undefined, 'no refusal changed the grant');
  const short = await world(['--expires', '1h', '--min-interval-sec', '0']); assert.match(short.on('--expires', '2h').err, /outlive the grant/);
  const dead = await world(); dead.cli('revoke', '--all', '--yes'); assert.match(dead.on('--expires', '2h').err, /grant is disabled/);
  assert.equal(runCli(['unattended-on', '--yes', '--expires', '2h', '--project', join(TMP, 'nowhere')]).code, 2);
});

await t('unattended-on writes a validated section (defaults are the tight ones), audits it without text, and `show` reports it; unattended-off removes it', async () => {
  const w = await world(); const r = w.on('--expires', '4h'); assert.equal(r.code, 0, r.err); const p = grantOf(w.project);
  assert.deepEqual(policyProblems(readPolicyFile(w.project).policy), []); assert.equal(unattendedState(p), 'live'); assert.ok(Date.parse(p.unattended.expiresAt) - Date.parse(p.unattended.createdAt) <= MAX_UNATTENDED_MS); assert.equal(p.unattended.logText, false); assert.equal(p.workspace, w.ws);
  assert.deepEqual(effectiveLimits(p), { ...p.limits, maxChars: 1000, perHour: 3, perDay: 8, maxUnanswered: 1 });
  assert.equal(JSON.parse(w.cli('show', '--json').out[0]).grants[0].unattended.state, 'live'); assert.deepEqual(readAudit(w.project).map((e) => e.ev), ['allow', 'unattended_on']);
  assert.equal(w.cli('unattended-off').code, 2); assert.equal(w.cli('unattended-off', '--yes').code, 0); assert.equal(grantOf(w.project).unattended, undefined); assert.equal(w.cli('unattended-off', '--yes').out[0], 'no unattended window is open on this grant');
  assert.equal(readAudit(w.project).at(-1).ev, 'unattended_off');
});

await t('tighter caps are ENFORCED while the window is open: per hour, text length, unanswered; the base policy caps apply again afterwards', async () => {
  let w = await world(); w.on('--expires', '4h', '--per-hour', '2', '--max-unanswered', '2', '--max-chars', '50');
  assert.equal((await w.send({ text: 'x'.repeat(51) })).ok, false); for (const k of [1, 2]) assert.equal((await w.send({ text: `m${k}` })).ok, true);
  const third = await w.send({ text: 'm3' }); assert.equal(third.ok, false); assert.match(third.error, /per hour/);
  w = await world(); w.on('--expires', '4h'); assert.equal((await w.send({ text: 'a' })).ok, true); assert.match((await w.send({ text: 'b' })).error, /unanswered/);
  w.cli('unattended-off', '--yes'); assert.equal((await w.send({ text: 'c' })).ok, true, 'the base caps apply again');
});

await t('expired window: a2a_send is CLOSED (code 3) although the base policy lives, a pending intent is refused, the doctor says so, unattended-off reopens the prompt-mode path', async () => {
  const w = await world(); w.on('--expires', '2h'); const id = JSON.parse((await w.send({ text: 'queued before expiry' })).text).send_id;
  w.setUnattended({ createdAt: new Date(Date.now() - 7200000).toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString() }); assert.equal(grantStatus(grantOf(w.project)), 'unattended_expired');
  const r = await w.send({ text: 'too late' }); assert.equal(r.code, 3); assert.equal(callStatus({ project: w.project, args: { send_id: id }, meta: meta('t-s') }).ok, true, 'status still answers');
  await w.consumer().tick(); assert.equal(readIntent(w.project, id).reason, 'policy_changed'); assert.equal(ownMsgs(w).length, 1);
  assert.ok(proactiveHealth(w.project).degraded.some((d) => d.code === 'proactive_unattended_expired'));
  w.cli('unattended-off', '--yes'); assert.equal((await w.send({ text: 'prompt-mode again' })).ok, true);
});

await t('negative: revoked, other chat, other recipient/thread, duplicate delivery', async () => {
  let w = await world(); w.on('--expires', '2h', '--max-unanswered', '2');
  assert.equal((await callSend({ project: w.project, args: { text: 'x' }, meta: meta('t1', 'another-chat'), stateDir: w.stateDir, waitMs: 0 })).error, GENERIC, 'other chat');
  assert.equal((await callSend({ project: w.project, args: { text: 'x', to: 'ab'.repeat(32), thread: 'cd'.repeat(32), tid: 'cd'.repeat(32) }, meta: meta('t2'), stateDir: w.stateDir, waitMs: 0 })).ok, true);
  const i = listIntents(w.project)[0]; assert.equal(i.peer, PEER); assert.equal(i.tid, w.tid, 'other recipient / thread arguments are ignored');
  const dup1 = await w.send({ text: 'once' }, 'same-turn'); const dup2 = await w.send({ text: 'once' }, 'same-turn'); assert.equal(JSON.parse(dup1.text).send_id, JSON.parse(dup2.text).send_id);
  await w.consumer().tick(); await w.consumer().tick(); assert.equal(ownMsgs(w).length, 3, 'two sends -> two messages; the duplicate delivery produced none');
  assert.equal(readAudit(w.project).filter((e) => e.ev === 'intent').length, 2, 'the duplicate delivery is not a second audited send');
  w = await world(); w.on('--expires', '2h'); const id = JSON.parse((await w.send({ text: 'replaced policy' })).text).send_id;
  const p = readPolicyFile(w.project).policy; writeFileSync(policyFileOf(w.project), JSON.stringify({ v: 2, grants: [{ ...p.grants[0], peer: 'ee'.repeat(32) }] }), { mode: 0o600 }); await w.consumer().tick(); assert.equal(readIntent(w.project, id).reason, 'policy_changed'); assert.equal(ownMsgs(w).length, 1);
  w = await world(); w.on('--expires', '2h'); w.cli('revoke', '--all', '--yes'); assert.equal((await w.send({ text: 'x' })).code, 3, 'revoked');
});

await t('REVOKE or EXPIRY between materialization and publication blocks the publication (the record is held, audited as cancelled); an intact window publishes', async () => {
  for (const kill of [(w) => w.cli('revoke', '--all', '--yes'), (w) => w.setUnattended({ createdAt: new Date(Date.now() - 7200000).toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString() })]) {
    const w = await world(); w.on('--expires', '2h'); const id = JSON.parse((await w.send({ text: 'in flight' })).text).send_id; await w.consumer().tick(); const i = readIntent(w.project, id); assert.equal(i.state, 'materialized');
    const rec = () => w.rt.inbox.outboxGet(outboxIdFor(i.mid, PEER)); assert.equal(publishCheck(w.project, rec()).ok, true, 'before the change it may publish');
    kill(w); const pc = publishCheck(w.project, rec()); assert.equal(pc.ok, false); assert.equal(pc.reason, 'proactive_policy_changed');
    assert.ok(readAudit(w.project).some((e) => e.ev === 'cancelled' && e.sendId === id));
  }
});

await t('audit log: one line per intent / materialization / change, hashes and lengths only, TEXT only when the operator opted in for the window', async () => {
  let w = await world(); w.on('--expires', '2h'); await w.send({ text: 'SECRET-BODY-1' }); await w.consumer().tick(); w.cli('revoke', '--all', '--yes');
  const log = readFileSync(join(w.base, 'project/.claude/agent/a2a/proactive/audit.jsonl'), 'utf-8'); assert.ok(!log.includes('SECRET-BODY'), 'no text by default');
  const evs = readAudit(w.project); assert.deepEqual(evs.map((e) => e.ev), ['allow', 'unattended_on', 'intent', 'materialized', 'revoke']); const it = evs.find((e) => e.ev === 'intent'); assert.equal(it.textLen, 'SECRET-BODY-1'.length); assert.equal(it.mode, 'unattended'); assert.equal(it.textSha.length, 16);
  w = await world(); w.on('--expires', '2h', '--log-text'); await w.send({ text: 'LOGGED-BODY' }); assert.equal(readAudit(w.project).find((e) => e.ev === 'intent').text, 'LOGGED-BODY');
  w = await world(); await w.send({ text: 'PROMPT-BODY' }); assert.equal(readAudit(w.project).find((e) => e.ev === 'intent').text, undefined, 'outside a window no text');
  w = await world(); w.on('--expires', '2h'); const big = await w.send({ text: 'x'.repeat(2000) }); assert.equal(big.ok, false); assert.ok(readAudit(w.project).some((e) => e.ev === 'refused'), 'refusals are audited');
});

await t('mcp-config --unattended: needs --send-only and a LIVE window, never for the answer entry or the global config; appends ONLY the per-tool table once; the entry default stays prompt', async () => {
  const w = await world(); const base = ['mcp-config', '--project', w.project, '--workspace', w.ws, '--state-dir', w.stateDir, '--server-name', 'a2a_proto_ab12cd34'];
  let r = w.mcp(...base, '--send-only', '--unattended'); assert.notEqual(r.status, 0); assert.match(r.stderr, /needs a live grant with an open unattended window/);
  w.on('--expires', '2h'); r = w.mcp(...base, '--unattended'); assert.notEqual(r.status, 0); assert.match(r.stderr, /goes with --send-only/);
  r = w.mcp(...base, '--send-only', '--unattended', '--target', 'global'); assert.notEqual(r.status, 0);
  assert.equal(w.mcp(...base, '--with-send', '--write').status, 0, 'step 3a: both entries, prompt mode');
  const cfg = join(w.ws, '.codex', 'config.toml'); const before = readFileSync(cfg, 'utf-8'); assert.ok(!/approve"$/m.test(before.split('_send]')[1] || ''), 'send entry is prompt');
  r = w.mcp(...base, '--send-only', '--unattended', '--write'); assert.equal(r.status, 0, r.stderr); const after = readFileSync(cfg, 'utf-8');
  assert.equal(after.slice(0, before.length), before, 'append only'); assert.equal(after.slice(before.length).trim(), '[mcp_servers.a2a_proto_ab12cd34_send.tools.a2a_send]\napproval_mode = "approve"');
  assert.equal((after.match(/^approval_mode = "approve"/gm) || []).length, 1); assert.match(after.split('[mcp_servers.a2a_proto_ab12cd34_send]')[0], /default_tools_approval_mode = "approve"/, 'the ANSWER entry is auto-approve as it always was');
  assert.ok(!/\[mcp_servers\.a2a_proto_ab12cd34\.tools/.test(after), 'never a per-tool block on the answer entry');
  r = w.mcp(...base, '--send-only', '--unattended', '--write'); assert.notEqual(r.status, 0); assert.match(r.stderr, /refusing to add it twice/);
  assert.equal(w.mcp('user-mcp-check', '--project', w.project, '--workspace', w.ws).status, 0, 'a live window backs the approve-mode entry');
  const off = w.cli('unattended-off', '--yes'); assert.equal(off.code, 2, 'refused while the approve table is still in the Desktop config'); assert.match(off.err, /FIRST/); assert.ok(grantOf(w.project).unattended, 'the window and the workspace reference are kept; the grant stays as it was');
  w.setUnattended({ createdAt: new Date(Date.now() - 7200000).toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString() });   // the window ran out with the table still installed
  r = w.mcp('user-mcp-check', '--project', w.project, '--workspace', w.ws); assert.equal(r.status, 1); assert.match(r.stdout, /approve needs a live unattended policy/);
  assert.ok(unattendedEntryFindings(w.project).some((f) => f.code === 'proactive_unattended_entry'), 'the doctor keeps looking at the recorded workspace');
  assert.equal((await w.send({ text: 'closed meanwhile' })).code, 3, 'the expired window keeps the grant closed');
  const cfg2 = join(w.ws, '.codex', 'config.toml'); writeFileSync(cfg2, readFileSync(cfg2, 'utf-8').replace(/\n?\[mcp_servers\.a2a_proto_ab12cd34_send\.tools\.a2a_send\]\napproval_mode = "approve"\n?/, '\n'));   // the operator removes the per-tool table
  assert.equal(w.cli('unattended-off', '--yes').code, 0); assert.ok(grantOf(w.project).workspace, 'the workspace reference outlives the window'); assert.equal(grantOf(w.project).unattended, undefined);
  assert.equal(w.mcp('user-mcp-check', '--project', w.project, '--workspace', w.ws).status, 0);
  const findings = unattendedEntryFindings(w.project); assert.deepEqual(findings, [], 'no window section, no workspace recorded: nothing to check');
});

await t('doctor: an approve-mode a2a_send entry in the recorded workspace without a live window is a finding; with a live window it is not', async () => {
  const w = await world(); w.on('--expires', '2h'); mkdirSync(join(w.ws, '.codex'), { recursive: true });
  writeFileSync(join(w.ws, '.codex', 'config.toml'), '[mcp_servers.a2a_x_send]\ncommand = "n"\nargs = ["m.mjs", "--surface", "send"]\ndefault_tools_approval_mode = "prompt"\n\n[mcp_servers.a2a_x_send.tools.a2a_send]\napproval_mode = "approve"\n');
  assert.deepEqual(unattendedEntryFindings(w.project), []);
  w.setUnattended({ createdAt: new Date(Date.now() - 7200000).toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString() });
  const f = unattendedEntryFindings(w.project); assert.equal(f.length, 1); assert.equal(f[0].code, 'proactive_unattended_entry');
  assert.ok(existsSync(join(w.ws, '.codex', 'config.toml')));
});

await t('sendEntryProblems: approve only for a2a_send and only with a live window; any other tool table, a send surface under another name, inline or dotted forms are problems', async () => {
  const entry = (extra = '', name = 'a2a_x_send', mode = 'prompt') => `[mcp_servers.${name}]\nargs = ["m.mjs", "--surface", "send"]\ndefault_tools_approval_mode = "${mode}"\n${extra}`;
  assert.deepEqual(sendEntryProblems(entry()), []);
  const tool = (t2, m) => `\n[mcp_servers.a2a_x_send.tools.${t2}]\napproval_mode = "${m}"\n`;
  assert.equal(sendEntryProblems(entry(tool('a2a_send', 'approve'))).length, 1, 'approve without a window'); assert.deepEqual(sendEntryProblems(entry(tool('a2a_send', 'approve')), { unattendedOk: true }), []);
  assert.equal(sendEntryProblems(entry(tool('a2a_read', 'approve')), { unattendedOk: true }).length, 1, 'another tool never'); assert.equal(sendEntryProblems(entry(tool('a2a_send', 'writes')), { unattendedOk: true }).length, 1);
  assert.deepEqual(sendEntryProblems(entry(tool('a2a_send', 'prompt'))), []);
  assert.equal(sendEntryProblems(entry('', 'notnamed')).length, 1, '--surface send under a name that does not end in _send'); assert.equal(sendEntryProblems(entry('', 'a2a_x_send', 'approve')).length, 1, 'default approve');
  assert.equal(sendEntryProblems('mcp_servers.a2a_x_send = { command = "n", default_tools_approval_mode = "prompt" }\n').length, 1, 'inline form is unrecognizable: fail closed');
});

await t('the config checker REJECTS forms it cannot read: dotted / inline tool keys, root-level dotted overrides, multi-line send args under another name', async () => {
  const base = '[mcp_servers.a2a_x_send]\nargs = ["m.mjs", "--surface", "send"]\ndefault_tools_approval_mode = "prompt"\n';
  assert.deepEqual(sendEntryProblems(base), []);
  assert.equal(sendEntryProblems(`${base}tools.a2a_send.approval_mode = "approve"\n`).length, 1, 'dotted key inside the table');
  assert.equal(sendEntryProblems(`${base}tools = { a2a_send = { approval_mode = "approve" } }\n`).length, 1, 'inline tools table');
  assert.equal(sendEntryProblems(`mcp_servers.a2a_x_send.tools.a2a_send.approval_mode = "approve"\n${base}`).length, 1, 'root-level dotted override');
  assert.ok(sendEntryProblems('[mcp_servers.helper]\ncommand = "node"\nargs = [\n  "m.mjs",\n  "--surface",\n  "send",\n]\ndefault_tools_approval_mode = "approve"\n').length >= 1, 'multi-line args running the send surface under a name not ending in _send');
});
await t('allow is REFUSED while the previous grant\'s Desktop config still holds an approve table; a fresh allow after the table is gone works', async () => {
  const w = await world(); w.on('--expires', '2h'); mkdirSync(join(w.ws, '.codex'), { recursive: true }); const cfg = join(w.ws, '.codex', 'config.toml');
  writeFileSync(cfg, '[mcp_servers.a2a_x_send]\nargs = ["m.mjs", "--surface", "send"]\ndefault_tools_approval_mode = "prompt"\n\n[mcp_servers.a2a_x_send.tools.a2a_send]\napproval_mode = "approve"\n');
  w.cli('revoke', '--all', '--yes'); const again = w.cli('allow', '--peer', PEER, '--thread', w.tid.slice(0, 12), '--expires', '2h', '--yes'); assert.equal(again.code, 2); assert.match(again.err, /still holds a send entry/);
  writeFileSync(cfg, '[mcp_servers.a2a_x_send]\nargs = ["m.mjs", "--surface", "send"]\ndefault_tools_approval_mode = "prompt"\n'); assert.equal(w.cli('allow', '--peer', PEER, '--thread', w.tid.slice(0, 12), '--expires', '2h', '--yes').code, 0);
});

await t('the approval is tied to the workspace recorded on the grant: mcp-config --unattended refuses another folder; unattended-on will not switch away from a workspace that still has problems', async () => {
  const w = await world(); w.on('--expires', '2h'); const other = join(w.base, 'other ws'); mkdirSync(join(other, '.git'), { recursive: true });
  const base = ['mcp-config', '--project', w.project, '--state-dir', w.stateDir, '--server-name', 'a2a_proto_ab12cd34', '--send-only', '--unattended', '--write'];
  let r = w.mcp(...base, '--workspace', other); assert.notEqual(r.status, 0); assert.match(r.stderr, /ONLY into the workspace recorded/); assert.ok(!existsSync(join(other, '.codex')), 'nothing was written into the other folder');
  assert.equal(w.mcp('mcp-config', '--project', w.project, '--workspace', w.ws, '--state-dir', w.stateDir, '--server-name', 'a2a_proto_ab12cd34', '--with-send', '--write').status, 0);
  r = w.mcp(...base, '--workspace', w.ws); assert.equal(r.status, 0, r.stderr);
  const sw = w.cli('unattended-on', '--yes', '--expires', '2h', '--workspace', other); assert.equal(sw.code, 2); assert.match(sw.err, /previously recorded workspace/); assert.equal(grantOf(w.project).workspace, w.ws, 'the recorded workspace did not move');
});
await t('the checker rejects a PARENT tools table and any other sub-table inside a send server', async () => {
  const base = '[mcp_servers.a2a_x_send]\nargs = ["m.mjs", "--surface", "send"]\ndefault_tools_approval_mode = "prompt"\n';
  assert.equal(sendEntryProblems(`${base}\n[mcp_servers.a2a_x_send.tools]\n`).length, 1, 'parent tools table'); assert.equal(sendEntryProblems(`${base}\n[mcp_servers.a2a_x_send.env]\nX = "1"\n`).length, 1, 'any other sub-table');
  assert.equal(sendEntryProblems(`${base}\n[[mcp_servers.a2a_x_send.tools.extra]]\n`).length >= 1, true, 'array tables');
  assert.deepEqual(sendEntryProblems(`${base}\n[mcp_servers.a2a_x_send.tools.a2a_send]\napproval_mode = "prompt"\n`), []);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
