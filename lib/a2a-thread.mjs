// a2a-thread.mjs — PURE protocol core for A2A threads (design: docs/a2a-threads-design.md v2).
// No fs, no clock (callers inject `now`), no randomness. Only node: builtins + ./a2a-thread-crypto.mjs.
//
// REASON CODES (validateEnvelope / validateControl / strictParse). One code per rule:
//   strictParse:        too_large bad_json dup_key bad_surrogate bad_number too_deep trailing
//   envelope shape:     not_object no_thread_header(legacy) bad_thread_header alias_field unknown_key unknown_thread_key
//                       bad_a2a bad_kind bad_id bad_correlation correlation_mismatch bad_reply_label
//                       bad_receipts bad_text text_too_long bad_thread_version
//   header fields:      bad_author bad_tid bad_topic bad_participants bad_to bad_parents bad_re bad_skill bad_ts bad_sig
//   cross-field rules:  header_field_not_allowed (topic/participants on non-genesis)  genesis_has_parents
//                       bad_genesis_kind  genesis_tid_mismatch  author_not_participant  to_not_participant
//                       no_parents  too_many_parents  bad_merge_shape
//   identity/auth:      id_mismatch  sender_mismatch  bad_signature  too_large (serialized bytes)
//   control:            no_sender bad_rid bad_tid bad_heads bad_want bad_cursor bad_messages bad_part bad_kind unknown_key
// Thrown errors (commitOf/midOf/buildMessage) carry err.code with the same vocabulary.
//
// Resolved ambiguities (also reported to the owner): text limit counts UTF-16 code units; topic limit counts
// code points and rejects control/bidi-override/line-separator chars; control kinds are FLAT envelopes
// ({a2a:1, kind, rid, tid, ...}); ts is a claim (no clock-skew rule in v1).

import { sha256hex, pubkeyXOnly, schnorrSign, schnorrVerify } from './a2a-thread-crypto.mjs';

// Size and count ceilings of the thread protocol, derived from the measured NIP-17 wire limit.
export const LIMITS = Object.freeze({
  // Sendable ceilings, derived from the MEASURED NIP-17 limit (a body is gift-wrapped twice; NIP-44 caps the outer plaintext at 65535):
  // the SDK wraps a DM body iff bytes(JSON.stringify(body)) <= 40684 (the body is JSON-escaped once into the rumor). We keep >= 2.6 KB margin.
  //   MAX_ENVELOPE_BYTES / MAX_BATCH_BYTES  raw serialized size;  MAX_ENVELOPE_WIRE / MAX_BATCH_WIRE  bytes(JSON.stringify(body)) (quote-heavy
  //   text doubles under escaping, so the raw cap alone is not enough).
  MAX_ENVELOPE_BYTES: 30000, MAX_ENVELOPE_WIRE: 37000, MAX_BATCH_WIRE: 38000, NIP17_MEASURED_WIRE: 40684, MAX_TEXT_CHARS: 16000, MAX_TOPIC: 120, MIN_PARTICIPANTS: 2, MAX_PARTICIPANTS: 8,
  MAX_PARENTS: 16, MAX_WANT: 32, MAX_HEADS: 16, MAX_BATCH_BYTES: 34000, MAX_TS: 4102444800000,
});
const MAX_BATCH_MESSAGES = 64;
const MAX_BATCH_PARTS = 5;
const MAX_DEPTH = 16;
const KINDS = new Set(['a2a.message', 'a2a.reply', 'a2a.thread.merge']);
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const SKILL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const RID_RE = /^[A-Za-z0-9]{8,32}$/;
const CURSOR_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const BAD_TOPIC_CHARS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]');
const ALIASES = ['capability', 'skillId', 'method', 'message', 'task'];
const ENV_KEYS = new Set(['a2a', 'kind', 'id', 'correlationId', 'inReplyTo', 'receipts', 'text', 'thread']);
const THREAD_KEYS = new Set(['v', 'tid', 'author', 'topic', 'participants', 'to', 'parents', 're', 'skill', 'ts', 'sig']);

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isHex64 = (s) => typeof s === 'string' && HEX64.test(s);
const bytesOf = (s) => Buffer.byteLength(s, 'utf8');
// size of a DM body once JSON-escaped into the NIP-17 rumor (what the NIP-44 limit really counts)
export const wireBytes = (s) => Buffer.byteLength(JSON.stringify(s), 'utf8');
function fail(code, detail) { const e = new Error(detail ? `${code}: ${detail}` : code); e.code = code; return e; }
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------- strictParse
class ParseError extends Error { constructor(reason) { super(reason); this.reason = reason; } }

// Strict JSON parse for untrusted wire text: size, duplicate keys, lone surrogates, number and depth limits; returns {ok, value} or {ok:false, reason}.
export function strictParse(text, maxBytes = LIMITS.MAX_ENVELOPE_BYTES) {
  if (typeof text !== 'string') return { ok: false, reason: 'bad_json' };
  if (text.length > maxBytes || bytesOf(text) > maxBytes) return { ok: false, reason: 'too_large' };
  let i = 0;
  const n = text.length;
  const err = (r) => { throw new ParseError(r); };
  const ws = () => { while (i < n) { const c = text.charCodeAt(i); if (c === 32 || c === 9 || c === 10 || c === 13) i++; else break; } };
  const hex4 = () => {
    const h = text.slice(i, i + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(h)) err('bad_json');
    i += 4; return parseInt(h, 16);
  };
  function str() { // at opening quote
    i++;
    let out = '';
    for (;;) {
      if (i >= n) err('bad_json');
      const c = text.charCodeAt(i);
      if (c === 34) { i++; return out; }
      if (c < 0x20) err('bad_json');
      if (c === 92) {
        i++;
        if (i >= n) err('bad_json');
        const e = text[i++];
        switch (e) {
          case '"': out += '"'; break; case '\\': out += '\\'; break; case '/': out += '/'; break;
          case 'b': out += '\b'; break; case 'f': out += '\f'; break; case 'n': out += '\n'; break;
          case 'r': out += '\r'; break; case 't': out += '\t'; break;
          case 'u': {
            const u = hex4();
            if (u >= 0xd800 && u <= 0xdbff) {
              if (text[i] !== '\\' || text[i + 1] !== 'u') err('bad_surrogate');
              i += 2;
              const lo = hex4();
              if (lo < 0xdc00 || lo > 0xdfff) err('bad_surrogate');
              out += String.fromCharCode(u, lo);
            } else if (u >= 0xdc00 && u <= 0xdfff) err('bad_surrogate');
            else out += String.fromCharCode(u);
            break;
          }
          default: err('bad_json');
        }
        continue;
      }
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = text.charCodeAt(i + 1);
        if (!(d >= 0xdc00 && d <= 0xdfff)) err('bad_surrogate');
        out += text[i] + text[i + 1]; i += 2; continue;
      }
      if (c >= 0xdc00 && c <= 0xdfff) err('bad_surrogate');
      out += text[i++];
    }
  }
  function num() {
    const start = i;
    if (text[i] === '-') i++;
    if (i >= n || text[i] < '0' || text[i] > '9') err('bad_json');
    if (text[i] === '0') {
      i++;
      if (text[i] >= '0' && text[i] <= '9') err('bad_number');
    } else { while (i < n && text[i] >= '0' && text[i] <= '9') i++; }
    if (text[i] === '.' || text[i] === 'e' || text[i] === 'E') err('bad_number');
    const lit = text.slice(start, i);
    if (lit === '-0') err('bad_number');
    const digits = lit[0] === '-' ? lit.length - 1 : lit.length;
    if (digits > 16) { const b = BigInt(lit); const lim = 9007199254740991n; if (b > lim || b < -lim) err('bad_number'); }
    const v = Number(lit);
    if (!Number.isSafeInteger(v)) err('bad_number');
    return v;
  }
  function val(depth) {
    if (i >= n) err('bad_json');
    const c = text[i];
    if (c === '{') {
      if (depth + 1 > MAX_DEPTH) err('too_deep');
      i++;
      const o = {}; const seen = new Set();
      ws();
      if (text[i] === '}') { i++; return o; }
      for (;;) {
        ws();
        if (text[i] !== '"') err('bad_json');
        const k = str();
        if (seen.has(k)) err('dup_key');
        seen.add(k);
        ws();
        if (text[i] !== ':') err('bad_json');
        i++; ws();
        const v = val(depth + 1);
        Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return o; }
        err('bad_json');
      }
    }
    if (c === '[') {
      if (depth + 1 > MAX_DEPTH) err('too_deep');
      i++;
      const a = [];
      ws();
      if (text[i] === ']') { i++; return a; }
      for (;;) {
        ws();
        a.push(val(depth + 1));
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return a; }
        err('bad_json');
      }
    }
    if (c === '"') return str();
    if (c === '-' || (c >= '0' && c <= '9')) return num();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    return err('bad_json');
  }
  try {
    ws();
    const value = val(0);
    ws();
    if (i < n) err('trailing');
    return { ok: true, value };
  } catch (e) {
    if (e instanceof ParseError) return { ok: false, reason: e.reason };
    throw e;
  }
}

// ---------------------------------------------------------------- field normalisation / commit
function sortedUniqueHexList(v, code, min, max) {
  if (v === undefined || v === null) v = [];
  if (!Array.isArray(v) || v.length < min || v.length > max) throw fail(code, 'length');
  for (const x of v) if (!isHex64(x)) throw fail(code, 'hex');
  const s = [...v].sort(cmpStr);
  for (let k = 1; k < s.length; k++) if (s[k] === s[k - 1]) throw fail(code, 'duplicate');
  return s;
}

function normalizeFields(f) {
  if (!isObj(f)) throw fail('bad_kind', 'fields');
  if (!isHex64(f.author)) throw fail('bad_author');
  if (!KINDS.has(f.kind)) throw fail('bad_kind');
  const genesis = f.tid === null || f.tid === undefined || f.tid === 'genesis';
  if (!genesis && !isHex64(f.tid)) throw fail('bad_tid');
  const topic = f.topic === undefined || f.topic === null ? '' : f.topic;
  if (typeof topic !== 'string' || LONE_SURROGATE.test(topic) || BAD_TOPIC_CHARS.test(topic) || Array.from(topic).length > LIMITS.MAX_TOPIC) throw fail('bad_topic');
  const raw = f.participants === undefined || f.participants === null ? [] : f.participants;
  const participants = genesis
    ? sortedUniqueHexList(raw, 'bad_participants', LIMITS.MIN_PARTICIPANTS, LIMITS.MAX_PARTICIPANTS)
    : sortedUniqueHexList(raw, 'bad_participants', 0, 0);
  const to = sortedUniqueHexList(f.to, 'bad_to', 0, LIMITS.MAX_PARTICIPANTS - 1);
  if (to.includes(f.author)) throw fail('bad_to', 'author');
  const parents = sortedUniqueHexList(f.parents, 'bad_parents', 0, LIMITS.MAX_PARENTS);
  let re = f.re === undefined || f.re === null || f.re === '' ? '' : f.re;
  if (re !== '' && !isHex64(re)) throw fail('bad_re');
  const ts = f.ts;
  if (!Number.isSafeInteger(ts) || Object.is(ts, -0) || ts < 0 || ts > LIMITS.MAX_TS) throw fail('bad_ts');
  const skill = f.skill === undefined || f.skill === null ? '' : f.skill;
  if (typeof skill !== 'string' || (skill !== '' && !SKILL_RE.test(skill))) throw fail('bad_skill');
  const receipts = f.receipts === undefined ? true : f.receipts;
  if (typeof receipts !== 'boolean') throw fail('bad_receipts');
  const text = f.text === undefined || f.text === null ? '' : f.text;
  if (typeof text !== 'string' || LONE_SURROGATE.test(text)) throw fail('bad_text');
  if (text.length > LIMITS.MAX_TEXT_CHARS) throw fail('text_too_long');
  if (genesis) {
    if (parents.length) throw fail('genesis_has_parents');
    if (f.kind !== 'a2a.message') throw fail('bad_genesis_kind');
    if (re !== '') throw fail('bad_re', 'genesis');
    if (!participants.includes(f.author)) throw fail('author_not_participant');
    for (const t of to) if (!participants.includes(t)) throw fail('to_not_participant');
  } else {
    if (topic !== '') throw fail('header_field_not_allowed', 'topic');
    if (parents.length === 0) throw fail('no_parents');
    if (parents.length > LIMITS.MAX_PARENTS) throw fail('too_many_parents');
  }
  return { genesis, author: f.author, kind: f.kind, tid: genesis ? 'genesis' : f.tid, topic, participants, to, parents, re, ts, skill, receipts, text };
}

function commitFromNorm(n) {
  return [
    'a2a-thread/1',
    `author:${n.author}`,
    `kind:${n.kind}`,
    `tid:${n.tid}`,
    `topic:${Buffer.from(n.topic, 'utf8').toString('hex')}`,
    `participants:${n.participants.join(',')}`,
    `to:${n.to.join(',')}`,
    `parents:${n.parents.join(',')}`,
    `re:${n.re}`,
    `ts:${n.ts}`,
    `skill:${n.skill}`,
    `receipts:${n.receipts ? 1 : 0}`,
    `text:${sha256hex(Buffer.from(n.text, 'utf8'))}`,
    '',
  ].join('\n');
}

// The canonical signed commitment text of a message's fields.
export function commitOf(fields) { return commitFromNorm(normalizeFields(fields)); }
// Deterministic outbox record id for (message id, recipient), so a re-send never creates a second record.
export const outboxIdFor = (mid, to) => sha256hex(`${mid}|${to}`).slice(0, 32);   // an own message's outbox record id
// The message id: SHA-256 of the commitment, so it binds author, parents, text and everything else.
export function midOf(fields) { return sha256hex(commitOf(fields)); }

// ---------------------------------------------------------------- buildMessage
/** Builds and signs a thread message envelope: derives the author from the key, normalises the parents it is given (choosing them is the caller's job, see planParents), computes the content-addressed id and signs it. */
export function buildMessage({ privHex, kind, tid = null, topic = '', participants, to = [], parents, re, skill, ts, text = '', receipts = true } = {}) {
  const author = pubkeyXOnly(privHex);
  const fields = { author, kind, tid, topic, participants, to, parents, re, ts, skill, receipts, text };
  const norm = normalizeFields(fields);
  const mid = sha256hex(commitFromNorm(norm));
  const sig = schnorrSign(mid, privHex);
  const realTid = norm.genesis ? mid : norm.tid;
  const th = { v: 1, tid: realTid, author };
  if (norm.genesis) {
    if (norm.topic !== '') th.topic = norm.topic;
    th.participants = norm.participants;
  }
  th.to = norm.to;
  if (!norm.genesis) th.parents = norm.parents;
  if (norm.re !== '') th.re = norm.re;
  if (norm.skill !== '') th.skill = norm.skill;
  th.ts = norm.ts;
  th.sig = sig;
  const envelope = { a2a: 1, kind: norm.kind, id: mid, correlationId: realTid };
  if (norm.re !== '') envelope.inReplyTo = norm.re;
  envelope.receipts = norm.receipts;
  envelope.text = norm.text;
  envelope.thread = th;
  const json = JSON.stringify(envelope);
  if (bytesOf(json) > LIMITS.MAX_ENVELOPE_BYTES) throw fail('too_large', `${bytesOf(json)} bytes`);
  if (wireBytes(json) > LIMITS.MAX_ENVELOPE_WIRE) throw fail('too_large', `${wireBytes(json)} wire bytes (escaped)`);
  return { mid, tid: realTid, envelope, json, header: th };
}

// ---------------------------------------------------------------- validateEnvelope
const bad = (reason, extra) => ({ ok: false, reason, ...(extra || {}) });

// string or plain object -> strictly re-parsed top-level object (rejects non-integers, -0, lone surrogates, depth however the object was built)
function parseWireInput(input, maxBytes) {
  let raw;
  if (typeof input === 'string') raw = input;
  else if (isObj(input)) { try { raw = JSON.stringify(input); } catch { return bad('bad_json'); } if (raw === undefined) return bad('bad_json'); }
  else return bad('not_object');
  const p = strictParse(raw, maxBytes);
  if (!p.ok) return bad(p.reason);
  if (!isObj(p.value)) return bad('not_object');
  return { ok: true, obj: p.value, bytes: bytesOf(raw) };
}

function sortedHexWire(v, min, max) {
  if (!Array.isArray(v) || v.length < min || v.length > max) return false;
  for (let k = 0; k < v.length; k++) {
    if (!isHex64(v[k])) return false;
    if (k > 0 && !(v[k - 1] < v[k])) return false; // sorted + unique
  }
  return true;
}

// Validate an inbound thread envelope (shape, limits, id, signature, transport sender); returns {ok, ...} or a reason code.
export function validateEnvelope(input, { transportSender = null } = {}) {
  const pi = parseWireInput(input, LIMITS.MAX_ENVELOPE_BYTES);
  if (!pi.ok) return pi;
  const obj = pi.obj; const bytes = pi.bytes;
  if (!own(obj, 'thread')) return bad('no_thread_header', { legacy: true });
  for (const a of ALIASES) if (own(obj, a)) return bad('alias_field');
  for (const k of Object.keys(obj)) if (!ENV_KEYS.has(k)) return bad('unknown_key');
  const th = obj.thread;
  if (!isObj(th)) return bad('bad_thread_header');
  for (const a of ALIASES) if (own(th, a)) return bad('alias_field');
  for (const k of Object.keys(th)) if (!THREAD_KEYS.has(k)) return bad('unknown_thread_key');

  if (obj.a2a !== 1) return bad('bad_a2a');
  if (!KINDS.has(obj.kind)) return bad('bad_kind');
  if (!isHex64(obj.id)) return bad('bad_id');
  if (!isHex64(obj.correlationId)) return bad('bad_correlation');
  if (typeof obj.receipts !== 'boolean') return bad('bad_receipts');
  if (typeof obj.text !== 'string') return bad('bad_text');
  if (obj.text.length > LIMITS.MAX_TEXT_CHARS) return bad('text_too_long');
  if (th.v !== 1) return bad('bad_thread_version');
  if (!isHex64(th.author)) return bad('bad_author');
  if (!isHex64(th.tid)) return bad('bad_tid');
  if (own(th, 'topic') && (typeof th.topic !== 'string' || th.topic === '')) return bad('bad_topic');
  if (!own(th, 'to') || !sortedHexWire(th.to, 0, LIMITS.MAX_PARTICIPANTS - 1)) return bad('bad_to');
  if (own(th, 're') && !isHex64(th.re)) return bad('bad_re');
  if (own(th, 'skill') && (typeof th.skill !== 'string' || !SKILL_RE.test(th.skill))) return bad('bad_skill');
  if (!Number.isSafeInteger(th.ts) || th.ts < 0 || th.ts > LIMITS.MAX_TS) return bad('bad_ts');
  if (typeof th.sig !== 'string' || !HEX128.test(th.sig)) return bad('bad_sig');

  const genesis = !own(th, 'parents');
  if (genesis) {
    if (obj.kind !== 'a2a.message') return bad('bad_genesis_kind');
    if (!own(th, 'participants') || !sortedHexWire(th.participants, LIMITS.MIN_PARTICIPANTS, LIMITS.MAX_PARTICIPANTS)) return bad('bad_participants');
    if (own(th, 're')) return bad('bad_re');
  } else {
    if (own(th, 'participants') || own(th, 'topic')) return bad('header_field_not_allowed');
    if (!Array.isArray(th.parents)) return bad('bad_parents');
    if (th.parents.length === 0) return bad('no_parents');
    if (th.parents.length > LIMITS.MAX_PARENTS) return bad('too_many_parents');
    if (!sortedHexWire(th.parents, 1, LIMITS.MAX_PARENTS)) return bad('bad_parents');
  }
  // label consistency (cheap, before hashing)
  if (obj.correlationId !== th.tid) return bad('correlation_mismatch');
  if (own(th, 're')) { if (obj.inReplyTo !== th.re) return bad('bad_reply_label'); }
  else if (own(obj, 'inReplyTo') && obj.inReplyTo !== '') return bad('bad_reply_label');

  let norm; let mid;
  try {
    norm = normalizeFields({
      author: th.author, kind: obj.kind, tid: genesis ? null : th.tid, topic: own(th, 'topic') ? th.topic : '',
      participants: genesis ? th.participants : [], to: th.to, parents: genesis ? [] : th.parents,
      re: own(th, 're') ? th.re : '', ts: th.ts, skill: own(th, 'skill') ? th.skill : '', receipts: obj.receipts, text: obj.text,
    });
    mid = sha256hex(commitFromNorm(norm));
  } catch (e) { return bad(e.code || 'bad_json'); }
  if (obj.kind === 'a2a.thread.merge' && (obj.text !== '' || th.to.length !== 0 || norm.skill !== '' || norm.re !== '')) return bad('bad_merge_shape', { mid });
  if (genesis && th.tid !== mid) return bad('genesis_tid_mismatch', { mid });
  if (obj.id !== mid) return bad('id_mismatch', { mid });
  if (transportSender !== null && transportSender !== undefined && transportSender !== th.author) return bad('sender_mismatch', { mid });
  let sigOk = false;
  try { sigOk = schnorrVerify(th.sig, mid, th.author) === true; } catch { sigOk = false; }
  if (!sigOk) return bad('bad_signature', { mid });
  return {
    ok: true,
    msg: {
      mid, tid: th.tid, genesis, author: th.author, kind: obj.kind, topic: norm.topic, participants: norm.participants,
      to: norm.to, parents: norm.parents, re: norm.re === '' ? null : norm.re, skill: norm.skill, ts: norm.ts,
      text: obj.text, receipts: obj.receipts, sig: th.sig, bytes,
    },
  };
}

// ---------------------------------------------------------------- validateControl
/** Validate an inbound control message (sync/batch) from an authenticated transport sender; returns {ok, ...} or a reason code. */
export function validateControl(input, { transportSender = null } = {}) {
  if (!isHex64(transportSender)) return bad('no_sender');
  const pi = parseWireInput(input, LIMITS.MAX_BATCH_BYTES);
  if (!pi.ok) return pi;
  const obj = pi.obj;
  if (obj.a2a !== 1) return bad('bad_a2a');
  const sync = obj.kind === 'a2a.thread.sync';
  if (!sync && obj.kind !== 'a2a.thread.batch') return bad('bad_kind');
  const allowed = sync ? ['a2a', 'kind', 'rid', 'tid', 'heads', 'want', 'cursor'] : ['a2a', 'kind', 'rid', 'tid', 'messages', 'part', 'of', 'cursor'];
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) return bad('unknown_key');
  if (typeof obj.rid !== 'string' || !RID_RE.test(obj.rid)) return bad('bad_rid');
  if (!isHex64(obj.tid)) return bad('bad_tid');
  if (own(obj, 'cursor') && (typeof obj.cursor !== 'string' || !CURSOR_RE.test(obj.cursor))) return bad('bad_cursor');
  const ctl = { kind: obj.kind, rid: obj.rid, tid: obj.tid, sender: transportSender };
  if (own(obj, 'cursor')) ctl.cursor = obj.cursor;
  if (sync) {
    if (!own(obj, 'heads') || !sortedHexWire(obj.heads, 0, LIMITS.MAX_HEADS)) return bad('bad_heads');
    if (!own(obj, 'want') || !sortedHexWire(obj.want, 0, LIMITS.MAX_WANT)) return bad('bad_want');
    ctl.heads = obj.heads; ctl.want = obj.want;
  } else {
    if (!Array.isArray(obj.messages) || obj.messages.length < 1 || obj.messages.length > MAX_BATCH_MESSAGES) return bad('bad_messages');
    for (const m of obj.messages) if (!(typeof m === 'string' || isObj(m))) return bad('bad_messages');
    if (!Number.isSafeInteger(obj.part) || !Number.isSafeInteger(obj.of) || obj.part < 1 || obj.of < obj.part || obj.of > MAX_BATCH_PARTS) return bad('bad_part');
    ctl.messages = obj.messages; ctl.part = obj.part; ctl.of = obj.of;
  }
  return { ok: true, ctl };
}

// ---------------------------------------------------------------- ThreadGraph
class MinHeap {
  constructor(less) { this.a = []; this.less = less; }
  get size() { return this.a.length; }
  push(x) {
    const a = this.a; a.push(x); let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (this.less(a[i], a[p])) { [a[i], a[p]] = [a[p], a[i]]; i = p; } else break; }
  }
  pop() {
    const a = this.a; const top = a[0]; const last = a.pop();
    if (a.length) {
      a[0] = last; let i = 0;
      for (;;) {
        const l = 2 * i + 1; const r = l + 1; let m = i;
        if (l < a.length && this.less(a[l], a[m])) m = l;
        if (r < a.length && this.less(a[r], a[m])) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]]; i = m;
      }
    }
    return top;
  }
}

// In-memory causal graph of one thread: parents, heads, gaps and topological order, pure and clock-free.
export class ThreadGraph {
  constructor(tid) {
    this.tid = tid;
    this._msgs = new Map();        // accepted (genesis-verified) messages
    this._unverified = new Map();  // structurally valid, genesis not yet known
    this._children = new Map();    // parent mid -> Set(child mid) (parent may be absent)
    this._refs = new Map();        // referenced mid (parent or re) -> Set(citing mid)
    this._genesis = null;
  }

  _cmpMsg = (a, b) => { const x = this._msgs.get(a); const y = this._msgs.get(b); return x.ts - y.ts || cmpStr(a, b); };

  _check(msg) { // genesis-dependent rules; returns reason or null
    if (msg.genesis) return null;
    const g = this._genesis;
    if (!g.participants.includes(msg.author)) return 'not_participant';
    for (const t of msg.to) if (!g.participants.includes(t)) return 'to_not_participant';
    return null;
  }

  _store(msg) {
    this._msgs.set(msg.mid, msg);
    for (const p of msg.parents) {
      if (!this._children.has(p)) this._children.set(p, new Set());
      this._children.get(p).add(msg.mid);
      this._cite(p, msg.mid);
    }
    if (msg.re) this._cite(msg.re, msg.mid);
  }

  _cite(ref, by) { if (!this._refs.has(ref)) this._refs.set(ref, new Set()); this._refs.get(ref).add(by); }

  addMessage(msg) {
    if (!msg || msg.tid !== this.tid) return { status: 'rejected', reason: 'wrong_thread' };
    if (this._msgs.has(msg.mid) || this._unverified.has(msg.mid)) return { status: 'dup' };
    if (msg.genesis) {
      if (msg.mid !== this.tid) return { status: 'rejected', reason: 'wrong_thread' };
      this._genesis = msg;
      this._store(msg);
      // re-check unverified now that participants are known (sorted order => deterministic)
      for (const mid of [...this._unverified.keys()].sort(cmpStr)) {
        const m = this._unverified.get(mid);
        this._unverified.delete(mid);
        if (!this._check(m)) this._store(m);
      }
      return { status: 'new' };
    }
    if (!this._genesis) {
      this._unverified.set(msg.mid, msg);
      return { status: 'new', missingGenesis: true };
    }
    const why = this._check(msg);
    if (why) return { status: 'rejected', reason: why };
    this._store(msg);
    return { status: 'new' };
  }

  genesisKnown() { return this._genesis !== null; }
  has(mid) { return this._msgs.has(mid); }
  get(mid) { return this._msgs.get(mid) || null; }
  unverified() { return [...this._unverified.keys()].sort(cmpStr); }
  size() { return this._msgs.size; }
  participants() { return this._genesis ? [...this._genesis.participants] : []; }
  topic() { return this._genesis ? this._genesis.topic : ''; }

  placeholders() {
    const out = [];
    for (const [mid, by] of this._refs) {
      if (this._msgs.has(mid)) continue;
      const citedBy = [...by].sort(this._cmpMsg);
      out.push({ mid, citedBy });
    }
    return out.sort((a, b) => cmpStr(a.mid, b.mid));
  }

  heads() {
    const out = [];
    for (const mid of this._msgs.keys()) {
      const ch = this._children.get(mid);
      if (!ch || ![...ch].some((c) => this._msgs.has(c))) out.push(mid);
    }
    return out.sort(cmpStr);
  }

  _walk(starts) { // present strict-or-equal ancestors reachable from `starts`; reports incompleteness
    const seen = new Set(); let incomplete = false;
    const stack = [...starts];
    while (stack.length) {
      const m = stack.pop();
      if (seen.has(m)) continue;
      const msg = this._msgs.get(m);
      if (!msg) { incomplete = true; continue; }
      seen.add(m);
      for (const p of msg.parents) stack.push(p);
    }
    return { seen, incomplete };
  }

  ancestors(mid) { // strict, present only, sorted
    const msg = this._msgs.get(mid);
    if (!msg) return [];
    const { seen } = this._walk(msg.parents);
    return [...seen].sort(cmpStr);
  }

  checkRe(msg) {
    if (!msg.re) return 'ok';
    if (msg.parents.includes(msg.re)) return 'ok';
    const { seen, incomplete } = this._walk(msg.parents);
    if (seen.has(msg.re)) return 'ok';
    return incomplete ? 'unknown' : 'bad';
  }

  topoOrder() {
    const less = (a, b) => { const x = this._msgs.get(a); const y = this._msgs.get(b); return x.ts !== y.ts ? x.ts < y.ts : a < b; };
    const indeg = new Map();
    for (const [mid, m] of this._msgs) indeg.set(mid, m.parents.filter((p) => this._msgs.has(p)).length);
    const heap = new MinHeap(less);
    for (const [mid, d] of indeg) if (d === 0) heap.push(mid);
    const out = [];
    while (heap.size) {
      const m = heap.pop(); out.push(m);
      const ch = this._children.get(m);
      if (!ch) continue;
      for (const c of ch) {
        if (!this._msgs.has(c)) continue;
        const d = indeg.get(c) - 1; indeg.set(c, d);
        if (d === 0) heap.push(c);
      }
    }
    return out;
  }

  // Messages (objects) oldest-first, prefix always ancestor-closed (modulo messages the requester already holds).
  // `limit` only truncates the OUTPUT: the candidate set and the full topoOrder() are still computed before it applies (O(thread size) per
  // call; callers rate-limit). It is not a cheaper walk.
  closure({ want = [], requesterHeads = [], limit = Infinity } = {}) {
    const known = this._walk(requesterHeads.filter((h) => this._msgs.has(h))).seen; // ancestors-or-equal of requester heads
    const set = new Set();
    for (const w of want) if (this._msgs.has(w)) for (const a of this._walk([w]).seen) set.add(a);
    for (const mid of this._msgs.keys()) if (!known.has(mid)) set.add(mid);
    const out = [];
    for (const mid of this.topoOrder()) {
      if (out.length >= limit) break;
      if (set.has(mid)) out.push(this._msgs.get(mid));
    }
    return out;
  }
}

// ---------------------------------------------------------------- planParents
// Returns {parents, merges}. If the frontier fits in `max`, parents = frontier, merges = [].
// Otherwise `merges` lists groups of heads (each <= max) the sender must first merge (a2a.thread.merge with parents = group),
// and `parents` is the leftover frontier that goes directly into the next message. After creating the merges the caller
// re-plans with planParents(leftover ∪ merge mids, null, max) until merges is empty. Never truncates.
/** Plans the parents of the next thread message from the frontier, listing any merge groups the sender must create first when the frontier exceeds max, and never truncating. */
export function planParents(heads, ownLast, max = LIMITS.MAX_PARENTS) {
  if (!Number.isInteger(max) || max < 2) throw fail('bad_parents', 'max');
  const set = new Set(heads || []);
  if (ownLast) for (const o of (Array.isArray(ownLast) ? ownLast : [ownLast])) set.add(o);
  for (const h of set) if (!isHex64(h)) throw fail('bad_parents', 'hex');
  const f = [...set].sort(cmpStr);
  if (f.length <= max) return { parents: f, merges: [] };
  const merges = []; let idx = 0; let need = f.length - max;
  if (Math.ceil(need / (max - 1)) * 1 <= max) {
    while (need > 0) { const s = Math.min(max, need + 1); merges.push(f.slice(idx, idx + s)); idx += s; need -= s - 1; }
  } else {
    while (f.length - idx >= 2) { const g = f.slice(idx, idx + max); merges.push(g); idx += g.length; }
  }
  return { parents: f.slice(idx), merges };
}
