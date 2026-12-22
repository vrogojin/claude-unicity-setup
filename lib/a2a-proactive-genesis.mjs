// a2a-proactive-genesis.mjs — the per-grant JOURNAL of the proactive send (docs/a2a-proactive-send.md "Journal and fault model").
//
// ONE strictly durable record per grant, `proactive/genesis-<grantId>.json`, written by `allow` (create-once, file AND directory fsync, nothing swallowed). It holds the immutable TERMS of the grant (peer, topic,
// caller, caps, expiry, binding) and a one-way STATE. Every consumer (operator CLI, MCP admission, worker) moves it only through `advance`: one compare-and-set under one lock.
//     granted -> submitted{text,turn} -> built{tid,mid,signed bytes} -> publishing{nonce,event id} -> sent | unknown | rejected         `revoked` / `closed`: reachable before `publishing`, absorbing
// POSITIVE AUTHORITY: a grant authorizes anything only while its record exists, parses strictly, carries the fingerprint of the policy grant and is neither revoked nor closed. Missing, corrupt or mismatched
// means NO authority, never "fresh". A new-thread grant is ONE message: after `sent` it is spent. Nothing here touches the network or the identity key.

import { readFileSync, readdirSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Inbox, inboxRootFor, fsyncDirStrict } from './a2a-inbox.mjs';
import { createOnceFileEx } from './a2a-bridge-lib.mjs';
import { grantFingerprint } from './a2a-proactive.mjs';
import { proactiveDirOf, replaceStateFile } from './a2a-proactive-store.mjs';

const HEX64 = /^[0-9a-f]{64}$/; const HEX16 = /^[0-9a-f]{16}$/; const HEX32 = /^[0-9a-f]{32}$/;
export const STATES = Object.freeze(['granted', 'submitted', 'built', 'publishing', 'sent', 'unknown', 'rejected', 'revoked', 'closed']);
// the ONLY legal moves (sent -> sent = stamp of the projection)
const NEXT = { granted: ['submitted', 'revoked', 'closed'], submitted: ['built', 'revoked', 'closed'], built: ['publishing', 'revoked', 'closed'], publishing: ['sent', 'unknown', 'rejected'], sent: ['sent'], unknown: [], rejected: [], revoked: [], closed: [] };
export const journalFileOf = (project, grantId) => join(proactiveDirOf(project), `genesis-${grantId}.json`);
const KEYS = new Set(['v', 'grantId', 'termsHash', 'terms', 'seq', 'state', 'at', 'submitted', 'built', 'publishing', 'outcome', 'projectedAt', 'reason']);
const TERMS = new Set(['peer', 'topic', 'self', 'bindingId', 'caller', 'limits', 'expiresAt', 'createdAt', 'route', 'label', 'genesis']);
const jerr = (code) => Object.assign(new Error(`proactive journal: ${code}`), { code });
function problem(r, grantId) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return 'not an object';
  for (const k of Object.keys(r)) if (!KEYS.has(k)) return `unknown key ${k}`;
  if (r.v !== 2 || r.grantId !== grantId || !HEX16.test(r.grantId) || !HEX64.test(r.termsHash) || !Number.isInteger(r.seq) || r.seq < 0 || !STATES.includes(r.state)) return 'shape';
  const t = r.terms; if (!t || typeof t !== 'object' || Object.keys(t).some((k) => !TERMS.has(k)) || !HEX64.test(t.peer) || !HEX64.test(t.self) || typeof t.genesis !== 'boolean' || (t.genesis && typeof t.topic !== 'string')) return 'terms';
  const past = (s) => ['built', 'publishing', 'sent', 'unknown', 'rejected'].includes(s);
  if (r.state === 'submitted' || past(r.state)) { const s = r.submitted; if (!s || !HEX32.test(s.sendId) || typeof s.text !== 'string' || !HEX64.test(s.textSha)) return 'submitted'; }
  if (past(r.state)) { const b = r.built; if (!b || !HEX64.test(b.mid) || b.tid !== b.mid || typeof b.json !== 'string') return 'built'; }
  if (['publishing', 'sent', 'unknown', 'rejected'].includes(r.state) && !(r.publishing && HEX32.test(r.publishing.nonce))) return 'publishing';
  if (r.state === 'sent' && !(r.outcome && HEX64.test(r.outcome.eventId))) return 'outcome';
  return null;
}
// -> { kind: 'missing' } | { kind: 'corrupt', problem } | { kind: 'ok', rec }
export function readJournal(project, grantId) {
  const f = journalFileOf(project, grantId); let st;
  try { st = lstatSync(f); } catch (e) { return e && e.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'corrupt', problem: (e && e.code) || 'unreadable' }; }
  if (!st.isFile()) return { kind: 'corrupt', problem: 'not a regular file' };
  let rec; try { rec = JSON.parse(readFileSync(f, 'utf-8')); } catch { return { kind: 'corrupt', problem: 'unparsable' }; }
  const p = problem(rec, grantId); return p ? { kind: 'corrupt', problem: p } : { kind: 'ok', rec };
}
export function listJournals(project) {
  try { return readdirSync(proactiveDirOf(project)).map((n) => /^genesis-([0-9a-f]{16})\.json$/.exec(n)).filter(Boolean).map((m) => m[1]); } catch (e) { if (e && e.code === 'ENOENT') return []; throw e; }
}
// `allow`: create-once, strictly durable. THROWS when one already exists (a grant id is never re-initialized) or the write is not durable.
export function createJournal(project, grant, now = Date.now()) {
  const dir = proactiveDirOf(project); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const terms = { peer: grant.peer, topic: grant.genesis ? grant.genesis.topic : null, self: grant.self, bindingId: grant.bindingId ?? null, caller: grant.caller, limits: grant.limits, expiresAt: grant.expiresAt, createdAt: grant.createdAt, route: grant.route, label: grant.label, genesis: !!grant.genesis };
  const rec = { v: 2, grantId: grant.grantId, termsHash: grantFingerprint(grant), terms, seq: 0, state: 'granted', at: new Date(now).toISOString() };
  const p = problem(rec, grant.grantId); if (p) throw jerr(`invalid: ${p}`);
  const r = createOnceFileEx(journalFileOf(project, grant.grantId), JSON.stringify(rec));
  if (!r.created) throw jerr('exists'); if (r.durable === false) throw jerr('not_durable'); fsyncDirStrict(dir);
  return rec;
}
// THE transition: compare-and-set on the current state under one lock, strictly durable. `pre(rec)` may veto (-> reason string) INSIDE the lock, so a revoke cannot interleave. THROWS on any mismatch.
export function advance(project, grantId, from, to, patch = {}, { pre = null, now = Date.now } = {}) {
  return new Inbox(inboxRootFor(project)).withLock(`genesis-${grantId}`, () => {
    const r = readJournal(project, grantId); if (r.kind !== 'ok') throw jerr(`journal_${r.kind}`);
    const rec = r.rec; if (rec.state !== from) throw jerr(`state_${rec.state}`);
    if (!NEXT[from].includes(to)) throw jerr(`illegal_${from}_${to}`);
    if (pre) { const why = pre(rec); if (why) throw jerr(String(why)); }
    const { state: _s, seq: _q, v: _v, grantId: _g, terms: _t, termsHash: _h, ...ok } = patch;
    const next = { ...rec, ...ok, state: to, seq: rec.seq + 1, at: new Date(now()).toISOString() }; const p = problem(next, grantId); if (p) throw jerr(`invalid: ${p}`);
    replaceStateFile(project, journalFileOf(project, grantId), JSON.stringify(next)); fsyncDirStrict(proactiveDirOf(project));
    return next;
  });
}
// What the policy grant may do NOW: null | reason. The journal must exist, match the grant's fingerprint and not be revoked / closed.
export function authorityProblem(project, g) {
  const r = readJournal(project, g.grantId); if (r.kind !== 'ok') return `journal_${r.kind}`;
  if (r.rec.termsHash !== grantFingerprint(g)) return 'journal_terms'; if (r.rec.state === 'revoked' || r.rec.state === 'closed') return `journal_${r.rec.state}`; return null;
}
// `revoke`: end a grant before it publishes. -> { id, state, late } (late = it was already publishing / sent / unknown / rejected: nothing to revoke, the operator must know)
export function revokeJournal(project, grantId, now = Date.now()) {
  for (let k = 0; k < 3; k++) {   // a concurrent advance moves the state between read and CAS: re-read (bounded, no lock beyond advance)
    const r = readJournal(project, grantId); if (r.kind !== 'ok') throw jerr(`journal_${r.kind}`);
    const s = r.rec.state; if (s === 'revoked' || s === 'closed') return { id: grantId, state: s, late: false };
    if (!NEXT[s].includes('revoked')) return { id: grantId, state: s, late: true };
    try { advance(project, grantId, s, 'revoked', { reason: 'operator_revoke' }, { now: () => now }); return { id: grantId, state: 'revoked', late: false }; } catch (e) { if (!/^state_|^illegal_/.test(String(e.code))) throw e; }
  }
  throw jerr('busy');
}
export function journalNotes(project) {
  return listJournals(project).map((id) => { const r = readJournal(project, id); return { code: 'proactive_journal', detail: `${id.slice(0, 8)} ${r.kind === 'ok' ? `${r.rec.state}${r.rec.built ? ` tid ${r.rec.built.tid.slice(0, 8)}` : ''}` : `UNREADABLE (${r.kind}${r.problem ? `: ${r.problem}` : ''})`}` }; });
}
