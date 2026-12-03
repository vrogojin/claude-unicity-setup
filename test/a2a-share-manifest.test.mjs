// a2a-share-manifest.test.mjs — manifest validation (strict, bounded), message extraction (tolerant of prose, hostile input), sanitation, redaction,
// and agreement between schemas/a2a-attachments.schema.json and the reference validator. Hermetic.   Run: node test/a2a-share-manifest.test.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  LIMITS, SCHEMA_ID, ENC_ALG, validateManifest, parseManifest, extractFromMessage, summarize, composeMarkdown, sanitizeFilename, redactText, redactUrl,
  parseDuration, cleanText, encryptedSize, newKey, keyToString, schemaText, readSecretFile,
} from '../lib/a2a-share-lib.mjs';
import { writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from './lib/share-fakes.mjs';

const { t, done, tmp } = runner('a2a-share-manifest');
const H = 'a'.repeat(64);
const pub = (o = {}) => ({ name: 'a.png', url: 'https://x.example/a.png', sha256: H, size: 10, mime: 'image/png', policy: 'public', ...o });
const encOf = (size = 10, o = {}) => ({ alg: ENC_ALG, key: keyToString(newKey()), chunk: LIMITS.chunkDefault, ciphertext_sha256: H, ciphertext_size: encryptedSize(size, LIMITS.chunkDefault), ...o });
const man = (files = [pub()], o = {}) => ({ schema: SCHEMA_ID, interpret: 'read it', files, ...o });
const ok = (m) => { const r = validateManifest(m); assert.ok(r.ok, r.errors.join('; ')); return r; };
const bad = (m, frag) => { const r = validateManifest(m); assert.ok(!r.ok, 'should be rejected'); if (frag) assert.ok(r.errors.some((e) => e.includes(frag)), `${frag} in ${r.errors}`); };

await t('valid manifests: public, encrypted, credentialed (every auth type), extras allowed', () => {
  ok(man());
  ok(man([pub({ policy: 'encrypted', enc: encOf() })]));
  ok(man([pub({ policy: 'encrypted', enc: encOf(), auth: { type: 'bearer' } })]));
  for (const auth of [{ type: 'bearer', token: 'abc', expires: '2030-01-01T00:00:00Z' }, { type: 'header', header: 'X-Api-Key', token: 't' }, { type: 'query', param: 'tk', token: 't' }, { type: 'presigned' }]) ok(man([pub({ policy: 'credentialed', auth })]));
  ok(man([pub({ note: 'n', role: 'screenshot', same_host: true, alt_urls: ['ipfs://bafkreiabcdefghij'], vendor_x: { anything: [1, 2] } })], { extra: 'sender defined', more: { a: 1 } }));
});
await t('required fields and types are enforced', () => {
  bad(null); bad([]); bad('x'); bad({}); bad(man([], {})); bad(man(Array.from({ length: LIMITS.maxFiles + 1 }, () => pub()), 'files'));
  bad({ ...man(), schema: 'a2a-attachments/2' }, 'schema'); bad({ ...man(), interpret: '' }, 'interpret'); bad({ ...man(), interpret: 'x'.repeat(LIMITS.maxInterpret + 1) }, 'interpret');
  for (const k of ['name', 'url', 'sha256', 'size', 'mime', 'policy']) { const f = pub(); delete f[k]; bad(man([f]), k); }
  bad(man([pub({ sha256: 'A'.repeat(64) })]), 'sha256'); bad(man([pub({ sha256: 'a'.repeat(63) })]), 'sha256');
  bad(man([pub({ size: -1 })]), 'size'); bad(man([pub({ size: 1.5 })]), 'size'); bad(man([pub({ size: '10' })]), 'size'); bad(man([pub({ size: 2 ** 60 })]), 'size');
  bad(man([pub({ mime: 'text' })]), 'mime'); bad(man([pub({ mime: 'text/plain; charset=utf-8' })]), 'mime');
  bad(man([pub({ policy: 'secret' })]), 'policy'); bad(man([pub({ name: '' })]), 'name'); bad(man([pub({ name: 'a\nb' })]), 'name'); bad(man([pub({ name: 'x'.repeat(256) })]), 'name');
  bad(man([pub({ note: 'x'.repeat(501) })]), 'note'); bad(man([pub({ same_host: 'yes' })]), 'same_host'); bad(man(['str']), 'files[0]');
});
await t('URLs: only https/http/ipfs/file, no whitespace or control characters, bounded', () => {
  for (const u of ['javascript:alert(1)', 'data:text/plain,hi', 'ftp://x/y', 'gopher://x', '//x/y', 'x', 'https://x/ y', 'https://x/\u0000', `https://x/${'a'.repeat(LIMITS.maxUrl)}`, 'https://', '']) bad(man([pub({ url: u })]), 'url');
  for (const u of ['https://x/y?a=b#c', 'http://127.0.0.1:1/y', 'ipfs://bafkreiabcdefghij', 'file:///srv/share/a.bin']) ok(man([pub({ url: u })]));
  bad(man([pub({ alt_urls: ['javascript:1'] })]), 'alt_urls'); bad(man([pub({ alt_urls: Array(5).fill('https://x/y') })]), 'alt_urls');
});
await t('policy cross rules: encrypted needs enc, enc only when encrypted, credentialed needs auth, public has no auth', () => {
  bad(man([pub({ policy: 'encrypted' })]), 'enc'); bad(man([pub({ enc: encOf() })]), 'enc'); bad(man([pub({ policy: 'credentialed' })]), 'auth'); bad(man([pub({ auth: { type: 'bearer' } })]), 'auth');
  bad(man([pub({ policy: 'credentialed', enc: encOf(), auth: { type: 'bearer' } })]), 'enc');
});
await t('enc and auth detail checks', () => {
  const e = (o) => man([pub({ policy: 'encrypted', enc: encOf(10, o) })]);
  bad(e({ alg: 'rot13' }), 'alg'); bad(e({ key: 'short' }), 'key'); bad(e({ chunk: 100 }), 'chunk'); bad(e({ chunk: LIMITS.chunkMax + 1 }), 'chunk'); bad(e({ ciphertext_sha256: 'zz' }), 'ciphertext_sha256');
  bad(e({ ciphertext_size: 5 }), 'inconsistent'); bad(e({ ciphertext_size: encryptedSize(10, LIMITS.chunkDefault) + 1 }), 'inconsistent'); bad(man([pub({ policy: 'encrypted', enc: 'x' })]), 'enc');
  const a = (o) => man([pub({ policy: 'credentialed', auth: o })]);
  bad(a({ type: 'oauth' }), 'type'); bad(a({ type: 'header' }), 'header'); bad(a({ type: 'header', header: 'bad header' }), 'header'); bad(a({ type: 'query', param: 'a b' }), 'param');
  bad(a({ type: 'bearer', token: 'has space' }), 'token'); bad(a({ type: 'bearer', token: 'x'.repeat(LIMITS.maxToken + 1) }), 'token'); bad(a({ type: 'bearer', token: 'a\nb' }), 'token');
  bad(a({ type: 'bearer', expires: 'tomorrow' }), 'expires'); bad(a('bearer'), 'auth');
});
await t('hostile JSON: prototype keys, depth, key counts, huge manifests never throw', () => {
  bad(JSON.parse('{"schema":"a2a-attachments/1","interpret":"x","files":[],"__proto__":{"x":1}}'), 'forbidden');
  bad(man([pub({ constructor: { x: 1 } })]), 'forbidden'); bad(man([pub({ extra: JSON.parse('{"a":{"b":{"c":{"d":{"e":{"f":{"g":1}}}}}}}') })]), 'deeply');
  bad(man([pub(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, i])))]), 'too many keys');
  assert.equal(parseManifest('x'.repeat(LIMITS.maxManifestBytes + 1)).ok, false); assert.equal(parseManifest('{"a":').ok, false); assert.equal(parseManifest('[]').ok, false); assert.equal(parseManifest(null).ok, false);
  const r = parseManifest(JSON.stringify(man())); assert.ok(r.ok);
  assert.equal(({}).polluted, undefined);
});
await t('fuzz: random mutations never throw and invalid ones never validate', () => {
  const base = man([pub({ policy: 'encrypted', enc: encOf(), note: 'n' })]); const junk = [null, undefined, 0, -1, 1e99, NaN, '', 'x', [], {}, true, '\u0000', 'a'.repeat(5000)];
  const paths = [[], ['files'], ['files', 0], ['files', 0, 'enc'], ['files', 0, 'size'], ['files', 0, 'url'], ['files', 0, 'sha256'], ['files', 0, 'policy'], ['schema'], ['interpret']];
  let rejected = 0;
  for (let i = 0; i < 400; i++) {
    const m = JSON.parse(JSON.stringify(base)); const p = paths[i % paths.length]; const v = junk[(i * 7) % junk.length];
    let o = m; for (const k of p.slice(0, -1)) o = o[k];
    if (p.length) o[p[p.length - 1]] = v; const r = validateManifest(p.length ? m : v);
    if (!r.ok) rejected++; else assert.deepEqual(r.value, p.length ? m : v);
  }
  assert.ok(rejected > 300);
  for (let i = 0; i < 200; i++) assert.doesNotThrow(() => parseManifest(randomBytes(1 + (i % 50)).toString('latin1')));
});

// ------------------------------------------------------------------ schema agreement
function check(schema, v, root, errs, path = '$') {   // the JSON Schema subset the file uses
  if (schema.$ref) { const s = schema.$ref.split('/').slice(1).reduce((a, k) => a[k], root); return check({ ...s, ...Object.fromEntries(Object.entries(schema).filter(([k]) => k !== '$ref')) }, v, root, errs, path); }
  const isObj = v !== null && typeof v === 'object' && !Array.isArray(v);
  if ('const' in schema && v !== schema.const) errs.push(`${path} const`);
  if (schema.enum && !schema.enum.includes(v)) errs.push(`${path} enum`);
  if (schema.type === 'object' && !isObj) { errs.push(`${path} type`); return; }
  if (schema.type === 'array' && !Array.isArray(v)) { errs.push(`${path} type`); return; }
  if (schema.type === 'string' && typeof v !== 'string') { errs.push(`${path} type`); return; }
  if (schema.type === 'integer' && !Number.isInteger(v)) { errs.push(`${path} type`); return; }
  if (schema.type === 'boolean' && typeof v !== 'boolean') { errs.push(`${path} type`); return; }
  if (typeof v === 'string') {
    if (schema.minLength !== undefined && v.length < schema.minLength) errs.push(`${path} minLength`);
    if (schema.maxLength !== undefined && v.length > schema.maxLength) errs.push(`${path} maxLength`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(v)) errs.push(`${path} pattern`);
    if (schema.format === 'date-time' && !Number.isFinite(Date.parse(v))) errs.push(`${path} date-time`);
  }
  if (typeof v === 'number') { if (schema.minimum !== undefined && v < schema.minimum) errs.push(`${path} minimum`); if (schema.maximum !== undefined && v > schema.maximum) errs.push(`${path} maximum`); }
  if (Array.isArray(v)) {
    if (schema.minItems !== undefined && v.length < schema.minItems) errs.push(`${path} minItems`);
    if (schema.maxItems !== undefined && v.length > schema.maxItems) errs.push(`${path} maxItems`);
    if (schema.items) v.forEach((x, i) => check(schema.items, x, root, errs, `${path}[${i}]`));
  }
  if (isObj) {
    for (const r of schema.required || []) if (!(r in v)) errs.push(`${path}.${r} required`);
    for (const [k, s] of Object.entries(schema.properties || {})) if (k in v) check(s, v[k], root, errs, `${path}.${k}`);
    if (schema.not) { const e2 = []; check(schema.not, v, root, e2, path); if (!e2.length) errs.push(`${path} not`); }
  }
  for (const s of schema.allOf || []) check(s, v, root, errs, path);
  if (schema.if) { const e1 = []; check(schema.if, v, root, e1, path); if (!e1.length) { if (schema.then) check(schema.then, v, root, errs, path); } else if (schema.else) check(schema.else, v, root, errs, path); }
}
await t('the JSON Schema file and the reference validator agree on a corpus of valid and invalid manifests', () => {
  const schema = JSON.parse(schemaText()); assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  const corpus = [
    man(), man([pub({ policy: 'encrypted', enc: encOf() })]), man([pub({ policy: 'credentialed', auth: { type: 'header', header: 'X-K', token: 't' } })]), man([pub({ policy: 'credentialed', auth: { type: 'presigned', expires: '2030-01-01T00:00:00Z' } })]),
    man([pub({ vendor: 1 })], { extra: 1 }), man([pub({ alt_urls: ['ipfs://bafkreiabcdefghij'], same_host: true, note: 'n', role: 'r' })]),
    {}, man([]), { ...man(), schema: 'x' }, { ...man(), interpret: '' }, man([pub({ sha256: 'g'.repeat(64) })]), man([pub({ size: -3 })]), man([pub({ mime: 'nope' })]), man([pub({ policy: 'weird' })]),
    man([pub({ policy: 'encrypted' })]), man([pub({ enc: encOf() })]), man([pub({ policy: 'credentialed' })]), man([pub({ auth: { type: 'bearer' } })]),
    man([pub({ policy: 'credentialed', auth: { type: 'header' } })]), man([pub({ policy: 'credentialed', auth: { type: 'bearer', token: 'a b' } })]), man([pub({ policy: 'credentialed', auth: { type: 'x' } })]),
    man([pub({ policy: 'encrypted', enc: encOf(10, { key: 'zzz' }) })]), man([pub({ policy: 'encrypted', enc: encOf(10, { chunk: 5 }) })]), man([pub({ url: 'javascript:1' })]), man([pub({ name: '' })]),
    man(Array.from({ length: 17 }, () => pub())), man([pub({ note: 'x'.repeat(501) })]), man([pub({ alt_urls: Array(5).fill('https://x/y') })]),
  ];
  for (const m of corpus) { const errs = []; check(schema, m, schema, errs); assert.equal(errs.length === 0, validateManifest(m).ok, `${JSON.stringify(m).slice(0, 120)} schema:${errs.slice(0, 2)} lib:${validateManifest(m).errors.slice(0, 2)}`); }
});
await t('the schema carries the same numeric limits as LIMITS', () => {
  const s = JSON.parse(schemaText()); const f = s.$defs.file.properties;
  assert.equal(s.properties.files.maxItems, LIMITS.maxFiles); assert.equal(s.properties.interpret.maxLength, LIMITS.maxInterpret); assert.equal(f.name.maxLength, LIMITS.maxName);
  assert.equal(s.$defs.url.maxLength, LIMITS.maxUrl); assert.equal(f.mime.maxLength, LIMITS.maxMime); assert.equal(f.note.maxLength, LIMITS.maxNote); assert.equal(f.role.maxLength, LIMITS.maxRole);
  assert.equal(f.alt_urls.maxItems, LIMITS.maxAltUrls); assert.equal(f.enc.properties.chunk.minimum, LIMITS.chunkMin); assert.equal(f.enc.properties.chunk.maximum, LIMITS.chunkMax);
  assert.equal(f.auth.properties.token.maxLength, LIMITS.maxToken); assert.equal(s.$defs.header.maxLength, LIMITS.maxHeader); assert.equal(f.enc.properties.alg.const, ENC_ALG); assert.equal(s.properties.schema.const, SCHEMA_ID);
  assert.deepEqual(f.policy.enum, ['public', 'encrypted', 'credentialed']);
  assert.ok(s.description.includes(String(LIMITS.maxManifestBytes)));
});

// ------------------------------------------------------------------ extraction
const fence = (m, mark = '```') => `${mark}a2a-attachments\n${JSON.stringify(m, null, 2)}\n${mark}`;
await t('extract: links of every Markdown form, manifests, prose around them, order and dedup', () => {
  const msg = `Hi! Here is the log: [run.log](https://h.example/run.log), also <https://h.example/b.bin> and a bare https://h.example/c.zip, plus ![shot](https://h.example/s.png "title").\n`
    + `Same again [dup](https://h.example/run.log) and an angle form [sp](<https://h.example/a b(1).png>).\n\n${fence(man([pub()]))}\n\nBye. ftp://nope/x and javascript:alert(1) and [bad](javascript:alert(1)) are ignored.`;
  const r = extractFromMessage(msg);
  const urls = r.links.map((l) => l.url);
  for (const u of ['https://h.example/run.log', 'https://h.example/b.bin', 'https://h.example/c.zip', 'https://h.example/s.png']) assert.ok(urls.includes(u), u);
  assert.equal(urls.filter((u) => u === 'https://h.example/run.log').length, 1); assert.ok(!urls.some((u) => /javascript|ftp:/.test(u)));
  assert.equal(r.manifests.length, 1); assert.ok(r.manifests[0].ok);
});
await t('extract: ~~~ fences, CRLF, a manifest that is invalid or too large is reported not thrown, extra manifests capped', () => {
  assert.ok(extractFromMessage(fence(man(), '~~~')).manifests[0].ok);
  assert.ok(extractFromMessage(fence(man()).replace(/\n/g, '\r\n')).manifests[0].ok);
  const inv = extractFromMessage('```a2a-attachments\n{not json\n```'); assert.equal(inv.manifests[0].ok, false);
  const big = extractFromMessage(`\`\`\`a2a-attachments\n${' '.repeat(LIMITS.maxManifestBytes + 10)}\n\`\`\``); assert.equal(big.manifests[0].ok, false);
  const many = extractFromMessage(Array(LIMITS.maxManifestsPerMessage + 3).fill(fence(man())).join('\n')); assert.equal(many.manifests.length, LIMITS.maxManifestsPerMessage); assert.ok(many.warnings.length);
  const open = extractFromMessage('```a2a-attachments\n{"x":1}\nno closing fence'); assert.equal(open.manifests.length, 0); assert.ok(open.warnings.length);
  assert.equal(extractFromMessage('```json\n{"schema":"a2a-attachments/1"}\n```').manifests.length, 0);
  assert.equal(extractFromMessage('    ```a2a-attachments\n{}\n```').manifests.length, 0, 'an indented (code block) fence is not a manifest');
});
await t('extract: bounded work on hostile text (huge, many links, nested brackets, binary)', () => {
  const t0 = Date.now();
  const many = extractFromMessage(Array.from({ length: 5000 }, (_, i) => `[l${i}](https://h.example/${i})`).join(' ')); assert.equal(many.links.length, LIMITS.maxLinks);
  extractFromMessage('['.repeat(200000) + '(' .repeat(1000)); extractFromMessage(`[${'a'.repeat(100000)}](https://x)`); extractFromMessage('https://'.repeat(50000)); extractFromMessage(randomBytes(300000).toString('latin1'));
  const huge = extractFromMessage('x'.repeat(LIMITS.maxMessageBytes + 5000)); assert.ok(huge.warnings.some((w) => w.includes('truncated')));
  extractFromMessage(`[a](${'x'.repeat(2040)}\n`.repeat(500)); extractFromMessage(`[a](${'x'.repeat(2040)} ${'y'.repeat(190)}\n`.repeat(400));   // unclosed links: no polynomial backtracking
  assert.ok(Date.now() - t0 < 5000, 'hostile input must not take long');
  assert.deepEqual(extractFromMessage('[t](https://h.example/a "title") [u](<https://h.example/b c>) [v](https://h.example/c )').links.map((l) => l.url), ['https://h.example/a', 'https://h.example/c'], 'titles still parse; a destination with a space is not a valid URL');
  assert.deepEqual(extractFromMessage(null).links, []); assert.deepEqual(extractFromMessage('').manifests, []);
});
await t('summarize never exposes the key or the token and cleans untrusted strings', () => {
  const m = man([pub({ policy: 'encrypted', enc: encOf(), auth: { type: 'bearer', token: 'SUPERSECRETTOKEN' }, note: 'n\u202ee\u001b[31m', role: 'r\u001b[2J\u202e', name: 'a.txt', url: 'https://h.example/f?X-Sig=SECRETSIG', vendor: 1, 'k\u001b\u202e': 2 })], { x: 1, interpret: 'do\u0000 this\u202e' });
  const s = summarize(ok(m).value); const text = JSON.stringify(s);
  assert.ok(!text.includes('SUPERSECRETTOKEN') && !text.includes(m.files[0].enc.key) && !text.includes('SECRETSIG')); assert.ok(!/[\u202e\u001b\u0000]/.test(text));
  assert.deepEqual(s.extra_keys, ['x']); assert.deepEqual(s.files[0].extra_keys, ['vendor', 'k  ']); assert.equal(s.files[0].role, 'r [2J '); assert.equal(s.files[0].auth.has_token, true);
});
await t('composeMarkdown: link + fenced manifest that extracts back to the same manifest', () => {
  const m = ok(man([pub({ name: 'we[ird](x).png', url: 'https://h.example/a b.png'.replace(' ', '%20'), note: 'a `note`' }), pub({ policy: 'encrypted', enc: encOf() })])).value;
  const r = extractFromMessage(composeMarkdown(m)); assert.deepEqual(r.manifests[0].value, m); assert.ok(r.links.length >= 1);
  assert.ok(composeMarkdown(m).includes('```a2a-attachments\n'));
});

// ------------------------------------------------------------------ helpers
await t('sanitizeFilename: traversal, dotfiles, controls, reserved names, length, unicode', () => {
  const cases = { '../../etc/passwd': 'passwd', '..\\..\\win\\x.exe': 'x.exe', '/abs/path/file.txt': 'file.txt', '.bashrc': '_bashrc', '...': 'file', '..': 'file', '.': 'file', '': 'file', '   ': 'file', 'a\u0000b.txt': 'a_b.txt',
    'con': '_con', 'NUL.txt': '_NUL.txt', 'a/b/': 'file', '-rf': '_rf', 'x<y>:z|?.txt': 'x_y__z__.txt', 'trail. ': 'trail', 'two..dots': 'two_dots', 'é.txt': 'é.txt' };
  for (const [i, o] of Object.entries(cases)) assert.equal(sanitizeFilename(i), o, JSON.stringify(i));
  const long = sanitizeFilename(`${'x'.repeat(300)}.tar.gz`); assert.ok(Buffer.byteLength(long) <= 120 && long.endsWith('.gz'));
  const mb = sanitizeFilename('é'.repeat(200)); assert.ok(Buffer.byteLength(mb) <= 120);
  for (const x of ['a', '.hidden', '../x', 'a\nb', '\u202efdp.exe']) { const s = sanitizeFilename(x); assert.ok(!/[\\/\u0000-\u001f\u202e]/.test(s) && !s.startsWith('.') && s !== '..'); }
});
await t('redaction: URLs lose userinfo and query; known secrets vanish from any text', () => {
  assert.equal(redactUrl('https://u:p@h.example/p/a.bin?X-Amz-Signature=abc&t=1#f'), 'https://h.example/p/a.bin?<redacted>'); assert.equal(redactUrl('https://h.example/p'), 'https://h.example/p'); assert.equal(redactUrl('nonsense'), '<unparseable url>');
  for (const u of ['https://[2606:4700:4700::1111]/object?token=DUMMY_SECRET', 'https://store.example/object?label=)&signature=DUMMY_SECRET', 'https://h.example/a]?sig=DUMMY_SECRET']) {
    assert.ok(!redactText(`see <${u}> and (${u})`).includes('DUMMY_SECRET'), u); assert.ok(!redactUrl(u).includes('DUMMY_SECRET'), u);
  }
  const r = redactText('GET https://h.example/f?token=SECRETVALUE failed; key=KEYMATERIAL123 seen', ['KEYMATERIAL123', 'short']);
  assert.ok(!r.includes('SECRETVALUE') && !r.includes('KEYMATERIAL123') && r.includes('[redacted]'));
});
await t('parseDuration, cleanText, readSecretFile', () => {
  assert.equal(parseDuration('90s'), 90000); assert.equal(parseDuration('24h'), 86400000); assert.equal(parseDuration('7d'), 604800000); assert.equal(parseDuration('15m'), 900000);
  for (const b of ['', '24', 'h', '-5m', '1w', '5 minutes', null, '99999999d']) assert.throws(() => parseDuration(b), (e) => e.code === 'bad_ttl');
  assert.equal(cleanText('a\u001b[2Jb\u202ec'), 'a [2Jb c');
  const d = tmp(); const f = join(d, 'tok'); writeFileSync(f, ' secret-token\n', { mode: 0o600 }); assert.equal(readSecretFile(f), 'secret-token');
  chmodSync(f, 0o644); assert.throws(() => readSecretFile(f), (e) => e.code === 'bad_secret_file'); assert.throws(() => readSecretFile(d), (e) => e.code === 'bad_secret_file');
});

done();
