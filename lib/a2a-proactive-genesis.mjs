// a2a-proactive-genesis.mjs — the ONE-SHOT create-thread record of the proactive send (docs/a2a-proactive-send.md "One-shot new-thread grant").
//
// A grant with a `genesis` section has no thread yet (`tid: null`). The thread is created by the WORKER, exactly once, and the result is recorded in a worker-owned create-once file
// `proactive/genesis-<grantId>.json`; the policy file is never touched by the worker (only the operator CLI writes it). State machine of that record (one file, advanced only forward):
//   (absent) --claim, O_EXCL, BEFORE createMessage--> claimed --bind (tid, mid)--> bound        claimed --operator `resolve --dismiss`--> dismissed
// Anything but `bound` is "spent or in progress": the MCP front end refuses a second create-thread call, the worker refuses a second claim, and every ambiguity (a crash while `claimed`) waits for the
// operator. Reads are strict and fail closed: an unreadable or malformed record is "spent". Nothing here touches the network or the identity key.

import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOnceFileEx } from './a2a-bridge-lib.mjs';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';
import { grantFingerprint } from './a2a-proactive.mjs';
import { outboxIdFor } from './a2a-thread.mjs';
import { proactiveDirOf, replaceStateFile, readIntent, deliveryStage, PUBLISHED } from './a2a-proactive-store.mjs';

const HEX64 = /^[0-9a-f]{64}$/; const HEX16 = /^[0-9a-f]{16}$/; const HEX32 = /^[0-9a-f]{32}$/;
export const genesisFileOf = (project, grantId) => join(proactiveDirOf(project), `genesis-${grantId}.json`);
const KEYS = new Set(['v', 'grantId', 'grantHash', 'sendId', 'peer', 'topic', 'state', 'claimedAt', 'tid', 'mid', 'boundAt', 'dismissedAt']);
function recordProblem(r, grantId) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return 'not an object';
  for (const k of Object.keys(r)) if (!KEYS.has(k)) return `unknown key ${k}`;
  if (r.v !== 1 || r.grantId !== grantId || !HEX16.test(r.grantId) || !HEX32.test(r.sendId) || !HEX64.test(r.peer) || !HEX64.test(r.grantHash) || typeof r.topic !== 'string' || !['claimed', 'bound', 'dismissed'].includes(r.state) || typeof r.claimedAt !== 'string') return 'shape';
  if (r.state === 'bound' && !(HEX64.test(r.tid) && HEX64.test(r.mid) && r.tid === r.mid && typeof r.boundAt === 'string')) return 'bound without tid / mid';   // a genesis message's thread id IS its message id
  if (r.state !== 'bound' && (r.tid !== undefined || r.mid !== undefined)) return 'tid before bound';
  return null;
}
// -> { kind: 'missing' } | { kind: 'corrupt', problem } | { kind: 'ok', rec }
export function readGenesis(project, grantId) {
  const f = genesisFileOf(project, grantId); let st;
  try { st = lstatSync(f); } catch (e) { return e && e.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'corrupt', problem: (e && e.code) || 'unreadable' }; }
  if (!st.isFile()) return { kind: 'corrupt', problem: 'not a regular file' };
  let rec; try { rec = JSON.parse(readFileSync(f, 'utf-8')); } catch { return { kind: 'corrupt', problem: 'unparsable' }; }
  const problem = recordProblem(rec, grantId); return problem ? { kind: 'corrupt', problem } : { kind: 'ok', rec };
}
// The create-once claim: exactly ONE caller ever gets `created: true` per grant (link(2) / O_EXCL semantics, no lock needed). Call BEFORE createMessage.
export function claimGenesis(project, grant, sendId, iso) {
  const rec = { v: 1, grantId: grant.grantId, grantHash: grantFingerprint(grant), sendId, peer: grant.peer, topic: grant.genesis.topic, state: 'claimed', claimedAt: iso };
  return createOnceFileEx(genesisFileOf(project, grant.grantId), JSON.stringify(rec));
}
// claimed -> bound | dismissed: ONE atomic transition (a compare-and-set on the previous state under the `genesis-<grantId>` lock, then write-then-rename). `bound` and `dismissed` are mutually
// exclusive TERMINAL states: re-applying the SAME terminal state is idempotent, the other one is refused. The intent is always derived from the record afterwards (resolve is idempotent).
export function settleGenesis(project, grantId, sendId, patch) {
  return new Inbox(inboxRootFor(project)).withLock(`genesis-${grantId}`, () => {
    const r = readGenesis(project, grantId); if (r.kind !== 'ok' || r.rec.sendId !== sendId) throw Object.assign(new Error('genesis record is not ours'), { code: 'genesis_not_ours' });
    if (r.rec.state !== 'claimed') { if (patch.state === r.rec.state && (patch.state === 'dismissed' || (r.rec.tid === patch.tid && r.rec.mid === patch.mid))) return r.rec; throw Object.assign(new Error(`genesis record is already ${r.rec.state}`), { code: `genesis_${r.rec.state}` }); }
    const next = { ...r.rec, ...patch }; const p = recordProblem(next, grantId); if (p) throw new Error(`invalid genesis record: ${p}`);
    replaceStateFile(project, genesisFileOf(project, grantId), JSON.stringify(next)); return next;
  });
}
// No follow-up before the genesis message is OUT: its intent is materialized AND (relay-confirmed or adopted by the operator)
function reconciled(project, rec) {
  const i = readIntent(project, rec.sendId); if (!i || i.state !== 'materialized' || i.tid !== rec.tid || i.mid !== rec.mid) return false;
  if (PUBLISHED.has(deliveryStage(project, i).stage)) return true;
  try { const ob = new Inbox(inboxRootFor(project)).outboxGet(outboxIdFor(i.mid, i.peer)); return !!(ob && ob.state === 'sent' && ob.relayEventId); } catch { return false; }   // the relay accepted it; only the ledger stamp is missing (read, never repaired here)
}
// What may a2a_send do with this grant NOW? -> { mode: 'normal', grant } (an ordinary grant, or a bound one: the grant comes back with its tid) | { mode: 'create', grant } (the first call may create the thread) | { mode: 'spent', why }
export function effectiveGrant(project, grant) {
  if (!grant.genesis) return { mode: 'normal', grant };
  const r = readGenesis(project, grant.grantId);
  if (r.kind === 'missing') return { mode: 'create', grant };
  if (r.kind === 'corrupt') return { mode: 'spent', why: 'genesis_record_unreadable' };
  if (r.rec.peer !== grant.peer || r.rec.topic !== grant.genesis.topic || r.rec.grantHash !== grantFingerprint(grant)) return { mode: 'spent', why: 'genesis_record_mismatch' };
  if (r.rec.state === 'bound') return reconciled(project, r.rec) ? { mode: 'normal', grant: { ...grant, tid: r.rec.tid } } : { mode: 'spent', why: 'genesis_unreconciled' };
  return { mode: 'spent', why: r.rec.state === 'claimed' ? 'genesis_in_progress' : 'genesis_dismissed' };
}
// Does intent `i` still match what the grant allows as to its THREAD? -> null | reason. A plain grant: the intent's tid is the grant's. A new-thread grant: the creating intent (`i.genesis`) is the one that owns the
// claim (or no claim yet); every other intent needs the BOUND record's tid.
export function tidProblem(project, g, i) {
  if (!g.genesis) return g.tid === i.tid && !i.genesis ? null : 'tid';
  const r = readGenesis(project, g.grantId); if (r.kind === 'corrupt') return 'genesis_record_unreadable';
  if (r.kind === 'ok' && r.rec.grantHash !== grantFingerprint(g)) return 'genesis_grant_changed';
  if (i.genesis) {
    if (i.genesis.topic !== g.genesis.topic) return 'topic';
    if (r.kind === 'missing') return i.state === 'intent' || i.state === 'materializing' ? null : 'genesis_record_missing';
    if (r.rec.sendId !== i.sendId) return 'genesis_taken';
    if (i.state === 'materialized') return r.rec.state === 'bound' && r.rec.tid === i.tid && r.rec.mid === i.mid ? null : 'genesis_not_bound';
    return null;
  }
  return r.kind === 'ok' && r.rec.state === 'bound' && r.rec.tid === i.tid && reconciled(project, r.rec) ? null : 'genesis_not_bound';
}
// doctor / show lines about new-thread grants (read-only)
export function genesisNotes(project, grants) {
  const notes = [];
  for (const g of grants) if (g.genesis) {
    const r = readGenesis(project, g.grantId); const tag = `${g.label}/${g.grantId.slice(0, 8)}`;
    notes.push({ code: 'proactive_genesis', detail: `${tag} ${r.kind === 'ok' ? `${r.rec.state}${r.rec.tid ? ` tid ${r.rec.tid.slice(0, 8)}` : ''}` : r.kind === 'missing' ? 'not yet created' : `UNREADABLE (${r.problem})`}` });
  }
  return notes;
}
