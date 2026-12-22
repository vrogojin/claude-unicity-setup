// Shared fixture of the proactive-send suites: a temp project (identity public key only, copied hooks, authorized peer, Desktop wake config with a bound thread, signing stub),
// a real thread runtime with ONE two-party thread, and helpers to write a policy (as the operator would) and to build harness `_meta`. Hermetic: no network, no relay.
import { mkdirSync, writeFileSync, cpSync, mkdtempSync, rmSync, realpathSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { makePrivateWin } from './win-private-dir.mjs';
import { pubkeyXOnly } from '../../lib/a2a-thread-crypto.mjs';
import { openThreadRuntime } from '../../lib/a2a-thread-runtime.mjs';
import { policyFileOf } from '../../lib/a2a-proactive.mjs';
import { createJournal, journalFileOf } from '../../lib/a2a-proactive-genesis.mjs';
import { outboxIdFor } from '../../lib/a2a-thread.mjs';
import { unlinkSync, existsSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url)); export const REPO = join(HERE, '..', '..');
export const SELF_PRIV = '11'.repeat(32); export const SELF = pubkeyXOnly(SELF_PRIV);
export const PEER = pubkeyXOnly('22'.repeat(32)); export const OTHER = pubkeyXOnly('33'.repeat(32));
export const DESKTOP_THREAD = '019c0000-0000-7000-8000-0000000000a1';
export const meta = (turn = 'turn-1', thread = DESKTOP_THREAD) => ({ 'x-codex-turn-metadata': { thread_id: thread, turn_id: turn } });
export const tmpRoot = () => makePrivateWin(realpathSync(mkdtempSync(join(tmpdir(), 'a2a-proactive-'))));   // win32: a REAL private dir (icacls), so the real ACL gate accepts the fixture projects
export const cleanup = (dir) => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } };

// -> { base, project, stateDir, env, stub, rt, tid, policy(over), writePolicy(p), reg, openRt() }
export async function proactiveWorld(base, { thread = { enabled: true }, authorize = [PEER], harness = 'codex-desktop', withThread = true, bind = true, priv = SELF_PRIV, deskThread = DESKTOP_THREAD } = {}) {
  const SELF = pubkeyXOnly(priv); const SELF_PRIV = priv; const DESKTOP_THREAD = deskThread;   // a world may be ANOTHER session: its own identity key and its own Desktop thread
  const project = join(base, 'project'); const stateDir = join(base, 'desktop-state'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); mkdirSync(stateDir, { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: `02${SELF}` }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const stub = join(base, 'signing-stub.mjs'); writeFileSync(stub, `console.log(JSON.stringify({ public_key_x: '${SELF}', private_key_hex: '${SELF_PRIV}' }));\n`);
  const wake = { version: 1, enabled: false, harness, workspace: base, thread, ...(harness === 'codex-desktop' && bind ? { codexDesktop: { bindings: { [SELF]: DESKTOP_THREAD }, stateDir, mcpServerName: 'a2a_proto_ab12cd34' } } : {}) };
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify(wake));
  const env = { ...process.env, CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), A2A_THREAD_SIGNING_HELPER: stub, TEAM_SPHERE_HELPER: stub };
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env });
  const authorizePeer = (pk, name = 'peer') => { reg('upsert-pending', '--pubkey', pk, '--name', name, '--intro', 'hi'); reg('authorize', pk, 'chat'); };
  for (const pk of authorize) authorizePeer(pk, `peer-${pk.slice(0, 4)}`);
  const openRt = () => openThreadRuntime({ project, hooksDir: join(project, '.claude', 'hooks'), helper: stub, requireSigning: true });
  let rt = null; let tid = null;
  if (withThread) {
    Object.assign(process.env, env); rt = await openRt();
    const g0 = await rt.svc.createMessage({ topic: 'proactive', participants: [SELF, PEER], to: [PEER], text: 'genesis' }); tid = g0.tid;
    rt.inbox.outboundStage(outboxIdFor(g0.mid, PEER), 'relay_accepted', { relayEventId: 'e'.repeat(64), outcome: 'accepted' });   // the fixture thread's first message counts as delivered (the dependency rule needs positive evidence)
  }
  const policy = (over = {}) => {   // ONE GRANT (the name is historic: tests say policy())
    const t = Date.now();
    return { grantId: 'ab'.repeat(8), route: 'cd'.repeat(8), label: 'dream', enabled: true, self: SELF, bindingId: null, peer: PEER, tid, caller: { harness, threadId: DESKTOP_THREAD },
      limits: { maxChars: 1000, perHour: 6, perDay: 12, minIntervalSec: 0, maxUnanswered: 2 }, expiresAt: new Date(t + 4 * 3600000).toISOString(), createdAt: new Date(t).toISOString(), createdBy: 'test', ...over };
  };
  const writeFile = (file) => {   // as the operator verb does: the journal (the authority) is re-created for what is written, then the policy
    for (const g of file.grants || []) { try { if (existsSync(journalFileOf(project, g.grantId))) unlinkSync(journalFileOf(project, g.grantId)); createJournal(project, g); } catch { /* an invalid grant written on purpose: no journal, no authority */ } }
    writeFileSync(policyFileOf(project), JSON.stringify(file), { mode: 0o600 }); chmodSync(policyFileOf(project), 0o600);
  };
  const writeGrants = (grants) => writeFile({ v: 2, grants });
  const writePolicy = (g) => writeGrants([g]);
  return { self: SELF, deskThread: DESKTOP_THREAD, priv, base, project, stateDir, env, stub, rt, tid, policy, writePolicy, writeGrants, writeFile, reg, authorizePeer, openRt };
}
