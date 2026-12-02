#!/usr/bin/env node
// a2a-thread-cli.mjs — operator view of A2A threads (docs/a2a-threads.md). Zero npm deps.
//
//   node a2a-thread-cli.mjs <command> [--project DIR] [--json]
//     list [--with <peer>]              every thread (or only those a peer takes part in): topic, participants, messages, heads, gaps
//     show <tid|prefix> [--text]        topological view (mid8, author8, ts, kind, state, flags); --text adds excerpts <= 200 chars
//     gaps [tid|prefix]                 placeholders (cited-but-missing messages): mid8, citedBy, firstReferencedAt, lost
//     pending                           undelivered (mid, recipient) pairs with age/attempts
//     resend [--tid T] [--all]          re-arm + send pending/failed pairs (identical bytes, never a new outbox record);
//                                       --all also re-sends pairs awaiting a receipt
//     release <outboxId> --reviewed     operator release of a content_guard_quarantine record: RE-SCREENS the text now; re-arms it
//                                       (pending) only if the guard passes, else changes nothing. Never bypasses the guard.
//     peer <hex|npub|name> --capable|--legacy    record whether a peer speaks threads
//     verify <tid|prefix>               re-validate every stored message (read-only)
// Exit: 0 ok · 2 usage/refusal (or resend left a recipient undelivered) · 3 not found · 4 verify found problems.
// Message text is printed ONLY by `show --text`; nothing prints keys.

import { realpathSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ThreadGraph, validateEnvelope } from './a2a-thread.mjs';
import { GUARD_HELD_REASON, guardOutboxRecord } from './a2a-outbound-guard.mjs';
import { openStores, ledgerStateOf, resolvePeer, sendOutboxIds, outboxIdFor, relaysFor, readSelfHex, readThreadConfig, isThreadOutbox, makeCanSendTo } from './a2a-thread-runtime.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BOOL = new Set(['json', 'text', 'capable', 'legacy', 'all', 'reviewed']);

export function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { const k = argv[i].slice(2); if (BOOL.has(k)) o[k] = true; else { o[k] = argv[i + 1]; i++; } } else o._.push(argv[i]);
  }
  return o;
}

const m8 = (h) => String(h || '').slice(0, 8);
const iso = (ms) => { try { return new Date(ms).toISOString(); } catch { return String(ms); } };
const CTRL = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]+', 'g');
const excerpt = (t) => String(t ?? '').replace(CTRL, ' ').trim().slice(0, 200);

function loadGraph(store, tid) {
  const errors = []; const recs = store.listMessages(tid, errors);
  const g = new ThreadGraph(tid);
  for (const r of recs) g.addMessage(r.msg);
  return { g, recs, errors };
}

function resolveTid(store, q) {
  const all = store.listThreads(); const p = String(q || '').toLowerCase();
  if (!/^[0-9a-f]{4,64}$/.test(p)) return { err: 2, msg: `bad thread id "${q}" (hex, unique prefix allowed)` };
  const m = all.filter((t) => t.startsWith(p));
  if (!m.length) return { err: 3, msg: `no such thread: ${q}` };
  if (m.length > 1) return { err: 2, msg: `thread prefix ${q} is ambiguous (${m.length} matches)` };
  return { tid: m[0] };
}

function placeholderRows(store, tid, g, nowMs) {
  const file = store.loadPlaceholders(tid) || {};
  const byMid = new Map();
  for (const p of g.placeholders()) byMid.set(p.mid, { mid: p.mid, citedBy: p.citedBy });
  for (const mid of Object.keys(file)) if (!byMid.has(mid) && !g.has(mid) && !file[mid]?.arrivedAt) byMid.set(mid, { mid, citedBy: Array.isArray(file[mid]?.citedBy) ? file[mid].citedBy : [] });
  return [...byMid.values()].map((p) => {
    const f = file[p.mid] || {};
    const lost = f.lost === true || (typeof f.deadline === 'number' && f.deadline <= nowMs) || (typeof f.lostAt === 'number' && f.lostAt > 0);
    return { tid, mid: p.mid, citedBy: p.citedBy, firstReferencedAt: f.firstReferencedAt ?? null, lost };
  });
}

export async function runCli(argv, { out = (s) => process.stdout.write(s + '\n'), err = (s) => process.stderr.write(s + '\n'), now = () => Date.now(), send, canSendTo, guard, afterOutboxRelease } = {}) {
  const a = parseArgs(argv); const cmd = a._.shift();
  const project = resolve(a.project || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const hooksDir = join(project, '.claude', 'hooks');
  const emit = (obj, human) => out(a.json ? JSON.stringify(obj) : human);
  const usage = () => { err('usage: a2a-thread <list|show <tid>|gaps [tid]|pending|resend [--tid T] [--all]|release <outboxId> --reviewed|peer <peer> --capable|--legacy|verify <tid>> [--project DIR] [--json]'); return 2; };
  if (!cmd || !['list', 'show', 'gaps', 'pending', 'resend', 'release', 'peer', 'verify'].includes(cmd)) return usage();
  let st; try { st = openStores(project); } catch (e) { err(`a2a-thread: cannot open the thread store: ${e.message}`); return 2; }
  const { store, inbox } = st;
  let selfHex = null; try { selfHex = readSelfHex(project); } catch {}

  if (cmd === 'list') {
    let withHex = null;
    if (Object.prototype.hasOwnProperty.call(a, 'with')) {
      if (typeof a.with !== 'string' || !a.with || a.with.startsWith('--')) { err('a2a-thread: --with needs a peer (hex, npub or registry name)'); return 2; }
      try { const { resolvePeer } = await import('./a2a-thread-runtime.mjs'); withHex = resolvePeer(project, hooksDir, String(a.with)); } catch {}
      if (!withHex) { err(`a2a-thread: cannot resolve "${a.with}" (hex, npub or registry name)`); return 2; }
    }
    const rows = store.listThreads().map((tid) => {
      const { g, recs } = loadGraph(store, tid);
      const ph = placeholderRows(store, tid, g, now());
      const last = recs.length ? recs[recs.length - 1].msg.ts : null;
      return { tid, topic: g.topic() || (store.getThread(tid)?.topic ?? ''), participants: g.participants().length, messages: g.size(), heads: g.heads().length, gaps: ph.length, lost: ph.filter((p) => p.lost).length, lastTs: last, genesisKnown: g.genesisKnown(), _parts: [...new Set([...g.participants(), ...recs.map((r) => r.msg.author), ...recs.flatMap((r) => r.msg.to || [])])] };
    }).filter((r) => !withHex || r._parts.includes(withHex)).map(({ _parts, ...r }) => r);
    emit({ threads: rows }, rows.length ? rows.map((r) => `${m8(r.tid)}  msgs=${r.messages} heads=${r.heads} gaps=${r.gaps}${r.lost ? `(${r.lost} lost)` : ''} parts=${r.participants}  ${r.lastTs ? iso(r.lastTs) : '-'}  ${r.topic}${r.genesisKnown ? '' : '  [genesis unknown]'}`).join('\n') : '(no threads)');
    return 0;
  }

  if (cmd === 'show' || cmd === 'verify') {
    if (!a._[0]) return usage();
    const r = resolveTid(store, a._[0]);
    if (r.err) { err(`a2a-thread: ${r.msg}`); return r.err; }
    const { g, recs, errors } = loadGraph(store, r.tid);
    if (cmd === 'show') {
      const order = g.topoOrder(); const rows = [];
      for (const mid of order) {
        const m = g.get(mid); const flags = [];
        if (m.genesis) flags.push('genesis');
        if (m.author === selfHex) flags.push('own');
        const missing = m.parents.filter((p) => !g.has(p)); if (missing.length) flags.push(`gap:${missing.length}`);
        if (m.re) flags.push(`re:${m8(m.re)}`);
        if (g.heads().includes(mid)) flags.push('head');
        const state = m.author === selfHex ? 'own' : (ledgerStateOf(inbox, m.author, mid) || 'not_delivered');
        const row = { mid, author: m.author, ts: m.ts, tsIso: iso(m.ts), kind: m.kind, state, flags, parents: m.parents, to: m.to };
        if (a.text) row.text = excerpt(m.text);
        rows.push(row);
      }
      const gaps = placeholderRows(store, r.tid, g, now());
      emit({ tid: r.tid, topic: g.topic(), participants: g.participants(), heads: g.heads(), messages: rows, gaps, unverified: g.unverified() },
        [`thread ${r.tid}  topic: ${g.topic() || '(genesis unknown)'}  participants: ${g.participants().map(m8).join(',')}`,
          ...rows.map((x) => `  ${m8(x.mid)}  ${m8(x.author)}  ${x.tsIso}  ${x.kind.padEnd(16)} ${x.state.padEnd(14)} ${x.flags.join(' ')}${x.text !== undefined ? `\n      | ${x.text}` : ''}`),
          ...gaps.map((p) => `  ?${m8(p.mid)}  MISSING  cited by ${p.citedBy.map(m8).join(',')}${p.lost ? '  (declared lost)' : ''}`)].join('\n'));
      return 0;
    }
    // verify — read-only
    const problems = errors.map((e) => ({ mid: e.mid, problem: `unreadable:${e.code}` }));
    for (const rec of recs) {
      const v = validateEnvelope(rec.raw);
      if (!v.ok) problems.push({ mid: rec.msg.mid, problem: `invalid:${v.reason}` });
      else {
        if (v.msg.mid !== rec.msg.mid) problems.push({ mid: rec.msg.mid, problem: 'mid_mismatch' });
        if (v.msg.tid !== r.tid) problems.push({ mid: rec.msg.mid, problem: 'wrong_thread' });
        if (v.msg.author !== rec.msg.author) problems.push({ mid: rec.msg.mid, problem: 'author_mismatch' });
      }
      const m = g.get(rec.msg.mid); if (m && g.checkRe(m) === 'bad') problems.push({ mid: rec.msg.mid, problem: 're_not_ancestor' });
    }
    if (!g.genesisKnown()) problems.push({ mid: null, problem: 'genesis_unknown' });
    for (const mid of g.unverified()) problems.push({ mid, problem: 'unverified_no_genesis' });
    const ok = problems.length === 0;
    emit({ tid: r.tid, ok, checked: recs.length, problems }, `${ok ? 'OK' : 'PROBLEMS'}: ${recs.length} message(s) checked in ${m8(r.tid)}${problems.map((p) => `\n  ${p.mid ? m8(p.mid) : '-'}  ${p.problem}`).join('')}`);
    return ok ? 0 : 4;
  }

  if (cmd === 'gaps') {
    let tids = store.listThreads();
    if (a._[0]) { const r = resolveTid(store, a._[0]); if (r.err) { err(`a2a-thread: ${r.msg}`); return r.err; } tids = [r.tid]; }
    const rows = [];
    for (const tid of tids) { const { g } = loadGraph(store, tid); rows.push(...placeholderRows(store, tid, g, now())); }
    emit({ gaps: rows }, rows.length ? rows.map((p) => `${m8(p.tid)}  ${m8(p.mid)}  citedBy=${p.citedBy.map(m8).join(',') || '-'}  firstReferencedAt=${p.firstReferencedAt ? iso(p.firstReferencedAt) : '-'}  lost=${p.lost}`).join('\n') : '(no gaps)');
    return 0;
  }

  if (cmd === 'pending') {
    const n = now();
    const rows = store.pendingRecipients().map((p) => ({ ...p, ageS: Math.max(0, Math.round((n - (p.since || n)) / 1000)) }));
    emit({ pending: rows }, rows.length ? rows.map((p) => `${m8(p.tid)}  ${m8(p.mid)} -> ${m8(p.recipient)}  ${p.state}  age=${p.ageS}s attempts=${p.attempts}`).join('\n') : '(nothing pending)');
    return 0;
  }

  if (cmd === 'resend' && a._[0] && !a.tid && !a.all) {
    // Supported re-arm of an exhausted `guard_unavailable` hold on a PLAIN (non-thread) reply/message: `a2a-thread.sh resend <outbox-id|msg-id>`
    // (id prefix ok). CAS on state held + lastError guard_unavailable: state -> pending, nextAttemptAt now, guardDeferrals cleared, attempts kept.
    const q = String(a._[0]).toLowerCase();
    if (!/^[0-9a-f]{6,64}$/.test(q)) { err('usage: a2a-thread resend <outboxId|msgId>'); return 2; }
    const plain = inbox.outboxList((x) => !isThreadOutbox(x) && (x.id.startsWith(q) || String(x.msgId || '').startsWith(q)));
    // Eligibility is decided BEFORE the ambiguity check: siblings that share the msgId (receipts, sent copies) never make a re-armable hold ambiguous.
    const hits = plain.filter((x) => x.state === 'held' && x.lastError === 'guard_unavailable');
    if (!plain.length) { err(`a2a-thread: no plain outbox record ${q} (thread messages: use resend --tid)`); return 3; }
    if (!hits.length) { const x = plain[0]; err(`a2a-thread: outbox ${m8(x.id)} is not held as guard_unavailable (state=${x.state}${x.lastError ? ' ' + x.lastError : ''}); nothing changed`); return 2; }
    if (hits.length > 1) { err(`a2a-thread: id ${q} is ambiguous`); return 2; }
    const o = hits[0]; let applied = false;
    inbox.outboxUpdate(o.id, (x) => {
      if (x.state !== 'held' || x.lastError !== 'guard_unavailable') return x;
      x.state = 'pending'; x.nextAttemptAt = Date.now(); delete x.guardDeferrals; delete x.lastError; delete x.sendingAt; delete x.claimToken; applied = true; return x;
    });
    if (!applied) { err(`a2a-thread: outbox ${m8(o.id)} is not held as guard_unavailable (state=${o.state}${o.lastError ? ' ' + o.lastError : ''}); nothing changed`); return 2; }
    err(`a2a-thread: AUDIT outbox ${m8(o.id)} re-armed from guard_unavailable; the worker pump re-screens and sends it`);
    emit({ rearmed: true, id: o.id }, `re-armed ${m8(o.id)} as pending (the worker re-screens it through the guard)`);
    return 0;
  }

  if (cmd === 'resend') {
    let tidFilter = null;
    if (a.tid) { const r = resolveTid(store, a.tid); if (r.err) { err(`a2a-thread: ${r.msg}`); return r.err; } tidFilter = r.tid; }
    const want = a.all ? ['pending', 'failed', 'relay_accepted'] : ['pending', 'failed'];
    const pairs = store.pendingRecipients().filter((p) => want.includes(p.state) && (!tidFilter || p.tid === tidFilter)).map((p) => ({ tid: p.tid, mid: p.mid, recipient: p.recipient, id: outboxIdFor(p.mid, p.recipient) }));
    // `held` recipients (lost authorization) count as DONE in the store, so pendingRecipients() no longer lists them: they are found
    // through their outbox record and re-armed ONLY when the recipient is an authorized `chat` peer again.
    const seen = new Set(pairs.map((p) => p.id));
    for (const o of inbox.outboxList((x) => x.state === 'held' && (x.lastError === 'recipient_not_authorized' || x.lastError === 'registry_unavailable' || x.lastError === 'guard_unavailable') && isThreadOutbox(x) && (!tidFilter || x.convId === tidFilter))) {
      if (!seen.has(o.id)) pairs.push({ tid: o.convId, mid: o.msgId, recipient: o.to, id: o.id });
    }
    const identityFile = join(project, '.claude', 'agent', 'identity.json');
    const helper = process.env.TEAM_SPHERE_HELPER || join(__dirname, 'sphere-helper.mjs');
    const can = canSendTo || makeCanSendTo({ project, hooksDir });
    const results = [];
    for (const p of pairs) {
      const cur = inbox.outboxList((x) => x.id === p.id)[0];
      const ck = cur && cur.state === 'held' && (cur.lastError === 'recipient_not_authorized' || cur.lastError === 'registry_unavailable' || cur.lastError === 'guard_unavailable') ? (typeof can.check === 'function' ? can.check(cur.to) : { ok: !!can(cur.to), reason: 'recipient_not_authorized' }) : null;
      if (ck && !ck.ok) {   // still not authorized (or registry unreadable): leave it held, never claim/send
        results.push({ tid: p.tid, mid: p.mid, to: cur.to, relayAccepted: false, held: true, error: ck.reason }); continue;
      }
      const [r] = await sendOutboxIds({ rt: { inbox, store, project, hooksDir }, ids: [p.id], helper, identityFile, relays: relaysFor(project), states: a.all ? ['pending', 'failed', 'held', 'sent'] : ['pending', 'failed', 'held'], send, canSendTo: can });
      results.push({ tid: p.tid, mid: p.mid, ...r, to: r.to || p.recipient });
    }
    const bad = results.filter((r) => !r.relayAccepted).length;
    emit({ resent: results, failed: bad }, results.length ? results.map((r) => `${m8(r.mid)} -> ${m8(r.to)}  ${r.relayAccepted ? 'relay-accepted' : 'FAILED: ' + r.error}`).join('\n') : '(nothing to resend)');
    return bad ? 2 : 0;
  }

  if (cmd === 'release') {
    const q = String(a._[0] || '').toLowerCase();
    if (!/^[0-9a-f]{6,64}$/.test(q) || a.reviewed !== true) { err('usage: a2a-thread release <outboxId> --reviewed   (you must have reviewed the held text yourself)'); return 2; }
    const hits = inbox.outboxList((x) => x.id === q || x.id.startsWith(q));
    if (!hits.length) { err(`a2a-thread: no outbox record ${q}`); return 3; }
    if (hits.length > 1) { err(`a2a-thread: outbox id prefix ${q} is ambiguous`); return 2; }
    const o = hits[0];
    const gen0 = o.holdGen || 0;   // hold generation captured BEFORE screening: a re-quarantine meanwhile bumps it and the CAS below refuses
    if (o.state !== 'held' || o.lastError !== GUARD_HELD_REASON) { err(`a2a-thread: outbox ${m8(o.id)} is not held by the content guard (state=${o.state})`); return 2; }
    const v = (guard || ((x) => guardOutboxRecord({ project, hooksDir, o: x })))(o);   // re-screen NOW; the guard is never bypassed
    if (!v.allow) { err(`a2a-thread: the outbound content guard STILL blocks outbox ${m8(o.id)} (${v.reason}); nothing changed`); emit({ released: false, id: o.id, reason: v.reason }, `NOT released: guard still blocks ${m8(o.id)}`); return 2; }
    // Holds are applied under the manifest lock `mf-<mid>` with the outbox record lock taken INSIDE it (holdWithManifest); the release below
    // takes the same locks in the same order (mf first, then outbox) and re-arms the record with a compare-and-set on holdGen. A worker that
    // re-quarantines it is therefore totally ordered against us: either its hold runs after both of our writes (and re-holds both), or before
    // (and the CAS below refuses). The manifest is only touched when it is currently `held`.
    // LOCK ORDER (same as the thread service / worker): thread lock -> manifest lock `mf-<mid>` -> outbox record lock; never outbox -> manifest.
    let applied = false;
    let ev = null; try { ev = JSON.parse(o.body); } catch {}
    const rearm = () => inbox.outboxUpdate(o.id, (x) => {
      if (x.state !== 'held' || x.lastError !== GUARD_HELD_REASON || (x.holdGen || 0) !== gen0) return x;   // compare-and-set: someone changed it meanwhile
      x.state = 'pending'; delete x.lastError; delete x.sendingAt; delete x.claimToken; delete x.guardDeferrals; x.releasedAt = new Date().toISOString(); x.releasedBy = 'operator_cli_reviewed'; applied = true; return x;
    });
    if (ev?.thread?.tid && ev.id) {
      inbox.withLock(`mf-${ev.id}`, () => {
        rearm();
        if (applied) { try { const man = store.getOutManifest(ev.thread.tid, ev.id); if (man?.state?.[o.to]?.state === 'held') store.markRecipient(ev.thread.tid, ev.id, o.to, 'pending', {}, { locked: true }); } catch {} }
      });
    } else rearm();
    if (!applied) { err(`a2a-thread: a newer hold was applied or the record changed concurrently; nothing released (outbox ${m8(o.id)})`); return 2; }
    if (afterOutboxRelease) afterOutboxRelease(o);   // test fault point
    err(`a2a-thread: AUDIT outbox ${m8(o.id)} released from content_guard_quarantine by operator (--reviewed); guard re-screen passed; re-armed as pending`);
    emit({ released: true, id: o.id }, `released ${m8(o.id)}: re-armed as pending (the worker pump or "a2a-thread.sh resend" will send it)`);
    return 0;
  }

  if (cmd === 'peer') {
    if (!a._[0] || (!a.capable && !a.legacy) || (a.capable && a.legacy)) return usage();
    const h = resolvePeer(project, hooksDir, a._[0]);
    if (!h) { err(`a2a-thread: cannot resolve "${a._[0]}" (hex, npub or registry name)`); return 3; }
    const p = store.setPeer(h, { capable: !!a.capable });
    emit({ peer: h, capable: p.capable }, `${m8(h)} marked ${p.capable ? 'thread-capable' : 'legacy'}`);
    return 0;
  }
  return usage();
}

function isMain() { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } }
if (isMain()) {
  runCli(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(`a2a-thread: ${e.message}`); process.exit(2); });
}
// (readThreadConfig re-exported for callers that want the same config view)
export { readThreadConfig };
