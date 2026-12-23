// a2a-proactive-genesis.mjs — the JOURNAL of the one-shot new-thread grant (`allow --new-thread`; docs/a2a-proactive-send.md "Journal and fault model"). Ordinary grants do not use it.
//
// ONE strictly durable record per new-thread grant, `proactive/genesis-<grantId>.json`, written by `allow` (create-once, file AND directory fsync, nothing swallowed) BEFORE the policy file. It holds the
// immutable TERMS (peer, topic, caller, caps, expiry, binding, who) and a one-way STATE; every consumer (operator CLI, MCP admission, worker) moves it only through `advance`: one compare-and-set under one lock.
//     granted -> submitted{text,ts} -> built{tid,mid,signed bytes} -> publishing{nonce,owner} -> sent | unknown | rejected           `revoked` / `closed`: before `publishing`, absorbing
// HASH CHAIN, verified on EVERY read: terms -> termsHash (the grant fingerprint) ; submitted.text -> textSha ; built.json == the envelope the terms and the text imply (author, topic, two participants, text,
// thread id = message id). A record that does not verify is corrupt = NO authority. ENDED WITNESS: revoking or closing writes a create-once marker `proactive/revoked-<grantId>.json` BEFORE the journal changes;
// a restored older journal loses to it. POSITIVE AUTHORITY: journal verified + matches the policy grant + no marker + not revoked / closed. Missing, corrupt, mismatching = none.

import { readFileSync, readdirSync, lstatSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Inbox, inboxRootFor, fsyncDirStrict, dirCommitIsStrict } from './a2a-inbox.mjs';
import { createOnceFileEx } from './a2a-bridge-lib.mjs';
import { openSafeDir } from './a2a-safe-dir.mjs';
import { grantFingerprint, sha } from './a2a-proactive.mjs';
import { validateEnvelope } from './a2a-thread.mjs';
import { proactiveDirOf, replaceStateFile, readAudit } from './a2a-proactive-store.mjs';

const HEX64 = /^[0-9a-f]{64}$/; const HEX16 = /^[0-9a-f]{16}$/; const HEX32 = /^[0-9a-f]{32}$/;
export const STATES = Object.freeze(['granted', 'submitted', 'built', 'publishing', 'sent', 'unknown', 'rejected', 'revoked', 'closed']);
const NEXT = { granted: ['submitted', 'revoked', 'closed'], submitted: ['built', 'revoked', 'closed'], built: ['publishing', 'revoked', 'closed'], publishing: ['sent', 'unknown', 'rejected'], sent: ['sent'], unknown: [], rejected: [], revoked: [], closed: [] };   // sent -> sent = stamp of the projection
export const journalFileOf = (project, grantId) => join(proactiveDirOf(project), `genesis-${grantId}.json`);
export const endedFileOf = (project, grantId) => join(proactiveDirOf(project), `revoked-${grantId}.json`);
const KEYS = new Set(['v', 'grantId', 'termsHash', 'terms', 'seq', 'state', 'at', 'submitted', 'built', 'publishing', 'outcome', 'projectedAt', 'reason']);
const TERMS = new Set(['peer', 'topic', 'self', 'bindingId', 'caller', 'limits', 'expiresAt', 'createdAt', 'createdBy', 'route', 'label']);
const jerr = (code) => Object.assign(new Error(`proactive journal: ${code}`), { code });
// the policy grant the terms stand for (what `grantFingerprint` hashes)
const grantOfTerms = (r) => ({ grantId: r.grantId, route: r.terms.route, label: r.terms.label, self: r.terms.self, bindingId: r.terms.bindingId, peer: r.terms.peer, genesis: { topic: r.terms.topic }, tid: null, caller: r.terms.caller, limits: r.terms.limits, expiresAt: r.terms.expiresAt, createdAt: r.terms.createdAt, createdBy: r.terms.createdBy });
// does the stored signed envelope equal what the terms and the submitted text imply? -> null | reason
function builtProblem(r) {
  const b = r.built; const v = validateEnvelope(b.json, { transportSender: r.terms.self }); if (!v.ok) return 'built_invalid'; const m = v.msg;
  const parts = [r.terms.self, r.terms.peer].sort(); const okParts = Array.isArray(m.participants) && m.participants.length === 2 && [...m.participants].sort().every((x, i) => x === parts[i]);
  if (m.mid !== b.mid || m.tid !== b.tid || !m.genesis || m.author !== r.terms.self || m.topic !== r.terms.topic || !okParts || !Array.isArray(m.to) || m.to.length !== 1 || m.to[0] !== r.terms.peer || m.text !== r.submitted.text || m.ts !== r.submitted.ts) return 'built_mismatch';
  return null;
}
function problem(r, grantId) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return 'not an object';
  for (const k of Object.keys(r)) if (!KEYS.has(k)) return `unknown key ${k}`;
  if (r.v !== 2 || r.grantId !== grantId || !HEX16.test(r.grantId) || !HEX64.test(r.termsHash) || !Number.isInteger(r.seq) || r.seq < 0 || !STATES.includes(r.state)) return 'shape';
  const t = r.terms; if (!t || typeof t !== 'object' || Object.keys(t).some((k) => !TERMS.has(k)) || !HEX64.test(t.peer) || !HEX64.test(t.self) || typeof t.topic !== 'string' || typeof t.createdBy !== 'string') return 'terms';
  if (grantFingerprint(grantOfTerms(r)) !== r.termsHash) return 'terms_hash';
  const past = (s) => ['built', 'publishing', 'sent', 'unknown', 'rejected'].includes(s);
  if (r.state === 'submitted' || past(r.state) || r.submitted) { const s = r.submitted; if (!s || !HEX32.test(s.sendId) || typeof s.text !== 'string' || s.textSha !== sha(s.text) || !Number.isInteger(s.ts)) return 'submitted'; }
  if (past(r.state) || r.built) { const b = r.built; if (!b || !HEX64.test(b.mid) || b.tid !== b.mid || typeof b.json !== 'string' || !r.submitted) return 'built'; const bp = builtProblem(r); if (bp) return bp; }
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
// The ENDED witness (create-once, strict): THROWS unless it exists and is durable. An unreadable marker counts as ended.
export function markEnded(project, grantId, reason, now = Date.now()) {
  const dir = proactiveDirOf(project); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const r = createOnceFileEx(endedFileOf(project, grantId), JSON.stringify({ v: 1, grantId, reason, at: new Date(now).toISOString()}));
  if (r.created && r.durable === false && dirCommitIsStrict()) throw jerr('not_durable'); fsyncDirStrict(dir);
}
export const isEnded = (project, grantId) => { try { statSync(endedFileOf(project, grantId)); return true; } catch (e) { return !(e && e.code === 'ENOENT'); } };
// `allow`: create-once, strictly durable. THROWS when one already exists (a grant id is never re-initialized) or the write is not durable.
export function createJournal(project, grant, now = Date.now()) {
  const dir = proactiveDirOf(project); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const terms = { peer: grant.peer, topic: grant.genesis.topic, self: grant.self, bindingId: grant.bindingId ?? null, caller: grant.caller, limits: grant.limits, expiresAt: grant.expiresAt, createdAt: grant.createdAt, createdBy: grant.createdBy, route: grant.route, label: grant.label };
  const rec = { v: 2, grantId: grant.grantId, termsHash: grantFingerprint(grant), terms, seq: 0, state: 'granted', at: new Date(now).toISOString() };
  const p = problem(rec, grant.grantId); if (p) throw jerr(`invalid: ${p}`);
  const r = createOnceFileEx(journalFileOf(project, grant.grantId), JSON.stringify(rec));
  if (!r.created) throw jerr('exists'); if (r.durable === false && dirCommitIsStrict()) throw jerr('not_durable'); fsyncDirStrict(dir);
  return rec;
}
// THE transition: compare-and-set on the current state under one lock, strictly durable. `pre(rec)` may veto (-> reason string) INSIDE the lock, so a revoke cannot interleave. A move to revoked / closed writes the
// ENDED marker first. THROWS on any mismatch.
export function advance(project, grantId, from, to, patch = {}, { pre = null, now = Date.now } = {}) {
  return new Inbox(inboxRootFor(project)).withLock(`genesis-${grantId}`, () => {
    const r = readJournal(project, grantId); if (r.kind !== 'ok') throw jerr(`journal_${r.kind}`);
    const rec = r.rec; if (rec.state !== from) throw jerr(`state_${rec.state}`);
    if (!NEXT[from].includes(to)) throw jerr(`illegal_${from}_${to}`);
    if (['granted', 'submitted', 'built'].includes(from) && to !== 'revoked' && to !== 'closed' && isEnded(project, grantId)) throw jerr('ended');   // before the permit an ended marker wins over any restored journal; after it nothing can be undone
    if (pre) { const why = pre(rec); if (why) throw jerr(String(why)); }
    if (to === 'revoked' || to === 'closed') markEnded(project, grantId, patch.reason || to, now());
    const { state: _s, seq: _q, v: _v, grantId: _g, terms: _t, termsHash: _h, ...ok } = patch;
    const next = { ...rec, ...ok, state: to, seq: rec.seq + 1, at: new Date(now()).toISOString() }; const p = problem(next, grantId); if (p) throw jerr(`invalid: ${p}`);
    replaceStateFile(project, journalFileOf(project, grantId), JSON.stringify(next)); fsyncDirStrict(proactiveDirOf(project));
    return next;
  });
}
// What the policy grant may do NOW: null | reason.
export function authorityProblem(project, g) {
  if (isEnded(project, g.grantId)) return 'journal_ended';
  const r = readJournal(project, g.grantId); if (r.kind !== 'ok') return `journal_${r.kind}`;
  if (r.rec.termsHash !== grantFingerprint(g)) return 'journal_terms'; if (r.rec.state === 'revoked' || r.rec.state === 'closed') return `journal_${r.rec.state}`; return null;
}
// every new-thread grant id the store knows: journals, markers, the audit's `allow ... newThread` lines (the policy file is not needed)
export function knownGenesisIds(project, policyGrants = []) {
  const ids = new Set(listJournals(project)); try { for (const n of readdirSync(proactiveDirOf(project))) { const m = /^revoked-([0-9a-f]{16})\.json$/.exec(n); if (m) ids.add(m[1]); } } catch { /* no directory */ }
  for (const g of policyGrants) if (g.genesis) ids.add(g.grantId); for (const e of readAudit(project)) if (e.ev === 'allow' && e.newThread === true && /^[0-9a-f]{16}$/.test(e.grantId || '')) ids.add(e.grantId);
  return [...ids];
}
// `revoke`: end a grant before it publishes. The marker FIRST, then the journal. -> { id, state, late, missing }: `late` = already publishing / sent / unknown / rejected; `missing` = no journal (it existed once: the operator must know)
export function revokeJournal(project, grantId, now = Date.now()) {
  for (let k = 0; k < 3; k++) {   // a concurrent advance moves the state between read and CAS: re-read (bounded, no lock beyond advance)
    const r = readJournal(project, grantId); if (r.kind !== 'ok') { markEnded(project, grantId, 'operator_revoke', now); return { id: grantId, state: r.kind === 'missing' ? 'missing' : 'corrupt', late: false, missing: true }; }
    const s = r.rec.state; if (s === 'revoked' || s === 'closed') return { id: grantId, state: s, late: false };
    if (!NEXT[s].includes('revoked')) return { id: grantId, state: s, late: true };
    markEnded(project, grantId, 'operator_revoke', now);   // the independent witness FIRST (a journal restored later loses to it)
    try { advance(project, grantId, s, 'revoked', { reason: 'operator_revoke' }, { now: () => now }); return { id: grantId, state: 'revoked', late: false }; } catch (e) { if (!/^state_|^illegal_/.test(String(e.code))) throw e; }
  }
  throw jerr('busy');
}
// Retention (hourly, the worker): a journal and its marker that ended (terminal state) are removed after 2 x `days`; the text and the signed bytes do not live forever and the private-state check of `proactive/` stays bounded.
export function retainJournals(project, { now = Date.now(), days = Number(process.env.A2A_RETENTION_DAYS ?? 30) } = {}) {
  if (!(days > 0)) return 0; let n = 0; const dir = proactiveDirOf(project);
  for (const id of listJournals(project)) {
    const r = readJournal(project, id); if (r.kind !== 'ok' || !['sent', 'unknown', 'rejected', 'revoked', 'closed'].includes(r.rec.state) || now - Date.parse(r.rec.at) < 2 * days * 86400000) continue;
    const h = openSafeDir(dir, { root: inboxRootFor(project) }); try { unlinkSync(h.join(`genesis-${id}.json`)); n++; try { unlinkSync(h.join(`revoked-${id}.json`)); } catch { /* none */ } } finally { h.close(); }
  }
  return n;
}
export function journalNotes(project) {
  return listJournals(project).map((id) => { const r = readJournal(project, id); return { code: 'proactive_journal', detail: `${id.slice(0, 8)} ${r.kind === 'ok' ? `${r.rec.state}${r.rec.built ? ` tid ${r.rec.built.tid.slice(0, 8)}` : ''}${isEnded(project, id) ? ' (ended marker)' : ''}` : `UNREADABLE (${r.kind}${r.problem ? `: ${r.problem}` : ''})`}` }; });
}
