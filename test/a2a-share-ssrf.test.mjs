// a2a-share-ssrf.test.mjs — the SSRF guard for peer-supplied URLs (docs/a2a-sharing.md "Threat model"): address table (v4, v6, mapped, URL host forms),
// DNS answers (private, mixed, pinned connection), redirects (limit, re-vetting, downgrade, credential isolation), timeouts. Loopback servers only.
// Run: node test/a2a-share-ssrf.test.mjs
import assert from 'node:assert/strict';
import { classifyAddress, checkUrl, resolveVetted, guardedGet, nextHop, MAX_REDIRECTS, readBody } from '../lib/a2a-share-net.mjs';
import { listen, runner } from './lib/share-fakes.mjs';

const { t, done } = runner('a2a-share-ssrf');
const code = (c) => (e) => e.code === c;
const blockedCodes = new Set(['host_blocked', 'bad_scheme', 'bad_url', 'downgrade']);
const refused = (e) => blockedCodes.has(e.code);

await t('address table: every private/reserved v4 and v6 form is blocked, public ones pass', () => {
  const blocked = ['0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255', '100.100.100.200', '127.0.0.1', '127.255.255.254', '169.254.169.254', '169.254.0.1', '172.16.0.1', '172.31.255.255',
    '192.0.0.1', '192.0.2.1', '192.168.0.1', '192.168.255.255', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fe80::1', 'febf::1', 'fc00::1', 'fd00:ec2::254', 'fdff::1', 'ff02::1', 'fec0::1', '2001:db8::1', '2001::1', '100::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe',
    '::127.0.0.1', '::7f00:1', '0:0:0:0:0:ffff:c0a8:1', '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::1', '2002:a9fe:a9fe::', '64:ff9b:1::808:808', '64:ff9b:1:ffff::1', 'fe80::1%eth0', '::FFFF:127.0.0.1'];
  for (const a of blocked) assert.ok(classifyAddress(a), `${a} must be blocked`);
  const open = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '192.169.0.1', '198.17.255.255', '198.20.0.1', '223.255.255.255',
    '2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001:81b::200e', '::ffff:8.8.8.8', '::ffff:808:808', '64:ff9b::808:808', '2002:808:808::1'];
  for (const a of open) assert.equal(classifyAddress(a), null, `${a} must be allowed`);
  assert.ok(classifyAddress('not-an-ip') && classifyAddress(''));
});
await t('URL host forms: decimal, octal, hex, short, bracketed v6 and mapped addresses are normalised and blocked', () => {
  const urls = ['https://2130706433/', 'https://0x7f000001/', 'https://0x7f.0.0.1/', 'https://0177.0.0.1/', 'https://0177.0.0.01/', 'https://127.1/', 'https://127.0.1/', 'https://0/', 'https://0.0.0.0/', 'https://017700000001/',
    'https://[::1]/', 'https://[0:0:0:0:0:0:0:1]/', 'https://[::ffff:7f00:1]/', 'https://[::ffff:127.0.0.1]/', 'https://[::ffff:0:0]/', 'https://[fe80::1]/', 'https://[fd00:ec2::254]/', 'https://169.254.169.254/latest/meta-data/',
    'https://2852039166/', 'https://0xa9fea9fe/', 'https://10.0.0.1:8443/x', 'https://192.168.1.1./', 'https://[::ffff:a9fe:a9fe]/'];
  for (const u of urls) assert.throws(() => checkUrl(u), code('host_blocked'), u);
  for (const u of ['https://8.8.8.8/x', 'https://[2606:4700:4700::1111]/', 'https://example.com/a?b=c', 'https://0x08080808/']) assert.doesNotThrow(() => checkUrl(u), u);
});
await t('scheme and userinfo rules', () => {
  for (const u of ['ftp://x/y', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/plain,x', 'gopher://x', 'ipfs://bafy', '//x', 'not a url', '']) assert.throws(() => checkUrl(u), (e) => e.code === 'bad_scheme' || e.code === 'bad_url', u);
  assert.throws(() => checkUrl('https://user:pw@example.com/'), code('bad_url')); assert.throws(() => checkUrl('https://user@example.com/'), code('bad_url'));
  assert.throws(() => checkUrl('http://example.com/'), code('bad_scheme')); assert.throws(() => checkUrl('http://8.8.8.8/'), code('bad_scheme'));
  assert.doesNotThrow(() => checkUrl('http://files.lan/', { allowHosts: ['files.lan'] })); assert.doesNotThrow(() => checkUrl('http://127.0.0.1:9/', { allowHosts: ['127.0.0.1'] })); assert.doesNotThrow(() => checkUrl('https://[::1]/', { allowHosts: ['[::1]'] }));
  assert.throws(() => checkUrl('http://other.lan/', { allowHosts: ['files.lan'] }), code('bad_scheme')); assert.throws(() => checkUrl('https://127.0.0.2/', { allowHosts: ['127.0.0.1'] }), code('host_blocked'));
});
await t('DNS answers: any private address in the answer blocks, allowlist overrides, failures are clean', async () => {
  const L = (...addrs) => async () => addrs.map((a) => ({ address: a, family: a.includes(':') ? 6 : 4 }));
  await assert.rejects(resolveVetted('evil.test', [], L('127.0.0.1')), code('host_blocked'));
  await assert.rejects(resolveVetted('evil.test', [], L('93.184.216.34', '10.0.0.5')), code('host_blocked'));
  await assert.rejects(resolveVetted('evil.test', [], L('::ffff:169.254.169.254')), code('host_blocked'));
  await assert.rejects(resolveVetted('evil.test', [], L('::1')), code('host_blocked'));
  await assert.rejects(resolveVetted('evil.test', [], async () => []), code('dns_failed'));
  await assert.rejects(resolveVetted('evil.test', [], async () => { throw new Error('ENOTFOUND'); }), code('dns_failed'));
  assert.deepEqual(await resolveVetted('ok.test', [], L('93.184.216.34')), { address: '93.184.216.34', family: 4 });
  assert.deepEqual(await resolveVetted('lan.test', ['lan.test'], L('192.168.1.5')), { address: '192.168.1.5', family: 4 });
  await assert.rejects(resolveVetted('127.0.0.1', [], L()), code('host_blocked')); assert.deepEqual(await resolveVetted('127.0.0.1', ['127.0.0.1'], L()), { address: '127.0.0.1', family: 4 });
  await assert.rejects(resolveVetted('[::1]', [], L()), code('host_blocked'));
});
await t('a name that resolves to a private address never reaches the server (no connection is made)', async () => {
  let hits = 0; const srv = await listen((req, res) => { hits++; res.end('x'); });
  const lookup = async () => [{ address: '127.0.0.1', family: 4 }];
  await assert.rejects(guardedGet(`https://evil.test:${srv.port}/x`, { lookup }), code('host_blocked'));
  await assert.rejects(guardedGet(`http://127.0.0.1:${srv.port}/x`), code('bad_scheme'));
  await assert.rejects(guardedGet(`https://127.0.0.1:${srv.port}/x`), code('host_blocked'));
  assert.equal(hits, 0); await srv.close();
});
await t('the connection is pinned to the vetted address (a second resolution cannot rebind it)', async () => {
  const seen = []; const srv = await listen((req, res) => { seen.push(req.headers.host); res.end('pinned'); });
  let calls = 0; const lookup = async () => { calls++; return [{ address: calls === 1 ? '127.0.0.1' : '10.9.9.9', family: 4 }]; };
  const r = await guardedGet(`http://files.test:${srv.port}/x`, { allowHosts: ['files.test'], lookup });
  assert.equal(r.status, 200); assert.equal((await readBody(r)).toString(), 'pinned'); assert.equal(calls, 1); assert.deepEqual(seen, [`files.test:${srv.port}`]); await srv.close();
});
await t('redirects: followed up to the limit, relative Location works, over the limit refused', async () => {
  const srv = await listen((req, res) => {
    const n = /^\/r(\d+)$/.exec(req.url); if (n) { res.statusCode = 302; res.setHeader('location', Number(n[1]) < 9 ? `/r${Number(n[1]) + 1}` : '/final'); return res.end(); }
    res.end(req.url === '/final' ? 'done' : 'start');
  });
  const opts = { allowHosts: ['127.0.0.1'] };
  const ok = await guardedGet(`${srv.url}/r${9 - MAX_REDIRECTS + 1}`, opts); assert.equal((await readBody(ok)).toString(), 'done'); assert.ok(ok.finalUrl.pathname === '/final');
  await assert.rejects(guardedGet(`${srv.url}/r${9 - MAX_REDIRECTS}`, opts), code('too_many_redirects')); await srv.close();
});
await t('a redirect body is destroyed, not drained: an endless 302 body stops consuming bandwidth', async () => {
  let closed = false; let sent = 0;
  const srv = await listen((req, res) => {
    if (req.url === '/final') return res.end('done');
    res.statusCode = 302; res.setHeader('location', '/final'); res.on('close', () => { closed = true; });
    const pump = () => { if (res.destroyed || res.writableEnded) return; sent += 65536; if (res.write(Buffer.alloc(65536))) setImmediate(pump); else res.once('drain', pump); }; pump();
  });
  const r = await guardedGet(`${srv.url}/start`, { allowHosts: ['127.0.0.1'] }); assert.equal((await readBody(r)).toString(), 'done');
  for (let i = 0; i < 100 && !closed; i++) await new Promise((x) => setTimeout(x, 20));
  assert.ok(closed, 'the redirect response was closed'); const at = sent; await new Promise((x) => setTimeout(x, 100)); assert.equal(sent, at, 'nothing more is sent'); await srv.close();
});
await t('redirects are re-vetted at every hop: private, metadata, non-http schemes, missing Location', async () => {
  const targets = ['http://169.254.169.254/latest/meta-data/', 'https://10.0.0.1/', 'https://[::1]/', 'file:///etc/passwd', 'ftp://x/y', 'https://2130706434/', 'http://127.0.0.2/'];
  const srv = await listen((req, res) => { const i = Number(req.url.slice(1)); if (Number.isInteger(i)) { res.statusCode = 301; res.setHeader('location', targets[i]); } else res.statusCode = 302; res.end(); });
  for (let i = 0; i < targets.length; i++) await assert.rejects(guardedGet(`${srv.url}/${i}`, { allowHosts: ['127.0.0.1'] }), refused, targets[i]);
  await assert.rejects(guardedGet(`${srv.url}/none`, { allowHosts: ['127.0.0.1'] }), code('bad_response'));
  let hop = 0; const lookup = async () => [{ address: ++hop === 1 ? '127.0.0.1' : '127.0.0.3', family: 4 }];
  const srv2 = await listen((req, res) => { res.statusCode = 302; res.setHeader('location', `https://second.test:${srv2.port}/`); res.end(); });
  await assert.rejects(guardedGet(`http://first.test:${srv2.port}/`, { allowHosts: ['first.test'], lookup }), code('host_blocked'));
  await srv.close(); await srv2.close();
});
await t('https to http downgrade is refused even for an allowlisted host', () => {
  const cur = new URL('https://a.example/x');
  assert.throws(() => nextHop(cur, 'http://a.example/y', { allowHosts: ['a.example'] }), code('downgrade')); assert.throws(() => nextHop(cur, 'http://127.0.0.1/y', { allowHosts: ['127.0.0.1'] }), code('downgrade'));
  assert.equal(nextHop(cur, '/rel', { allowHosts: [] }).href, 'https://a.example/rel'); assert.equal(nextHop(new URL('http://127.0.0.1:5/x'), 'http://127.0.0.1:5/y', { allowHosts: ['127.0.0.1'] }).pathname, '/y');
  assert.throws(() => nextHop(cur, 'https://10.0.0.1/', {}), code('host_blocked')); assert.throws(() => nextHop(cur, 'http://[', {}), code('bad_url'));
});
await t('credentials go only to the original origin: bearer, header and query tokens are dropped on a cross-origin redirect', async () => {
  const seen = { a: [], b: [] };
  const b = await listen((req, res) => { seen.b.push({ auth: req.headers.authorization, key: req.headers['x-key'], url: req.url }); res.end('b'); });
  const a = await listen((req, res) => {
    seen.a.push({ auth: req.headers.authorization, key: req.headers['x-key'], url: req.url });
    if (req.url.startsWith('/cross')) { res.statusCode = 302; res.setHeader('location', `${b.url}/landing?keep=1`); return res.end(); }
    if (req.url.startsWith('/same')) { res.statusCode = 302; res.setHeader('location', '/landed'); return res.end(); }
    res.end('a');
  });
  const base = { allowHosts: ['127.0.0.1'] };
  for (const auth of [{ type: 'bearer', token: 'TOK-BEARER' }, { type: 'header', header: 'X-Key', token: 'TOK-HEADER' }, { type: 'query', param: 'tk', token: 'TOK-QUERY' }]) {
    seen.a.length = 0; seen.b.length = 0;
    const r = await guardedGet(`${a.url}/cross`, { ...base, auth }); await readBody(r);
    const first = JSON.stringify(seen.a[0]); assert.ok(first.includes(auth.token), `the original origin gets the ${auth.type} credential`);
    assert.ok(!JSON.stringify(seen.b).includes(auth.token), `the other origin must not see the ${auth.type} credential`); assert.equal(seen.b[0].url, '/landing?keep=1');
    seen.a.length = 0; const s = await guardedGet(`${a.url}/same`, { ...base, auth }); await readBody(s);
    assert.ok(seen.a.every((x) => JSON.stringify(x).includes(auth.token)), 'a same-origin redirect keeps the credential');
  }
  assert.ok(!seen.b.some((x) => x.auth), 'port differs => origin differs'); await a.close(); await b.close();
});
await t('forbidden auth header names and non-200 statuses', async () => {
  const srv = await listen((req, res) => { res.statusCode = 404; res.end('nf'); });
  await assert.rejects(guardedGet(`${srv.url}/x`, { allowHosts: ['127.0.0.1'], auth: { type: 'header', header: 'Host', token: 't' } }), code('bad_auth'));
  const r = await guardedGet(`${srv.url}/x`, { allowHosts: ['127.0.0.1'] }); assert.equal(r.status, 404); r.stream.resume(); await srv.close();
});
await t('a server that never answers times out with a clean error', async () => {
  const srv = await listen(() => { /* never respond */ });
  await assert.rejects(guardedGet(`${srv.url}/x`, { allowHosts: ['127.0.0.1'], timeoutMs: 200 }), code('timeout')); await srv.close();
  await assert.rejects(guardedGet('http://127.0.0.1:1/x', { allowHosts: ['127.0.0.1'], timeoutMs: 500 }), (e) => e.code === 'network');
});

done();
