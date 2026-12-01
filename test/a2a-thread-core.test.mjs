// Tests for lib/a2a-thread.mjs (pure protocol core). Plain node: `node test/a2a-thread-core.test.mjs`.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import {
  LIMITS, strictParse, commitOf, midOf, buildMessage, validateEnvelope, validateControl, ThreadGraph, planParents,
} from '../lib/a2a-thread.mjs';
import { sha256hex, pubkeyXOnly } from '../lib/a2a-thread-crypto.mjs';

const here = dirname(fileURLToPath(import.meta.url));
let failed = 0;
const asyncTests = [];
const t = (name, fn) => {
  const bad = (e) => { failed++; console.log('FAIL', name, '\n   ', e && e.stack ? e.stack.split('\n').slice(0, 14).join('\n    ') : e); };
  try { const r = fn(); if (r && typeof r.then === 'function') asyncTests.push(r.then(() => console.log('PASS', name), bad)); else console.log('PASS', name); } catch (e) { bad(e); }
};
function mulberry32(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }

const sk = (n) => sha256hex('a2a-thread-test-key-' + n);
const pk = (n) => pubkeyXOnly(sk(n));
const TS = 1764500000000;
const hex = (c) => c.repeat(64);

// A signed genesis (alice -> bob,carol), a reply by bob, a merge by alice
const A = pk('alice'); const B = pk('bob'); const C = pk('carol');
const G = buildMessage({ privHex: sk('alice'), kind: 'a2a.message', tid: null, topic: 'Plan ☃', participants: [C, A, B], to: [B], ts: TS, text: 'hello', skill: 'echo' });
const M1 = buildMessage({ privHex: sk('bob'), kind: 'a2a.reply', tid: G.tid, parents: [G.mid], re: G.mid, to: [A], ts: TS + 1000, text: 'pong', receipts: false });
const MG = buildMessage({ privHex: sk('alice'), kind: 'a2a.thread.merge', tid: G.tid, parents: [M1.mid, G.mid], to: [], ts: TS + 2000, text: '' });
const clone = (o) => JSON.parse(JSON.stringify(o));
const mut = (built, fn) => { const e = clone(built.envelope); fn(e); return JSON.stringify(e); };
const reason = (s, opts = {}) => { const r = validateEnvelope(s, { now: TS, ...opts }); return r.ok ? 'OK' : r.reason; };

// ------------------------------------------------------------ vectors
t('vectors: >=30, JS recompute matches', () => {
  const vs = JSON.parse(readFileSync(join(here, 'fixtures/a2a-thread-vectors.json'), 'utf8'));
  assert.ok(vs.length >= 30);
  let genesis = 0, multi = 0, uni = 0, emptySkill = 0, r0 = 0, r1 = 0;
  for (const v of vs) {
    assert.equal(commitOf(v.fields), v.commit);
    assert.equal(midOf(v.fields), v.mid);
    assert.equal(sha256hex(v.commit), v.mid);
    if (v.fields.tid === null || v.fields.tid === 'genesis') genesis++;
    if (v.fields.parents.length > 1) multi++;
    if (/[^\x00-\x7f]/.test(v.fields.topic)) uni++;
    if (!v.fields.skill) emptySkill++;
    if (v.fields.receipts) r1++; else r0++;
  }
  assert.ok(genesis && multi && uni && emptySkill && r0 && r1, JSON.stringify({ genesis, multi, uni, emptySkill, r0, r1 }));
});
t('vectors: independent Python implementation agrees', () => {
  const py = spawnSync('python3', ['-I', join(here, 'fixtures/gen-a2a-thread-vectors.py'), '--recompute', join(here, 'fixtures/a2a-thread-vectors.json')], { encoding: 'utf8' });
  if (py.error || py.status === null) { console.log('    (python3 unavailable, skipped)'); return; }
  assert.equal(py.status, 0, py.stderr);
  const out = JSON.parse(py.stdout);
  const vs = JSON.parse(readFileSync(join(here, 'fixtures/a2a-thread-vectors.json'), 'utf8'));
  assert.equal(out.length, vs.length);
  vs.forEach((v, i) => { assert.equal(out[i].commit, commitOf(v.fields)); assert.equal(out[i].mid, midOf(v.fields)); });
});
t('commitOf: exact format, sorting, genesis alias', () => {
  const f = { author: hex('a'), kind: 'a2a.message', tid: null, topic: 'hi', participants: [hex('b'), hex('a')], to: [hex('b')], parents: [], re: null, ts: 5, skill: '', receipts: true, text: 'x' };
  const c = commitOf(f);
  assert.equal(c, ['a2a-thread/1', 'author:' + hex('a'), 'kind:a2a.message', 'tid:genesis', 'topic:6869', 'participants:' + hex('a') + ',' + hex('b'),
    'to:' + hex('b'), 'parents:', 're:', 'ts:5', 'skill:', 'receipts:1', 'text:' + sha256hex('x'), ''].join('\n'));
  assert.equal(commitOf({ ...f, tid: 'genesis' }), c);
  assert.equal(commitOf({ ...f, participants: [hex('a'), hex('b')] }), c);
});
t('commitOf: throws coded errors on bad fields', () => {
  const ok = { author: hex('a'), kind: 'a2a.message', tid: hex('c'), topic: '', participants: [], to: [], parents: [hex('d')], re: '', ts: 5, skill: '', receipts: true, text: '' };
  commitOf(ok);
  const code = (patch) => { try { commitOf({ ...ok, ...patch }); } catch (e) { return e.code; } return 'NOTHROW'; };
  assert.equal(code({ author: hex('A') }), 'bad_author');
  assert.equal(code({ kind: 'x' }), 'bad_kind');
  assert.equal(code({ tid: 'zz' }), 'bad_tid');
  assert.equal(code({ parents: [hex('d'), hex('d')] }), 'bad_parents');
  assert.equal(code({ parents: [] }), 'no_parents');
  assert.equal(code({ parents: Array.from({ length: 17 }, (_, i) => i.toString(16).padStart(64, '0')) }), 'bad_parents');
  assert.equal(code({ to: [hex('a')] }), 'bad_to');
  assert.equal(code({ re: 'AB' }), 'bad_re');
  assert.equal(code({ ts: 1.5 }), 'bad_ts');
  assert.equal(code({ ts: -1 }), 'bad_ts');
  assert.equal(code({ ts: LIMITS.MAX_TS + 1 }), 'bad_ts');
  assert.equal(code({ skill: 'bad skill' }), 'bad_skill');
  assert.equal(code({ skill: 'x'.repeat(65) }), 'bad_skill');
  assert.equal(code({ receipts: 1 }), 'bad_receipts');
  assert.equal(code({ text: '\ud800' }), 'bad_text');
  assert.equal(code({ text: 'x'.repeat(16001) }), 'text_too_long');
  assert.equal(code({ topic: 'x' }), 'header_field_not_allowed');
  assert.equal(code({ participants: [hex('a'), hex('b')] }), 'bad_participants');
  const g = { ...ok, tid: null, parents: [], participants: [hex('a'), hex('b')], topic: 'ok' };
  commitOf(g);
  assert.equal(code({ ...g, parents: [hex('d')] }), 'genesis_has_parents');
  assert.equal((() => { try { commitOf({ ...g, topic: 'a\nb' }); } catch (e) { return e.code; } })(), 'bad_topic');
  assert.equal((() => { try { commitOf({ ...g, topic: 'x'.repeat(121) }); } catch (e) { return e.code; } })(), 'bad_topic');
  commitOf({ ...g, topic: 'x'.repeat(120) });
  assert.equal((() => { try { commitOf({ ...g, participants: [hex('b'), hex('c')] }); } catch (e) { return e.code; } })(), 'author_not_participant');
  assert.equal((() => { try { commitOf({ ...g, participants: [hex('a')] }); } catch (e) { return e.code; } })(), 'bad_participants');
});

// ------------------------------------------------------------ strictParse
t('strictParse: accepts valid JSON', () => {
  for (const [s, v] of [['{"a":[1,-2,0,true,false,null,"x"],"b":{}}', { a: [1, -2, 0, true, false, null, 'x'], b: {} }], [' [ ] ', []], ['"\\u00e9\\ud83d\\ude00"', 'é😀'], ['9007199254740991', 9007199254740991], ['-9007199254740991', -9007199254740991], ['"😀"', '😀']]) {
    const r = strictParse(s); assert.ok(r.ok, s); assert.deepEqual(r.value, v);
  }
});
t('strictParse: adversarial rejection table', () => {
  const nest = (n) => '['.repeat(n) + ']'.repeat(n);
  const table = [
    ['{"a":1,"a":2}', 'dup_key'], ['{"a":{"b":1,"b":1}}', 'dup_key'], ['[{"x":1,"x":1}]', 'dup_key'], ['{"a":1,"\\u0061":2}', 'dup_key'],
    ['"\\ud800"', 'bad_surrogate'], ['"\\udc00"', 'bad_surrogate'], ['"\\ud800\\u0041"', 'bad_surrogate'], ['"\\ud800x"', 'bad_surrogate'],
    ['"\ud800"', 'bad_surrogate'], ['"\udc00"', 'bad_surrogate'], ['"\ud800a"', 'bad_surrogate'],
    ['1.5', 'bad_number'], ['1e3', 'bad_number'], ['1E3', 'bad_number'], ['1.0', 'bad_number'], ['-0', 'bad_number'], ['01', 'bad_number'], ['-01', 'bad_number'],
    ['9007199254740992', 'bad_number'], ['-9007199254740992', 'bad_number'], ['123456789012345678901234567890', 'bad_number'], ['[1e5]', 'bad_number'],
    [nest(16), 'OK'], [nest(17), 'too_deep'], ['{"a":'.repeat(17) + '1' + '}'.repeat(17), 'too_deep'],
    ['{} x', 'trailing'], ['{}{}', 'trailing'], ['1 2', 'trailing'], ['[1],', 'trailing'],
    ['', 'bad_json'], ['{', 'bad_json'], ['{"a"}', 'bad_json'], ['[1,]', 'bad_json'], ['{"a":1,}', 'bad_json'], ["{'a':1}", 'bad_json'], ['NaN', 'bad_json'], ['-', 'bad_json'],
    ['"a\nb"', 'bad_json'], ['"\\x"', 'bad_json'], ['"\\u12"', 'bad_json'], ['nul', 'bad_json'], ['+1', 'bad_json'], ['.5', 'bad_json'], ['"abc', 'bad_json'],
  ];
  for (const [s, want] of table) {
    const r = strictParse(s);
    assert.equal(r.ok ? 'OK' : r.reason, want, JSON.stringify(s).slice(0, 60));
  }
  assert.equal(strictParse(undefined).reason, 'bad_json');
});
t('strictParse: byte size measured in UTF-8', () => {
  const ok = JSON.stringify('a'.repeat(LIMITS.MAX_ENVELOPE_BYTES - 2));
  assert.ok(strictParse(ok).ok);
  assert.equal(strictParse(ok + ' ').reason, 'too_large');
  const multi = JSON.stringify('é'.repeat(20000)); // 20000 chars, 40000 bytes + 2 quotes
  assert.equal(strictParse(multi).reason, 'too_large');
});
t('strictParse: __proto__ key is a plain own key', () => {
  const r = strictParse('{"__proto__":{"x":1}}');
  assert.ok(r.ok); assert.equal(Object.getPrototypeOf(r.value), Object.prototype); assert.equal(r.value.x, undefined);
  assert.equal(strictParse('{"__proto__":1,"__proto__":2}').reason, 'dup_key');
});

// ------------------------------------------------------------ buildMessage / validateEnvelope
t('buildMessage: shape, legacy labels, stable json', () => {
  assert.equal(G.tid, G.mid);
  assert.equal(G.envelope.id, G.mid); assert.equal(G.envelope.correlationId, G.tid);
  assert.equal('inReplyTo' in G.envelope, false);
  assert.equal(M1.envelope.inReplyTo, G.mid); assert.equal(M1.envelope.correlationId, G.tid);
  assert.deepEqual(G.header.participants, [A, B, C].sort());
  assert.equal(G.json, JSON.stringify(G.envelope));
  assert.ok(Buffer.byteLength(G.json) <= LIMITS.MAX_ENVELOPE_BYTES);
  assert.equal(G.mid, midOf({ author: A, kind: 'a2a.message', tid: null, topic: 'Plan ☃', participants: [A, B, C], to: [B], parents: [], re: null, ts: TS, skill: 'echo', receipts: true, text: 'hello' }));
});
t('validateEnvelope: valid genesis / reply / merge (string and object input)', () => {
  for (const [b, sender] of [[G, A], [M1, B], [MG, A]]) {
    for (const input of [b.json, b.envelope]) {
      const r = validateEnvelope(input, { transportSender: sender, now: TS });
      assert.ok(r.ok, r.reason);
      assert.equal(r.msg.mid, b.mid); assert.equal(r.msg.tid, G.tid); assert.equal(r.msg.author, sender);
    }
  }
  const g = validateEnvelope(G.json, { now: TS }).msg;
  assert.equal(g.genesis, true); assert.equal(g.topic, 'Plan ☃'); assert.deepEqual(g.parents, []); assert.equal(g.re, null); assert.equal(g.skill, 'echo');
  const m = validateEnvelope(M1.json, { now: TS }).msg;
  assert.equal(m.genesis, false); assert.deepEqual(m.parents, [G.mid]); assert.equal(m.re, G.mid); assert.equal(m.receipts, false); assert.equal(m.bytes, Buffer.byteLength(M1.json));
  assert.equal(validateEnvelope(MG.json).msg.kind, 'a2a.thread.merge');
});
t('validateEnvelope: legacy envelope without thread header', () => {
  const r = validateEnvelope(JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'x', text: 'hi' }), { now: TS });
  assert.deepEqual(r, { ok: false, reason: 'no_thread_header', legacy: true });
});
t('validateEnvelope: one test per rejection reason', () => {
  const zero128 = '0'.repeat(128);
  const cases = [
    ['not_object', '[]'], ['not_object', 42], ['dup_key', '{"a":1,"a":1}'], ['bad_json', '{'], ['trailing', G.json + ' x'], ['bad_surrogate', G.json.replace('hello', '\\ud800')],
    ['too_large', ' '.repeat(LIMITS.MAX_ENVELOPE_BYTES + 1) + G.json],
    ['bad_thread_header', mut(G, (e) => { e.thread = 5; })],
    ['alias_field', mut(G, (e) => { e.capability = 'x'; })], ['alias_field', mut(G, (e) => { e.skillId = 'x'; })], ['alias_field', mut(G, (e) => { e.thread.method = 'x'; })],
    ['alias_field', mut(G, (e) => { e.message = 'x'; })], ['alias_field', mut(G, (e) => { e.task = 'x'; })],
    ['unknown_key', mut(G, (e) => { e.extra = 1; })], ['unknown_thread_key', mut(G, (e) => { e.thread.extra = 1; })],
    ['bad_a2a', mut(G, (e) => { e.a2a = 2; })], ['bad_kind', mut(G, (e) => { e.kind = 'a2a.other'; })],
    ['bad_id', mut(G, (e) => { e.id = G.mid.toUpperCase(); })], ['bad_id', mut(G, (e) => { delete e.id; })],
    ['bad_correlation', mut(G, (e) => { e.correlationId = 'abc'; })],
    ['correlation_mismatch', mut(M1, (e) => { e.correlationId = hex('1'); })],
    ['bad_reply_label', mut(M1, (e) => { e.inReplyTo = hex('1'); })], ['bad_reply_label', mut(G, (e) => { e.inReplyTo = hex('1'); })],
    ['bad_receipts', mut(G, (e) => { e.receipts = 1; })], ['bad_text', mut(G, (e) => { e.text = 5; })],
    ['text_too_long', mut(G, (e) => { e.text = 'x'.repeat(16001); })],
    ['bad_thread_version', mut(G, (e) => { e.thread.v = 2; })],
    ['bad_author', mut(G, (e) => { e.thread.author = A.toUpperCase(); })], ['bad_tid', mut(G, (e) => { e.thread.tid = 'abc'; })],
    ['bad_topic', mut(G, (e) => { e.thread.topic = ''; })], ['bad_topic', mut(G, (e) => { e.thread.topic = 5; })], ['bad_topic', mut(G, (e) => { e.thread.topic = 'a\u0007b'; })],
    ['bad_topic', mut(G, (e) => { e.thread.topic = 'x'.repeat(121); })],
    ['bad_participants', mut(G, (e) => { e.thread.participants.reverse(); })], ['bad_participants', mut(G, (e) => { e.thread.participants = [A]; })],
    ['bad_participants', mut(G, (e) => { delete e.thread.participants; })],
    ['bad_participants', mut(G, (e) => { e.thread.participants = Array.from({ length: 9 }, (_, i) => i.toString(16).padStart(64, '0')); })],
    ['bad_to', mut(G, (e) => { delete e.thread.to; })], ['bad_to', mut(G, (e) => { e.thread.to = [C, B].sort().reverse(); })], ['bad_to', mut(G, (e) => { e.thread.to = [B.toUpperCase()]; })],
    ['bad_to', mut(G, (e) => { e.thread.to = [A]; })],
    ['to_not_participant', mut(G, (e) => { e.thread.to = [hex('9')]; })],
    ['bad_parents', mut(M1, (e) => { e.thread.parents = 'x'; })], ['bad_parents', mut(M1, (e) => { e.thread.parents = [G.mid, G.mid]; })],
    ['bad_parents', mut(MG, (e) => { e.thread.parents = [...e.thread.parents].reverse(); })],
    ['no_parents', mut(M1, (e) => { e.thread.parents = []; })],
    ['too_many_parents', mut(M1, (e) => { e.thread.parents = Array.from({ length: 17 }, (_, i) => i.toString(16).padStart(64, '0')); })],
    ['bad_re', mut(M1, (e) => { e.thread.re = 'zz'; })], ['bad_re', mut(G, (e) => { e.thread.re = hex('1'); e.inReplyTo = hex('1'); })],
    ['bad_skill', mut(G, (e) => { e.thread.skill = 'a b'; })], ['bad_skill', mut(G, (e) => { e.thread.skill = ''; })],
    ['bad_ts', mut(G, (e) => { e.thread.ts = -1; })], ['bad_ts', mut(G, (e) => { e.thread.ts = LIMITS.MAX_TS + 1; })], ['bad_ts', mut(G, (e) => { e.thread.ts = '5'; })],
    ['bad_number', G.json.replace(`"ts":${TS}`, `"ts":${TS}.5`)], ['bad_number', G.json.replace(`"ts":${TS}`, '"ts":1e3')],
    ['bad_sig', mut(G, (e) => { e.thread.sig = 'ab'; })], ['bad_sig', mut(G, (e) => { e.thread.sig = G.header.sig.toUpperCase(); })],
    ['header_field_not_allowed', mut(M1, (e) => { e.thread.topic = 'x'; })], ['header_field_not_allowed', mut(M1, (e) => { e.thread.participants = [A, B]; })],
    ['bad_genesis_kind', mut(G, (e) => { e.kind = 'a2a.reply'; })],
    ['author_not_participant', mut(G, (e) => { e.thread.participants = [B, C].sort(); e.thread.to = []; e.thread.sig = zero128; })],
    ['bad_merge_shape', mut(MG, (e) => { e.text = 'x'; })], ['bad_merge_shape', mut(MG, (e) => { e.thread.to = [B]; })],
    ['id_mismatch', mut(M1, (e) => { e.id = hex('1'); })],
    ['genesis_tid_mismatch', mut(G, (e) => { e.thread.tid = hex('1'); e.correlationId = hex('1'); })],
    ['bad_signature', mut(M1, (e) => { e.thread.sig = G.header.sig; })], ['bad_signature', mut(M1, (e) => { e.thread.sig = zero128; })],
  ];
  const seen = new Set();
  for (const [want, input] of cases) { assert.equal(reason(input), want, `${want}`); seen.add(want); }
  for (const r of ['not_object', 'bad_thread_header', 'alias_field', 'unknown_key', 'unknown_thread_key', 'bad_a2a', 'bad_kind', 'bad_id', 'bad_correlation', 'correlation_mismatch', 'bad_reply_label', 'bad_receipts', 'bad_text', 'text_too_long', 'bad_thread_version', 'bad_author', 'bad_tid', 'bad_topic', 'bad_participants', 'bad_to', 'bad_parents', 'bad_re', 'bad_skill', 'bad_ts', 'bad_sig', 'header_field_not_allowed', 'bad_genesis_kind', 'genesis_tid_mismatch', 'author_not_participant', 'to_not_participant', 'no_parents', 'too_many_parents', 'bad_merge_shape', 'id_mismatch', 'bad_signature', 'too_large', 'dup_key', 'bad_surrogate', 'bad_number', 'trailing', 'bad_json']) assert.ok(seen.has(r), 'untested reason ' + r);
});
t('validateEnvelope: sender_mismatch (and mid still reported, sig checked last)', () => {
  const r = validateEnvelope(M1.json, { transportSender: A, now: TS });
  assert.equal(r.ok, false); assert.equal(r.reason, 'sender_mismatch'); assert.equal(r.mid, M1.mid);
  assert.equal(validateEnvelope(M1.json, { transportSender: B.toUpperCase() }).reason, 'sender_mismatch');
  // wrong sender AND bad signature => sender_mismatch first (cheap check before crypto)
  assert.equal(reason(mut(M1, (e) => { e.thread.sig = '0'.repeat(128); }), { transportSender: A }), 'sender_mismatch');
  // forwarded copy (no transportSender) is accepted on signature alone
  assert.ok(validateEnvelope(M1.json, { now: TS }).ok);
});
t('validateEnvelope: unsigned-field mutation after signing is rejected', () => {
  const other = hex('7');
  const muts = [
    ['inReplyTo', M1, (e) => { e.inReplyTo = other; }], ['inReplyTo-removed', M1, (e) => { delete e.inReplyTo; }],
    ['correlationId', M1, (e) => { e.correlationId = other; }], ['id', M1, (e) => { e.id = other; }],
    ['receipts', M1, (e) => { e.receipts = !e.receipts; }], ['text', M1, (e) => { e.text += '!'; }],
    ['parents', M1, (e) => { e.thread.parents = [other]; }], ['to', M1, (e) => { e.thread.to = []; }], ['ts', M1, (e) => { e.thread.ts += 1; }],
    ['skill', M1, (e) => { e.thread.skill = 'evil'; }], ['re', M1, (e) => { e.thread.re = other; e.inReplyTo = other; }],
    ['topic', G, (e) => { e.thread.topic = 'changed'; }], ['participants', G, (e) => { e.thread.participants = [A, B]; }],
    ['author', M1, (e) => { e.thread.author = C; }], ['kind', M1, (e) => { e.kind = 'a2a.message'; }], ['tid', M1, (e) => { e.thread.tid = other; e.correlationId = other; }],
    ['genesis-text', G, (e) => { e.text = 'HELLO'; }], ['genesis-to', G, (e) => { e.thread.to = [C]; }],
  ];
  for (const [name, b, fn] of muts) { const r = reason(mut(b, fn)); assert.notEqual(r, 'OK', name); }
});
t('validateEnvelope: oversize envelope (builder and validator)', () => {
  assert.throws(() => buildMessage({ privHex: sk('alice'), kind: 'a2a.message', tid: G.tid, parents: [G.mid], ts: TS, text: '\u0001'.repeat(8000) }), (e) => e.code === 'too_large');
  assert.throws(() => buildMessage({ privHex: sk('alice'), kind: 'a2a.message', tid: G.tid, parents: [G.mid], ts: TS, text: 'x'.repeat(16001) }), (e) => e.code === 'text_too_long');
  const big = buildMessage({ privHex: sk('alice'), kind: 'a2a.message', tid: G.tid, parents: [G.mid], ts: TS, text: 'x'.repeat(16000) });
  assert.ok(validateEnvelope(big.json).ok);
  assert.equal(reason(mut(big, (e) => { e.pad = 'x'.repeat(30000); })), 'too_large');
});
t('validateEnvelope: uppercase / odd hex everywhere rejected', () => {
  assert.equal(reason(mut(M1, (e) => { e.thread.parents = [G.mid.toUpperCase()]; })), 'bad_parents');
  assert.equal(reason(mut(M1, (e) => { e.thread.re = G.mid.toUpperCase(); e.inReplyTo = e.thread.re; })), 'bad_re');
  assert.equal(reason(mut(M1, (e) => { e.thread.tid = G.tid.toUpperCase(); })), 'bad_tid');
  assert.equal(reason(mut(M1, (e) => { e.thread.author = B.slice(1); })), 'bad_author');
  assert.equal(reason(mut(G, (e) => { e.thread.participants = [A.toUpperCase(), B, C]; })), 'bad_participants');
});
t('validateEnvelope: object input with fractional ts / -0 / lone surrogate rejected', () => {
  const e1 = clone(G.envelope); e1.thread.ts = 1.5; assert.equal(reason(e1), 'bad_number');
  const e2 = clone(G.envelope); e2.thread.ts = -0; assert.notEqual(reason(e2), 'OK');
  const e3 = clone(G.envelope); e3.text = '\ud800'; assert.equal(reason(e3), 'bad_surrogate');
});

// ------------------------------------------------------------ validateControl
t('validateControl: sync / batch accept and reject', () => {
  const rid = 'abcdefgh12';
  const sync = { a2a: 1, kind: 'a2a.thread.sync', rid, tid: G.tid, heads: [M1.mid, G.mid].sort(), want: [MG.mid], cursor: 'c1' };
  const r = validateControl(JSON.stringify(sync), { transportSender: B });
  assert.ok(r.ok); assert.equal(r.ctl.sender, B); assert.deepEqual(r.ctl.want, [MG.mid]); assert.equal(r.ctl.cursor, 'c1');
  const rr = (o, s = B) => { const x = validateControl(typeof o === 'string' ? o : JSON.stringify(o), { transportSender: s }); return x.ok ? 'OK' : x.reason; };
  assert.equal(rr(sync, null), 'no_sender');
  assert.equal(rr({ ...sync, rid: 'short' }), 'bad_rid');
  assert.equal(rr({ ...sync, rid: 'bad rid!!!!' }), 'bad_rid');
  assert.equal(rr({ ...sync, tid: 'x' }), 'bad_tid');
  assert.equal(rr({ ...sync, heads: Array.from({ length: 17 }, (_, i) => i.toString(16).padStart(64, '0')) }), 'bad_heads');
  assert.equal(rr({ ...sync, want: Array.from({ length: 33 }, (_, i) => i.toString(16).padStart(64, '0')) }), 'bad_want');
  assert.equal(rr({ ...sync, want: [G.mid.toUpperCase()] }), 'bad_want');
  assert.equal(rr({ ...sync, cursor: 'a b' }), 'bad_cursor');
  assert.equal(rr({ ...sync, extra: 1 }), 'unknown_key');
  assert.equal(rr({ ...sync, kind: 'a2a.message' }), 'bad_kind');
  assert.equal(rr('{"a2a":1,"a2a":1}'), 'dup_key');
  const batch = { a2a: 1, kind: 'a2a.thread.batch', rid, tid: G.tid, messages: [G.json, M1.envelope], part: 1, of: 2 };
  const b = validateControl(batch, { transportSender: A });
  assert.ok(b.ok); assert.equal(b.ctl.messages.length, 2); assert.equal(b.ctl.part, 1);
  assert.equal(rr({ ...batch, messages: [] }), 'bad_messages');
  assert.equal(rr({ ...batch, messages: [5] }), 'bad_messages');
  assert.equal(rr({ ...batch, part: 3 }), 'bad_part');
  assert.equal(rr({ ...batch, part: 0 }), 'bad_part');
  assert.equal(rr({ ...batch, of: 6, part: 1 }), 'bad_part');
  assert.equal(rr({ ...batch, messages: [G.json, G.json, G.json, G.json, 'x'.repeat(60000)] }), 'too_large');
});


// A12: batches carry envelope OBJECTS and may exceed MAX_ENVELOPE_BYTES (one maximum envelope must always fit one batch)
// Limits are derived from the REAL NIP-17 ceiling (measured with the SDK: wrap iff bytes(JSON.stringify(body)) <= 40684; see fixtures/nip17-wrap.mjs).
const { realWrap, analyticWraps, RUMOR_OVERHEAD, PADDED_CLIFF } = await import('./fixtures/nip17-wrap.mjs');
const wireOf = (s) => Buffer.byteLength(JSON.stringify(s));
const largest = (mk) => { let lo = 0; let hi = 20000; let best = null; while (lo <= hi) { const m = (lo + hi) >> 1; let b = null; try { b = mk(m); } catch { b = null; } if (b) { best = b; lo = m + 1; } else hi = m - 1; } return best; };
const mkEnv = (text) => buildMessage({ privHex: sk('alice'), kind: 'a2a.message', tid: G.tid, parents: [G.mid], to: [B], ts: TS + 5, text });
t('limits: constants pinned and derived from the measured NIP-17 ceiling (hermetic analytic bound)', () => {
  assert.equal(LIMITS.MAX_ENVELOPE_BYTES, 30000); assert.equal(LIMITS.MAX_BATCH_BYTES, 34000);
  assert.equal(LIMITS.NIP17_MEASURED_WIRE, 40684); assert.equal(PADDED_CLIFF - RUMOR_OVERHEAD, 40684, 'analytic cliff == measured cliff');
  assert.ok(LIMITS.MAX_ENVELOPE_WIRE + 2000 < LIMITS.NIP17_MEASURED_WIRE && LIMITS.MAX_BATCH_WIRE + 2000 < LIMITS.NIP17_MEASURED_WIRE, '>= 2 KB margin');
  assert.ok(LIMITS.MAX_ENVELOPE_BYTES < LIMITS.MAX_BATCH_BYTES, 'one maximum envelope fits one batch');
  assert.ok(analyticWraps(LIMITS.MAX_ENVELOPE_WIRE) && analyticWraps(LIMITS.MAX_BATCH_WIRE) && analyticWraps(40684) && !analyticWraps(40685), 'model: cliff exactly at 40684');
  assert.ok(!analyticWraps(wireOf('x'.repeat(44200))), 'the reviewer\'s 44.2 KB body does not wrap');
});
t('limits: the LARGEST legal envelopes and batches really NIP-17-wrap (real SDK when importable, else SKIP)', async () => {
  const multi = largest((n) => mkEnv('é'.repeat(n)));                       // max raw bytes (2-byte chars)
  const quotes = largest((n) => mkEnv('"'.repeat(n)));                      // max wire bytes (quotes/backslashes double under escaping)
  const ctl = largest((n) => mkEnv('\u0001'.repeat(n)));                    // control chars: 6 B raw each
  assert.ok(Buffer.byteLength(multi.json) > 29000 && Buffer.byteLength(multi.json) <= LIMITS.MAX_ENVELOPE_BYTES, `multi ${Buffer.byteLength(multi.json)}`);
  assert.ok(wireOf(quotes.json) > 36000 && wireOf(quotes.json) <= LIMITS.MAX_ENVELOPE_WIRE, `quotes wire ${wireOf(quotes.json)}`);
  assert.throws(() => mkEnv('"'.repeat(quotes.envelope.text.length + 1)), (e) => e.code === 'too_large');
  for (const e of [multi, quotes, ctl]) assert.ok(analyticWraps(wireOf(e.json)), 'analytic bound');
  // a maximum batch: as many max-size objects as fit (raw AND wire), built exactly like the server packs them
  const batchOf = (envs) => { const o = { a2a: 1, kind: 'a2a.thread.batch', rid: 'x'.repeat(32), tid: G.tid, messages: envs, part: 5, of: 5, cursor: 'c'.repeat(64) }; return JSON.stringify(o); };
  const ok1 = (envs) => { const b = batchOf(envs); return Buffer.byteLength(b) <= LIMITS.MAX_BATCH_BYTES && wireOf(b) <= LIMITS.MAX_BATCH_WIRE; };
  assert.ok(ok1([multi.envelope]) && ok1([quotes.envelope]), 'one maximum envelope always fits one batch');
  const fill = (e) => { const envs = []; while (ok1([...envs, e.envelope])) envs.push(e.envelope); return envs; };
  const bodies = [batchOf([multi.envelope]), batchOf([quotes.envelope]), batchOf(fill(multi)), batchOf(fill(quotes)), batchOf(fill(ctl))];
  for (const b of bodies) assert.ok(analyticWraps(wireOf(b)), 'analytic bound (batch)');
  assert.ok(validateControl(bodies[2], { transportSender: A }).ok, 'the largest legal batch parses');
  const first = await realWrap('x');
  if (!first) { console.log('  SKIP real NIP-17 wrap: @unicitylabs/nostr-js-sdk not importable (analytic bound asserted above)'); return; }
  for (const e of [multi, quotes, ctl]) { const r = await realWrap(e.json); assert.ok(r.ok, `real wrap of max envelope (${Buffer.byteLength(e.json)} B raw / ${wireOf(e.json)} wire): ${r.error}`); }
  for (const b of bodies) { const r = await realWrap(b); assert.ok(r.ok, `real wrap of max batch (${Buffer.byteLength(b)} B raw / ${wireOf(b)} wire): ${r.error}`); }
  const over = await realWrap('x'.repeat(44200 - 2)); assert.equal(over.ok, false, 'sanity: the SDK really rejects a 44.2 KB body');
  assert.ok(/too long|65535/i.test(over.error), over.error);
});
t('limits: batch/control parse ceilings follow MAX_BATCH_BYTES; envelope parse ceiling is MAX_ENVELOPE_BYTES', () => {
  const asObj = { a2a: 1, kind: 'a2a.thread.batch', rid: 'abcdefgh12', tid: G.tid, messages: [G.envelope], part: 1, of: 1 };
  assert.ok(validateControl(JSON.stringify(asObj), { transportSender: A }).ok);
  assert.equal(validateControl(JSON.stringify({ ...asObj, messages: Array(40).fill(G.envelope) }), { transportSender: A }).reason, 'too_large', 'over MAX_BATCH_BYTES is too_large');
  assert.equal(strictParse('x'.repeat(LIMITS.MAX_ENVELOPE_BYTES + 1)).reason, 'too_large');
  assert.equal(strictParse(JSON.stringify('x'.repeat(LIMITS.MAX_ENVELOPE_BYTES - 2))).ok, true);
});

// ------------------------------------------------------------ synthetic messages for graph tests
const AUTH = [hex('a'), hex('b'), hex('c')];
function synth({ author, tid, parents, ts, re = null, to = [], participants = [], genesis = false, topic = '', text = '' }) {
  const fields = { author, kind: 'a2a.message', tid: genesis ? null : tid, topic, participants, to, parents: genesis ? [] : parents, re, ts, skill: '', receipts: true, text };
  const mid = midOf(fields);
  return { mid, tid: genesis ? mid : tid, genesis, author, kind: 'a2a.message', topic, participants: [...participants].sort(), to: [...to].sort(), parents: [...parents].sort(), re, skill: '', ts, text, receipts: true, sig: '', bytes: 0 };
}
const sgen = (parts = AUTH, topic = 'T') => synth({ author: parts[0], genesis: true, participants: parts, to: [parts[1]], ts: 1000, topic, parents: [] });
const child = (g, author, parents, ts, extra = {}) => synth({ author, tid: g.tid, parents, ts, ...extra });

t('ThreadGraph: basics, heads, placeholders, ancestry', () => {
  const g = sgen(); const gr = new ThreadGraph(g.tid);
  assert.deepEqual(gr.addMessage(g), { status: 'new' });
  assert.deepEqual(gr.addMessage(g), { status: 'dup' });
  const a = child(g, AUTH[1], [g.mid], 2000, { text: 'a' });
  const ghost = hex('9');
  const b = child(g, AUTH[2], [a.mid, ghost], 3000, { text: 'b', re: ghost });
  assert.deepEqual(gr.addMessage(b), { status: 'new' });
  assert.deepEqual(gr.placeholders(), [{ mid: a.mid, citedBy: [b.mid] }, { mid: ghost, citedBy: [b.mid] }].sort((x, y) => (x.mid < y.mid ? -1 : 1)));
  assert.deepEqual(gr.heads(), [b.mid, g.mid].sort());
  gr.addMessage(a);
  assert.deepEqual(gr.placeholders(), [{ mid: ghost, citedBy: [b.mid] }]);
  assert.deepEqual(gr.heads(), [b.mid]);
  assert.ok(gr.isAncestor(g.mid, b.mid)); assert.ok(gr.isAncestor(a.mid, b.mid)); assert.ok(!gr.isAncestor(b.mid, a.mid)); assert.ok(!gr.isAncestor(a.mid, a.mid));
  assert.deepEqual(gr.ancestors(b.mid), [g.mid, a.mid].sort());
  assert.equal(gr.size(), 3); assert.equal(gr.topic(), 'T'); assert.deepEqual(gr.participants(), [...AUTH].sort());
  assert.ok(gr.has(a.mid) && !gr.has(ghost)); assert.equal(gr.get(a.mid).text, 'a');
  const c1 = child(g, AUTH[0], [g.mid], 2500); gr.addMessage(c1);
  assert.deepEqual(gr.heads(), [b.mid, c1.mid].sort());
  assert.deepEqual(gr.topoOrder().slice(0, 1), [g.mid]);
});
t('ThreadGraph: wrong thread, not participant, to-not-participant', () => {
  const g = sgen(); const gr = new ThreadGraph(g.tid);
  gr.addMessage(g);
  const other = sgen(AUTH, 'other');
  assert.deepEqual(gr.addMessage(other), { status: 'rejected', reason: 'wrong_thread' });
  const foreign = child(other, AUTH[1], [other.mid], 5);
  assert.deepEqual(gr.addMessage(foreign), { status: 'rejected', reason: 'wrong_thread' });
  const stranger = child(g, hex('e'), [g.mid], 5);
  assert.deepEqual(gr.addMessage(stranger), { status: 'rejected', reason: 'not_participant' });
  assert.ok(!gr.has(stranger.mid));
  const badTo = child(g, AUTH[1], [g.mid], 6, { to: [hex('e')] });
  assert.deepEqual(gr.addMessage(badTo), { status: 'rejected', reason: 'to_not_participant' });
  assert.deepEqual(gr.placeholders(), []);
});
t('ThreadGraph: unverified until genesis arrives, then re-checked', () => {
  const g = sgen(); const gr = new ThreadGraph(g.tid);
  const ok = child(g, AUTH[1], [g.mid], 5); const evil = child(g, hex('e'), [g.mid], 6);
  assert.deepEqual(gr.addMessage(ok), { status: 'new', missingGenesis: true });
  assert.deepEqual(gr.addMessage(evil), { status: 'new', missingGenesis: true });
  assert.deepEqual(gr.addMessage(ok), { status: 'dup' });
  assert.equal(gr.size(), 0); assert.ok(!gr.has(ok.mid)); assert.deepEqual(gr.heads(), []); assert.equal(gr.unverified().length, 2);
  assert.equal(gr.genesisKnown(), false);
  assert.deepEqual(gr.addMessage(g), { status: 'new' });
  assert.ok(gr.has(ok.mid)); assert.ok(!gr.has(evil.mid)); assert.equal(gr.unverified().length, 0); assert.deepEqual(gr.heads(), [ok.mid]);
});
t('ThreadGraph: checkRe ok/bad/unknown', () => {
  const g = sgen(); const gr = new ThreadGraph(g.tid); gr.addMessage(g);
  const a = child(g, AUTH[1], [g.mid], 2); gr.addMessage(a);
  const b = child(g, AUTH[2], [a.mid], 3); gr.addMessage(b);
  const sib = child(g, AUTH[0], [g.mid], 4); gr.addMessage(sib);
  const reParent = child(g, AUTH[0], [b.mid], 5, { re: b.mid });
  const reAnc = child(g, AUTH[0], [b.mid], 6, { re: g.mid });
  const reSib = child(g, AUTH[0], [b.mid], 7, { re: sib.mid });
  const none = child(g, AUTH[0], [b.mid], 8);
  assert.equal(gr.checkRe(reParent), 'ok'); assert.equal(gr.checkRe(reAnc), 'ok'); assert.equal(gr.checkRe(none), 'ok');
  assert.equal(gr.checkRe(reSib), 'bad');
  const gap = hex('8');
  const withGap = child(g, AUTH[0], [b.mid, gap], 9, { re: sib.mid });
  assert.equal(gr.checkRe(withGap), 'unknown');
  const reAncViaGap = child(g, AUTH[0], [b.mid, gap], 9, { re: a.mid });
  assert.equal(gr.checkRe(reAncViaGap), 'ok');
});
t('ThreadGraph: topoOrder deterministic (ts, mid tie-break) and causal', () => {
  const g = sgen(); const mk = (order) => {
    const gr = new ThreadGraph(g.tid);
    const x = child(g, AUTH[1], [g.mid], 50, { text: 'x' }); const y = child(g, AUTH[2], [g.mid], 50, { text: 'y' }); const z = child(g, AUTH[0], [x.mid, y.mid], 10, { text: 'z' });
    const all = [g, x, y, z];
    for (const i of order) gr.addMessage(all[i]);
    return { gr, ids: all.map((m) => m.mid) };
  };
  const r1 = mk([0, 1, 2, 3]); const r2 = mk([3, 2, 1, 0]);
  assert.deepEqual(r1.gr.topoOrder(), r2.gr.topoOrder());
  const o = r1.gr.topoOrder(); const [gm, xm, ym, zm] = r1.ids;
  assert.equal(o[0], gm); assert.equal(o[3], zm); assert.deepEqual(o.slice(1, 3), [xm, ym].sort());
});
t('ThreadGraph: closure is prefix-closed and honours requester heads / want / limit', () => {
  const g = sgen(); const gr = new ThreadGraph(g.tid); gr.addMessage(g);
  const chain = [g]; for (let i = 1; i <= 6; i++) { const m = child(g, AUTH[i % 3], [chain[i - 1].mid], 1000 + i * 10); chain.push(m); gr.addMessage(m); }
  const full = gr.closure({});
  assert.deepEqual(full.map((m) => m.mid), chain.map((m) => m.mid));
  assert.deepEqual(gr.closure({ requesterHeads: [chain[3].mid] }).map((m) => m.mid), chain.slice(4).map((m) => m.mid));
  assert.deepEqual(gr.closure({ requesterHeads: [chain[6].mid] }), []);
  assert.deepEqual(gr.closure({ requesterHeads: [hex('5')] }).length, 7); // unknown requester head => send everything
  const lim = gr.closure({ limit: 3 }).map((m) => m.mid); assert.deepEqual(lim, chain.slice(0, 3).map((m) => m.mid));
  const w = gr.closure({ want: [chain[2].mid], requesterHeads: [chain[6].mid] }).map((m) => m.mid);
  assert.deepEqual(w, chain.slice(0, 3).map((m) => m.mid));
  assert.deepEqual(gr.closure({ want: [hex('5')], requesterHeads: [chain[6].mid] }), []);
});
t('planParents: fits, merge plan for 15 concurrent heads + own last, never truncates', () => {
  const hs = Array.from({ length: 15 }, (_, i) => sha256hex('h' + i)); const own = sha256hex('own');
  const p1 = planParents(hs, own); assert.equal(p1.parents.length, 16); assert.deepEqual(p1.merges, []);
  assert.deepEqual(p1.parents, [...hs, own].sort());
  const p0 = planParents(hs, hs[3]); assert.equal(p0.parents.length, 15); // ownLast already a head
  const hs2 = [...hs, sha256hex('h15')];
  const p2 = planParents(hs2, own);
  assert.equal(hs2.length + 1, 17);
  assert.ok(p2.merges.length >= 1);
  const covered = new Set([...p2.parents, ...p2.merges.flat()]);
  assert.equal(covered.size, 17); // nothing dropped, nothing duplicated
  assert.equal(p2.parents.length + p2.merges.flat().length, 17);
  for (const m of p2.merges) assert.ok(m.length >= 2 && m.length <= 16);
  assert.ok(p2.parents.length + p2.merges.length <= 16);
  // large frontier iterates to convergence
  let frontier = Array.from({ length: 300 }, (_, i) => sha256hex('big' + i)); let rounds = 0;
  for (;;) {
    const p = planParents(frontier, null);
    if (!p.merges.length) { assert.ok(p.parents.length <= 16); break; }
    frontier = [...p.parents, ...p.merges.map((g, i) => sha256hex('merge' + rounds + ':' + i))]; rounds++;
    assert.ok(rounds < 10);
  }
  assert.ok(rounds >= 2);
  assert.throws(() => planParents(['xx'], null), (e) => e.code === 'bad_parents');
});
t('ThreadGraph + planParents: 15 concurrent heads, real messages', () => {
  const g = sgen(); const gr = new ThreadGraph(g.tid); gr.addMessage(g);
  for (let i = 0; i < 15; i++) gr.addMessage(child(g, AUTH[i % 3], [g.mid], 2000 + i, { text: 'h' + i }));
  assert.equal(gr.heads().length, 15);
  const own = gr.heads()[0];
  assert.equal(planParents(gr.heads(), own).parents.length, 15);
  gr.addMessage(child(g, AUTH[0], [g.mid], 3000, { text: 'sixteen' }));
  gr.addMessage(child(g, AUTH[1], [g.mid], 3001, { text: 'seventeen' }));
  const plan = planParents(gr.heads(), null);
  assert.equal(gr.heads().length, 17); assert.ok(plan.merges.length >= 1);
});

// ------------------------------------------------------------ property tests
function randomDag(rng, maxN) {
  const parts = [hex('a'), hex('b'), hex('c')];
  const g = sgen(parts, 'P' + Math.floor(rng() * 1e6));
  const msgs = [g];
  const n = 1 + Math.floor(rng() * (maxN - 1));
  for (let i = 0; i < n; i++) {
    const k = 1 + Math.floor(rng() * Math.min(4, msgs.length));
    const ps = new Set(); for (let j = 0; j < k; j++) ps.add(msgs[Math.floor(rng() * msgs.length)].mid);
    const author = rng() < 0.08 ? hex('e') : parts[Math.floor(rng() * 3)]; // occasional non-participant
    const ts = 1000 + Math.floor(rng() * 20) * 10; // many ties
    msgs.push(synth({ author, tid: g.tid, parents: [...ps], ts, text: 'm' + i + ':' + Math.floor(rng() * 1e9) }));
  }
  return { g, msgs };
}
const shuffle = (rng, a) => { const x = [...a]; for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; } return x; };
const snapshot = (gr) => JSON.stringify({ size: gr.size(), heads: gr.heads(), ph: gr.placeholders(), topo: gr.topoOrder(), unv: gr.unverified(), msgs: gr.topoOrder().map((m) => gr.get(m).mid), part: gr.participants() });

t('PROPERTY: >=200 random DAGs: order-independent store, causal topo, prefix-closed closure, no dup mids', () => {
  const rng = mulberry32(0xa2a7);
  let dags = 0, withGaps = 0, noGenesis = 0, maxSize = 0;
  for (let iter = 0; iter < 240; iter++) {
    const { g, msgs } = randomDag(rng, 40);
    const lossP = [0, 0.1, 0.3][iter % 3];
    const delivered = msgs.filter(() => rng() >= lossP);
    if (!delivered.includes(g)) noGenesis++;
    const arrivals = () => { const out = []; for (const m of shuffle(rng, delivered)) { out.push(m); if (rng() < 0.3) out.push(m); } return shuffle(rng, out); };
    const build = (seq) => { const gr = new ThreadGraph(g.tid); const seenNew = new Set(); for (const m of seq) { const r = gr.addMessage(m); if (r.status === 'new') { assert.ok(!seenNew.has(m.mid), 'new reported twice'); seenNew.add(m.mid); } } return gr; };
    const g1 = build(arrivals()); const g2 = build(arrivals());
    assert.equal(snapshot(g1), snapshot(g2), 'order independence');
    if (g1.placeholders().length) withGaps++;
    maxSize = Math.max(maxSize, g1.size());
    // topo: causal, complete, no dups
    const topo = g1.topoOrder();
    assert.equal(new Set(topo).size, topo.length); assert.equal(topo.length, g1.size());
    const pos = new Map(topo.map((m, i) => [m, i]));
    for (const mid of topo) for (const p of g1.get(mid).parents) if (g1.has(p)) assert.ok(pos.get(p) < pos.get(mid), 'child before parent');
    // heads have no present children; every present non-head has a present child
    for (const h of g1.heads()) assert.ok(!topo.some((m) => g1.get(m).parents.includes(h)));
    for (const ph of g1.placeholders()) assert.ok(!g1.heads().includes(ph.mid));
    // closure
    for (let k = 0; k < 4; k++) {
      const all = topo;
      const reqHeads = all.length ? Array.from({ length: Math.floor(rng() * 3) }, () => all[Math.floor(rng() * all.length)]) : [];
      const want = all.length ? Array.from({ length: Math.floor(rng() * 4) }, () => all[Math.floor(rng() * all.length)]) : [];
      const limit = rng() < 0.5 ? Infinity : Math.floor(rng() * 10);
      const res = g1.closure({ want, requesterHeads: reqHeads, limit });
      const mids = res.map((m) => m.mid);
      assert.equal(new Set(mids).size, mids.length); assert.ok(mids.length <= limit);
      const known = new Set(); for (const h of reqHeads) { known.add(h); for (const a of g1.ancestors(h)) known.add(a); }
      const rpos = new Map(mids.map((m, i) => [m, i]));
      for (const m of mids) for (const a of g1.ancestors(m)) { if (known.has(a) && !rpos.has(a)) continue; if (!rpos.has(a)) { assert.ok(false, 'ancestor missing from prefix'); } assert.ok(rpos.get(a) < rpos.get(m)); }
      if (limit === Infinity) { for (const w of want) { for (const a of [w, ...g1.ancestors(w)]) assert.ok(rpos.has(a), 'want closure incomplete'); } for (const m of all) if (!known.has(m)) assert.ok(rpos.has(m), 'unknown-to-requester omitted'); }
    }
    dags++;
  }
  assert.ok(dags >= 200 && withGaps > 20 && noGenesis > 5 && maxSize >= 20, JSON.stringify({ dags, withGaps, noGenesis, maxSize }));
});

await Promise.all(asyncTests);
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
