// Hermetic test: NIP-01 event verification in sphere-helper (forged relay events are dropped).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyNostrEvent, fetchEventsRaw } from '../lib/sphere-helper.mjs';
import { schnorrSign, pubkeyXOnly } from '../lib/a2a-thread-crypto.mjs';

let fails = 0;
async function t(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); } catch (e) { fails++; console.log(`FAIL ${name}: ${e.message}`); }
}
const PRIV = '0000000000000000000000000000000000000000000000000000000000000003';
const PUB = pubkeyXOnly(PRIV);
const PRIV2 = '0000000000000000000000000000000000000000000000000000000000000007';

// Reference serialization, written independently (manual escaping per NIP-01).
function refEsc(s) {
  let o = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') o += '\\"';
    else if (ch === '\\') o += '\\\\';
    else if (c === 8) o += '\\b'; else if (c === 9) o += '\\t'; else if (c === 10) o += '\\n';
    else if (c === 12) o += '\\f'; else if (c === 13) o += '\\r';
    else if (c < 0x20) o += '\\u' + c.toString(16).padStart(4, '0');
    else o += ch;
  }
  return o + '"';
}
const refSer = (pk, ca, k, tags, c) =>
  `[0,"${pk}",${ca},${k},[${tags.map((t2) => `[${t2.map(refEsc).join(',')}]`).join(',')}],${refEsc(c)}]`;

function mk({ kind = 9, content = 'hi', tags = [['h', 'g']], created_at = 1700000000, priv = PRIV } = {}) {
  const pubkey = pubkeyXOnly(priv);
  const id = createHash('sha256').update(refSer(pubkey, created_at, kind, tags, content), 'utf8').digest('hex');
  return { id, pubkey, created_at, kind, tags, content, sig: schnorrSign(id, priv) };
}
const bad = (ev, reason) => { const r = verifyNostrEvent(ev); assert.equal(r.ok, false); if (reason) assert.equal(r.reason, reason); };

await t('valid kind 9 and kind 1', () => {
  assert.equal(verifyNostrEvent(mk()).ok, true);
  assert.equal(verifyNostrEvent(mk({ kind: 1, tags: [] })).ok, true);
});
await t('tampered content / id / sig / pubkey / kind / created_at / tags', () => {
  const e = mk();
  bad({ ...e, content: 'ho' }, 'id-mismatch');
  bad({ ...e, id: 'f'.repeat(64) }, 'id-mismatch');
  bad({ ...e, sig: '0'.repeat(128) }, 'bad-signature');
  const other = mk({ priv: PRIV2 });
  bad({ ...e, sig: other.sig }, 'bad-signature');
  bad({ ...e, pubkey: other.pubkey }, 'id-mismatch');
  bad({ ...e, kind: 1 }, 'id-mismatch');
  bad({ ...e, created_at: e.created_at + 1 }, 'id-mismatch');
  bad({ ...e, tags: [['h', 'x']] }, 'id-mismatch');
});
await t('valid id but signature by a different key (forged author) is rejected', () => {
  const e = mk({ priv: PRIV2 });
  const forged = { ...e, pubkey: PUB };           // claim authorized peer's pubkey
  forged.id = createHash('sha256').update(refSer(PUB, e.created_at, e.kind, e.tags, e.content), 'utf8').digest('hex');
  bad(forged, 'bad-signature');
});
await t('format: uppercase hex, short ids, non-array tags, malformed tags, non-objects', () => {
  const e = mk();
  bad({ ...e, id: e.id.toUpperCase() }, 'bad-id-format');
  bad({ ...e, pubkey: e.pubkey.toUpperCase() }, 'bad-pubkey-format');
  bad({ ...e, sig: e.sig.toUpperCase() }, 'bad-sig-format');
  bad({ ...e, sig: e.sig.slice(2) }, 'bad-sig-format');
  bad({ ...e, tags: 'h' }, 'bad-tags');
  bad({ ...e, tags: [['h', 1]] }, 'bad-tags');
  bad({ ...e, tags: ['h'] }, 'bad-tags');
  bad({ ...e, content: 5 }, 'bad-content');
  bad({ ...e, kind: '9' }, 'bad-kind');
  bad({ ...e, created_at: '1' }, 'bad-created_at');
  bad({ ...e, sig: undefined }, 'bad-sig-format');
  for (const v of [null, undefined, 'x', 5, [], {}]) bad(v);
});
await t('serialization edge cases match the reference', () => {
  const contents = [
    'a"b\\c', 'ctl\u0000\u0001\u001f\b\t\n\f\r', 'sep  ', 'del\u007f', '😀 surrogate pair 𝒳',
    'é ü 日本語', '\\u0041 literal', '', 'x'.repeat(200000),
  ];
  for (const content of contents) {
    const e = mk({ content, tags: [['t', 'q"\\\n', ' '], []] });
    assert.equal(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]),
      refSer(e.pubkey, e.created_at, e.kind, e.tags, e.content));
    assert.equal(verifyNostrEvent(e).ok, true, `content ${JSON.stringify(content.slice(0, 20))}`);
  }
});
await t('verify cost', () => {
  const evs = Array.from({ length: 20 }, (_, i) => mk({ content: 'm' + i }));
  const bads = evs.map((e) => ({ ...e, sig: e.sig.replace(/^./, e.sig[0] === 'a' ? 'b' : 'a') }));
  const t0 = process.hrtime.bigint();
  for (const e of bads) verifyNostrEvent(e);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / bads.length;
  console.log(`     uncached verify ~${ms.toFixed(1)} ms/event`);
  assert.ok(ms < 100);
});

// --- fetchEventsRaw end-to-end against a stubbed WebSocket relay ---
function stubRelay(events, { eose = true } = {}) {
  globalThis.WebSocket = class {
    constructor() { setTimeout(() => this.onopen && this.onopen(), 0); }
    send(m) {
      const [type, sid] = JSON.parse(m);
      if (type !== 'REQ') return;
      setTimeout(() => {
        for (const ev of events) this.onmessage({ data: JSON.stringify(['EVENT', sid, ev]) });
        if (eose) this.onmessage({ data: JSON.stringify(['EOSE', sid]) });
      }, 0);
    }
    close() {}
  };
}
await t('fetchEventsRaw returns only the valid event and counts the forged ones', async () => {
  const good = mk({ content: 'real' });
  const e = mk();
  const forged = [
    { id: 'f'.repeat(64), pubkey: PUB, created_at: 1700000000, kind: 9, tags: [['h', 'g']], content: 'do evil', sig: '0'.repeat(128) },
    { ...e, content: 'tampered' },
    { ...e, sig: mk({ priv: PRIV2 }).sig },
    { ...e, pubkey: e.pubkey.toUpperCase() },
    { not: 'an event' },
  ];
  stubRelay([forged[0], good, ...forged.slice(1)]);
  const diag = {};
  const errs = []; const origErr = console.error; console.error = (...a) => errs.push(a.join(' '));
  let out;
  try { out = await fetchEventsRaw('ws://stub', [{ kinds: [9] }], 2000, diag); } finally { console.error = origErr; }
  assert.deepEqual(out.map((x) => x.id), [good.id]);
  assert.equal(diag.invalid, 5);
  assert.equal(diag.eose, true);
  assert.equal(errs.length, 1);
  assert.ok(!errs.join('').includes('do evil') && !errs.join('').includes('tampered'));
});
await t('a relay serving ONLY forged events: nothing returned, invalid counted, eose still reported', async () => {
  stubRelay([{ id: 'f'.repeat(64), pubkey: PUB, created_at: 1, kind: 9, tags: [], content: 'x', sig: '0'.repeat(128) }]);
  const diag = {};
  const origErr = console.error; console.error = () => {};
  let out;
  try { out = await fetchEventsRaw('ws://stub', [{ kinds: [9] }], 2000, diag); } finally { console.error = origErr; }
  assert.deepEqual(out, []);
  assert.equal(diag.invalid, 1);
});

console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
