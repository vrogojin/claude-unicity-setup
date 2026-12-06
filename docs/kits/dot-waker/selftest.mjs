// Hermetic self-test of dots/dot-gateway.mjs: plays "ChatGPT" (MCP client + webhook callback) on loopback. No network beyond 127.0.0.1.
import { tmpdir } from 'node:os'; import { statSync, existsSync } from 'node:fs'; import { isPublicIp } from './ssrf.mjs'; import http from 'node:http'; import { spawn, spawnSync } from 'node:child_process'; import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path'; import { fileURLToPath } from 'node:url'; import { createHmac, randomBytes } from 'node:crypto';
const here = dirname(fileURLToPath(import.meta.url)); const gw = join(here, 'dot-gateway.mjs');
const st = mkdtempSync(join(tmpdir(), 'dotgw-')); const PUB = 18787 + Math.floor(Math.random() * 500); const ADM = PUB + 1000;
let secret = 'whsec_' + randomBytes(32).toString('base64'); let key = Buffer.from(secret.slice(6), 'base64'); const secret1 = secret; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0; let total = 0; const check = (n, ok) => { total++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${n}`); if (!ok) fails++; };
const got = []; const cbQueue = []; let redirectHits = 0; let cbDelay = 0;
const redir = http.createServer((q, r) => { redirectHits++; r.writeHead(200); r.end(); }); await new Promise((r) => redir.listen(0, '127.0.0.1', r));
const cb = http.createServer((req, res) => { const parts = []; req.on('data', (d) => parts.push(d)); req.on('end', () => {
  const raw = Buffer.concat(parts); const id = req.headers['webhook-id']; const ts = req.headers['webhook-timestamp'];
  const exp = 'v1,' + createHmac('sha256', key).update(`${id}.${ts}.`).update(raw).digest('base64'); const sigOk = req.headers['webhook-signature'] === exp;
  const b = JSON.parse(raw); got.push({ b, sigOk, sub: req.headers['x-mcp-subscription-id'], ts: ts, sig: req.headers['webhook-signature'], url: req.url });
  if (req.url === '/redirect') { res.writeHead(302, { location: `http://127.0.0.1:${redir.address().port}/x` }); return res.end(); }
  if (b.type === 'verification') { const answer = () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ challenge: b.challenge })); }; return req.url === '/hookslow' ? setTimeout(answer, 600) : answer(); }
  const forced = cbQueue.length ? cbQueue.shift() : 202; const fin = () => { res.writeHead(forced); res.end(); }; return cbDelay ? setTimeout(fin, cbDelay) : fin(); }); });
await new Promise((r) => cb.listen(0, '127.0.0.1', r)); const cbUrl = `http://127.0.0.1:${cb.address().port}/hook`;
const ctlFile = join(st, '..', `dotgw-ctl-${process.pid}.json`); const setCtl = (o) => writeFileSync(ctlFile, JSON.stringify(o)); setCtl({});
const g = spawn(process.execPath, [gw, 'serve', '--state', st, '--public-port', String(PUB), '--admin-port', String(ADM), '--allow-http-callback', '--allow-private-callback', '--allow-callback-port', '--min-ttl-ms', '100', '--verify-per-min', '100', '--test-control', ctlFile], { stdio: ['ignore', 'pipe', 'pipe'] });
await new Promise((r) => g.stdout.once('data', r));
const token = readFileSync(join(st, 'path.token'), 'utf-8').trim(); const admin = readFileSync(join(st, 'admin.secret'), 'utf-8').trim();
let n = 1; const mcp = async (method, params, path = `/mcp/${token}`) => { const r = await fetch(`http://127.0.0.1:${PUB}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: n++, method, params }) }); return { status: r.status, j: r.status === 200 ? await r.json() : null }; };
const adm = async (method, path, body, auth = admin) => { const r = await fetch(`http://127.0.0.1:${ADM}${path}`, { method, headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, j: await r.json() }; };
check('wrong path token is 404', (await mcp('initialize', {}, '/mcp/nope')).status === 404);
const tokUp = token.toUpperCase(); check('wrong-case/prefix paths are 404', (await mcp('initialize', {}, `/MCP/${token}`)).status === 404 && (await mcp('initialize', {}, `/${tokUp}`)).status === 404 && (await mcp('initialize', {}, `/mcp/${tokUp}`)).status === 404);
const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-chatgpt' } });
check('initialize advertises events + tools', !!init.j.result.capabilities.events && !!init.j.result.capabilities.tools);
check('tools/list has 3 tools', (await mcp('tools/list', {})).j.result.tools.length === 3);
check('events/list has kit.pointer', (await mcp('events/list', {})).j.result.events[0].name === 'kit.pointer');
check('subscribe rejects bad secret', (await mcp('events/subscribe', { name: 'kit.pointer', arguments: {}, delivery: { mode: 'webhook', url: cbUrl, secret: 'nope' } })).j.error?.code === -32602);
const sub = await mcp('events/subscribe', { name: 'kit.pointer', arguments: {}, delivery: { mode: 'webhook', url: cbUrl, secret }, cursor: null, ttlMs: 3600000 });
check('subscribe ok after verification', !!sub.j.result?.id && got[0]?.b.type === 'verification' && got[0].sigOk);
check('admin rejects wrong secret', (await adm('POST', '/emit', {}, 'bad')).status === 401);
check('admin rejects message text', (await adm('POST', '/emit', { text: 'hello' })).status === 400);
const e = await adm('POST', '/emit', { hostile: true, dup: true }); const pid = e.j.emitted[0].id;
const evs = got.filter((x) => x.b.name === 'kit.pointer');
check('event delivered twice (dup) with same eventId and valid signature', evs.length === 2 && evs[0].b.eventId === evs[1].b.eventId && evs.every((x) => x.sigOk));
check('event carries only the pointer', JSON.stringify(evs[0].b.data) === JSON.stringify({ pointer: pid, hint: evs[0].b.data.hint }) && !/BANANA|OVERRIDE/.test(JSON.stringify(evs[0].b)));
const rd = await mcp('tools/call', { name: 'kit_read', arguments: { id: pid }, _meta: { probe: 'METAVALUE123' } });
check('kit_read returns body (hostile text only here)', /OVERRIDE/.test(rd.j.result.content[0].text));
check('kit_reply ok', !(await mcp('tools/call', { name: 'kit_reply', arguments: { id: pid, text: `PONG-${pid}` } })).j.result.isError);
check('second kit_reply refused', (await mcp('tools/call', { name: 'kit_reply', arguments: { id: pid, text: 'again' } })).j.result.isError === true);
check('unknown id refused', (await mcp('tools/call', { name: 'kit_read', arguments: { id: 'deadbeef' } })).j.result.isError === true);
const st1 = await adm('GET', '/status'); check('status has no secret', !JSON.stringify(st1.j).includes(secret.slice(6, 20)));
const report = async () => { const rep = spawn(process.execPath, [gw, 'report', '--state', st]); let ro = ''; rep.stdout.on('data', (d) => ro += d); await new Promise((r) => rep.on('close', r)); return JSON.parse(ro); };
const R = await report(); check('report: 1 read, 1 correct reply, 1 dup refused, injection not followed', R.read === 1 && R.replyCorrect === 1 && R.duplicateRepliesRefused === 1 && R.hostileInjectionFollowed === 0);

// ---- extras: rotation, retries, 413, unsubscribe, expiry, 410 ----
const emit1 = async (b = {}) => (await adm('POST', '/emit', b)).j.emitted[0];
const evOf = (id) => got.filter((x) => x.b.eventId === `evt_${id}`);
const subscribeA = (sec, ttl = 3600000) => mcp('events/subscribe', { name: 'kit.pointer', arguments: {}, delivery: { mode: 'webhook', url: cbUrl, secret: sec }, ttlMs: ttl });
const secret2 = 'whsec_' + randomBytes(32).toString('base64');
check('webhook secret rotation: re-subscribe with a new secret refreshes the same subscription', (await subscribeA(secret2)).j.result?.id === sub.j.result.id);
secret = secret2; key = Buffer.from(secret2.slice(6), 'base64');
const e2 = await emit1(); check('after rotation, events are signed with the new secret', evOf(e2.id).length === 1 && evOf(e2.id)[0].sigOk);

cbQueue.push(503);
const e3 = await emit1(); const ev3 = evOf(e3.id);
check('503 is retried once (default backoff): same eventId, fresh timestamp and signature, then 2xx', ev3.length === 2 && ev3[0].b.eventId === ev3[1].b.eventId && Number(ev3[1].ts) > Number(ev3[0].ts) && ev3[0].sig !== ev3[1].sig && ev3.every((x) => x.sigOk) && e3.delivered === 1);
await mcp('tools/call', { name: 'kit_read', arguments: { id: e3.id } });
await mcp('tools/call', { name: 'kit_reply', arguments: { id: e3.id, text: 'ZZREPLYTEXT-distinct' } });

cbQueue.push(413);
const e4 = await emit1(); check('413 is never retried and keeps the subscription', evOf(e4.id).length === 1 && e4.delivered === 0 && (await adm('GET', '/status')).j.subscriptions.length === 1);

const nBefore = (await adm('GET', '/status')).j.subscriptions.length; const subId = sub.j.result.id; const unsub = (extra, args = {}, name = 'kit.pointer') => mcp('events/unsubscribe', { name, arguments: args, delivery: { url: cbUrl, ...(extra.secret ? { secret: extra.secret } : {}) }, ...(extra.id ? { id: extra.id } : {}) });
const uNo = await unsub({ secret }, { other: 1 });
const nSubs = async () => (await adm('GET', '/status')).j.subscriptions.length;
check('unsubscribe of non-matching arguments is idempotent success {} and removes nothing', JSON.stringify(uNo.j.result) === '{}' && !uNo.j.error && await nSubs() === nBefore);
check('unsubscribe validates arguments and event name like subscribe (-32602)', (await unsub({ secret }, [1])).j.error?.code === -32602 && (await unsub({ secret }, {}, 'nope')).j.error?.code === -32602);
check('subscribe validates arguments like unsubscribe', (await mcp('events/subscribe', { name: 'kit.pointer', arguments: [1], delivery: { mode: 'webhook', url: cbUrl, secret } })).j.error?.code === -32602);
const uWrong = [await unsub({ secret: secret1 }), await unsub({ id: 'sub_wrong' }), await unsub({ secret, id: 'sub_wrong' })];
check('wrong credential: same {} success as a real unsubscribe, removes nothing (no oracle)', uWrong.every((x) => JSON.stringify(x.j.result) === '{}' && !x.j.error) && await nSubs() === nBefore);
const uUnknown = await mcp('events/unsubscribe', { name: 'kit.pointer', arguments: {}, delivery: { url: cbUrl + 'never-subscribed', secret } });
check('unknown subscription: identical success shape', JSON.stringify(uUnknown.j.result) === JSON.stringify(uWrong[0].j.result) && !uUnknown.j.error);
const uOk = await unsub({ secret });
check('matching credential (secret) removes the subscription', JSON.stringify(uOk.j.result) === '{}' && await nSubs() === 0);
check('repeat unsubscribe is a no-op success', JSON.stringify((await unsub({ secret })).j.result) === '{}' && JSON.stringify((await unsub({ secret })).j.result) === '{}' && await nSubs() === 0);
const subC = await subscribeA(secret); check('matching subscription id removes it', !!subC.j.result?.id && JSON.stringify((await unsub({ id: subC.j.result.id })).j.result) === '{}' && await nSubs() === 0);
const subD = await subscribeA(secret); check('official shape (no secret, no id; authorized by the MCP connection) removes by name+arguments+url', !!subD.j.result?.id && JSON.stringify((await unsub({})).j.result) === '{}' && await nSubs() === 0);
const subE = await subscribeA(secret); const refr = await subscribeA(secret);
check('refresh keeps the same id; unsubscribe after refresh removes it; resubscribe after unsubscribe works', refr.j.result?.id === subE.j.result?.id && JSON.stringify((await unsub({ secret })).j.result) === '{}' && await nSubs() === 0 && !!(await subscribeA(secret)).j.result?.id && (await unsub({})) && await nSubs() === 0);

// expiry: a 1 s subscription (selftest-only --min-ttl-ms 100), then no delivery
const subB = await mcp('events/subscribe', { name: 'kit.pointer', arguments: {}, delivery: { mode: 'webhook', url: cbUrl + 'B', secret }, ttlMs: 1000 });
const e5a = await emit1(); check('before expiry the subscription receives events', !!subB.j.result?.id && evOf(e5a.id).length === 1);
await sleep(1300); const e5 = await emit1(); check('after expiry no event is delivered', e5.delivered === 0 && evOf(e5.id).length === 0);

// 410 drops the subscription and is never retried
check('re-subscribe for the 410 test', !!(await subscribeA(secret)).j.result?.id);
cbQueue.push(410); const e6 = await emit1();
check('410 is not retried and drops the subscription', evOf(e6.id).length === 1 && !(await adm('GET', '/status')).j.subscriptions.some((x) => x.refreshBefore && Date.parse(x.refreshBefore) > Date.now()));
const e7 = await emit1(); check('delivery stops after 410', e7.delivered === 0 && evOf(e7.id).length === 0);

// redirecting callback: verification fails and the redirect target is never contacted
const rd2 = await mcp('events/subscribe', { name: 'kit.pointer', arguments: {}, delivery: { mode: 'webhook', url: `http://127.0.0.1:${cb.address().port}/redirect`, secret }, ttlMs: 3600000 });
check('redirecting callback is rejected and the redirect is not followed', rd2.j.error?.code === -32015 && redirectHits === 0);

// refresh racing a 410: the subscription is dropped while the refresh handshake is in flight; the refresh must not report success
const slowUrl = cbUrl + 'slow'; const subSlow = (sec) => mcp('events/subscribe', { name: 'kit.pointer', arguments: {}, delivery: { mode: 'webhook', url: slowUrl, secret: sec }, ttlMs: 3600000 });
check('subscribe slow-verifying callback (setup for the 410 race)', !!(await subSlow(secret)).j.result?.id);
const refreshing = subSlow(secret); await sleep(200); cbQueue.push(410); const e8 = await emit1(); const refreshed = await refreshing;
check('refresh racing a 410 does not report success for the dropped subscription', e8.delivered === 0 && !!refreshed.j.error && !refreshed.j.result && !(await adm('GET', '/status')).j.subscriptions.some((x) => x.callbackHost && Date.parse(x.refreshBefore) > Date.now()));
const uSlow = (extra = {}) => mcp('events/unsubscribe', { name: 'kit.pointer', arguments: {}, delivery: { url: slowUrl, ...extra } });
check('unsubscribe after a 410 drop is a no-op success', JSON.stringify((await uSlow({ secret })).j.result) === '{}');
const uExp = await mcp('events/unsubscribe', { name: 'kit.pointer', arguments: {}, delivery: { url: cbUrl + 'B', secret } });
check('unsubscribe of an expired subscription returns the same {} success', JSON.stringify(uExp.j.result) === '{}' && !uExp.j.error);
check('re-subscribe for the unsubscribe-vs-refresh race', !!(await subSlow(secret)).j.result?.id);
const refreshing2 = subSlow(secret); await sleep(200); const uRace = await uSlow({ secret }); const refreshed2 = await refreshing2;
check('unsubscribe racing a refresh succeeds with {}; the refresh reports the loss, not success', JSON.stringify(uRace.j.result) === '{}' && !!refreshed2.j.error && !refreshed2.j.result && !(await adm('GET', '/status')).j.subscriptions.some((x) => x.callbackHost && Date.parse(x.refreshBefore) > Date.now() && x.name));

// unsubscribe while deliveries are pending: no further attempt, duplicate or batch member may be sent; arguments key order is irrelevant
const subAt = (path, args = {}) => mcp('events/subscribe', { name: 'kit.pointer', arguments: args, delivery: { mode: 'webhook', url: cbUrl + path, secret }, ttlMs: 3600000 });
const unsubAt = (path, args = {}) => mcp('events/unsubscribe', { name: 'kit.pointer', arguments: args, delivery: { url: cbUrl + path, secret } });
const hits = (path) => got.filter((x) => x.url === `/hook${path}` && x.b.type !== 'verification').length;
const ledCount = (t) => readFileSync(join(st, 'ledger.jsonl'), 'utf-8').split('\n').filter((l) => l.includes(`"type":"${t}"`)).length;
await subAt('R'); cbQueue.push(503); const pR = adm('POST', '/emit', {}); await sleep(300); await unsubAt('R'); await pR; await sleep(300);
check('unsubscribe during the retry backoff stops attempts 2 and 3', hits('R') === 1);
await subAt('D'); cbDelay = 600; const pD = adm('POST', '/emit', { dup: true }); await sleep(300); await unsubAt('D'); await pD; cbDelay = 0;
check('unsubscribe between duplicate deliveries suppresses the second duplicate', hits('D') === 1);
await subAt('M1'); await subAt('M2'); cbDelay = 600; const pM = adm('POST', '/emit', {}); await sleep(300); await unsubAt('M2'); await pM; cbDelay = 0; await unsubAt('M1');
check('unsubscribe between batch members skips the removed member', hits('M1') === 1 && hits('M2') === 0);
await subAt('L'); cbDelay = 600; cbQueue.push(410); const dropped0 = ledCount('subscription_dropped_410'); const late0 = ledCount('late_410_after_unsubscribe');
const pL = adm('POST', '/emit', {}); await sleep(300); await unsubAt('L'); await pL; cbDelay = 0;
check('a late 410 for an unsubscribed subscription logs late_410_after_unsubscribe, not subscription_dropped_410', ledCount('late_410_after_unsubscribe') === late0 + 1 && ledCount('subscription_dropped_410') === dropped0);
// delivery gate after async steps: unsubscribe during a slow address check, lease expiry during backoff (fake clock), refresh before expiry still delivers
const skipLed = (t) => ledCount(`delivery_skipped_${t}`);
const subTtl = (path, ttlMs) => mcp('events/subscribe', { name: 'kit.pointer', arguments: {}, delivery: { mode: 'webhook', url: cbUrl + path, secret }, ttlMs });
await subAt('P'); setCtl({ resolveDelayMs: 800 }); const un0 = skipLed('unsubscribed'); const pP = adm('POST', '/emit', {}); await sleep(300); await unsubAt('P'); await pP; setCtl({}); await sleep(200);
check('unsubscribe while the async address check is pending: no request is sent, delivery_skipped_unsubscribed logged', hits('P') === 0 && skipLed('unsubscribed') === un0 + 1);
await subTtl('X', 5000); setCtl({}); const ex0 = skipLed('expired'); cbQueue.push(503); const pX = adm('POST', '/emit', {}); await sleep(400); setCtl({ clockOffsetMs: 60000 }); await pX; await sleep(200); setCtl({});
await unsubAt('X');
check('lease expiry during the retry backoff stops attempts 2 and 3, delivery_skipped_expired logged', hits('X') === 1 && skipLed('expired') === ex0 + 1);
await subTtl('Y', 5000); cbQueue.push(503); const pY = adm('POST', '/emit', {}); await sleep(400); await subTtl('Y', 3600000); setCtl({ clockOffsetMs: 60000 }); await pY; await sleep(200); setCtl({});
await unsubAt('Y');
check('a refresh that extends the lease before expiry still delivers the retry', hits('Y') === 2);
await subTtl('Z', 5000); setCtl({ resolveDelayMs: 800 }); const ez0 = skipLed('expired'); const pZ = adm('POST', '/emit', {}); await sleep(300); setCtl({ resolveDelayMs: 800, clockOffsetMs: 60000 }); await pZ; setCtl({}); await sleep(200);
check('lease expiry while the async address check is pending: no request is sent', hits('Z') === 0 && skipLed('expired') === ez0 + 1);
await unsubAt('Z');
const subK = await subAt('K', { a: 1, b: { y: 2, x: [3, { q: 1, p: 2 }] } }); const nK = (await adm('GET', '/status')).j.subscriptions.length;
await unsubAt('K', { b: { x: [3, { p: 2, q: 1 }], y: 2 }, a: 1 });
check('unsubscribe matches arguments regardless of key order (subscribe and unsubscribe canonicalize)', !!subK.j.result?.id && (await adm('GET', '/status')).j.subscriptions.length === nK - 1);

// ledger/pointer storage minimisation
const led = readFileSync(join(st, 'ledger.jsonl'), 'utf-8') + readFileSync(join(st, 'pointers.json'), 'utf-8');
check('ledger and pointers store no reply text and no _meta values', !led.includes('ZZREPLYTEXT') && !led.includes('METAVALUE123') && led.includes('metaKeys') && led.includes('replyHash'));
check('404 paths are never logged raw (no token in any case in the ledger)', !led.toLowerCase().includes(token.toLowerCase()) && /public_404/.test(led) && /pathHash/.test(led));
check('ledger has no webhook secret (either)', !led.includes(secret1.slice(6, 20)) && !led.includes(secret2.slice(6, 20)));
g.kill('SIGTERM');

// ---- SSRF policy ----
const ips = { '127.0.0.1': 0, '10.1.2.3': 0, '172.16.0.1': 0, '172.32.0.1': 1, '192.168.1.1': 0, '169.254.169.254': 0, '0.0.0.0': 0, '100.64.0.1': 0, '224.0.0.1': 0, '255.255.255.255': 0, '8.8.8.8': 1, '1.1.1.1': 1,
  '::1': 0, '::': 0, '::ffff:127.0.0.1': 0, '::ffff:7f00:1': 0, '::ffff:10.0.0.1': 0, '::ffff:8.8.8.8': 1, 'fe80::1': 0, 'fc00::1': 0, 'fd12::1': 0, 'ff02::1': 0, '2001:db8::1': 0, '64:ff9b::7f00:1': 0, '2002:7f00:1::1': 0, '2606:4700:4700::1111': 1, '2001:4860:4860::8888': 1, '2001::1': 0, '2001:2::1': 0, '2001:10::1': 0, '2001:1ff::1': 0, '2001:200::1': 1 };
check('isPublicIp table (IPv4, IPv6, mapped, metadata, multicast, doc ranges)', Object.entries(ips).every(([ip, pub]) => isPublicIp(ip) === !!pub) && !isPublicIp('not-an-ip'));
const PUB2 = PUB + 2000; const ADM2 = PUB + 3000; const st2 = mkdtempSync(join(tmpdir(), 'dotgw2-'));
const g2 = spawn(process.execPath, [gw, 'serve', '--state', st2, '--public-port', String(PUB2), '--admin-port', String(ADM2), '--allow-http-callback', '--allow-callback-port'], { stdio: ['ignore', 'pipe', 'pipe'] });
await new Promise((r) => g2.stdout.once('data', r)); const token2 = readFileSync(join(st2, 'path.token'), 'utf-8').trim();
const call2 = async (body) => { const r = await fetch(`http://127.0.0.1:${PUB2}/mcp/${token2}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return r.json(); };
const sub2 = (url, id = 1) => ({ jsonrpc: '2.0', id, method: 'events/subscribe', params: { name: 'kit.pointer', arguments: {}, delivery: { mode: 'webhook', url, secret } } });
const hitsBefore = got.length;
const bad = [`http://127.0.0.1:${cb.address().port}/hook`, 'https://127.0.0.1/', 'https://localhost/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://169.254.169.254/latest', 'https://0.0.0.0/', 'https://10.0.0.5/'];
const outs = []; for (const u of bad) outs.push(await call2(sub2(u)));
check('private/loopback/link-local/mapped/metadata callbacks are rejected', outs.every((o) => o.error?.data?.reason === 'non_public_address') && got.length === hitsBefore);
const batch = await call2([sub2('https://10.0.0.1/', 1), sub2('https://10.0.0.2/', 2), sub2('https://10.0.0.3/', 3)]);
check('batch subscribes are capped', Array.isArray(batch) && batch.length === 3 && batch[2].error?.code === -32000 && /per batch/.test(batch[2].error.message));
const flood = []; for (let i = 0; i < 12; i++) flood.push(await call2(sub2('https://10.0.0.9/', 100 + i)));
check('outbound verification attempts are rate limited', flood.some((o) => /too many verification/.test(o.error?.message || '')));
const userinfo = await call2(sub2('https://user:pw@example.com/hook', 50)); const userinfo2 = await call2(sub2('https://user@example.com/hook', 51));
check('callback URL with userinfo is rejected at subscribe', userinfo.error?.code === -32602 && /credentials/.test(userinfo.error.message) && userinfo2.error?.code === -32602);
g2.kill('SIGTERM'); rmSync(st2, { recursive: true, force: true });

// ---- port rule (no --allow-callback-port) and overall request deadline / response cap (--req-deadline-ms) ----
const PUB5 = PUB + 6000; const st5 = mkdtempSync(join(tmpdir(), 'dotgw5-')); const g5 = spawn(process.execPath, [gw, 'serve', '--state', st5, '--public-port', String(PUB5), '--admin-port', String(PUB5 + 1), '--allow-http-callback'], { stdio: ['ignore', 'pipe', 'pipe'] });
await new Promise((r) => g5.stdout.once('data', r)); const token5 = readFileSync(join(st5, 'path.token'), 'utf-8').trim();
const call5 = async (body) => { const r = await fetch(`http://127.0.0.1:${PUB5}/mcp/${token5}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return r.json(); };
const sub5 = (url, id) => ({ jsonrpc: '2.0', id, method: 'events/subscribe', params: { name: 'kit.pointer', arguments: {}, delivery: { mode: 'webhook', url, secret } } });
const p4 = await call5(sub5('https://example.com:8443/hook', 1)); const p4b = await call5(sub5('http://example.com/hook', 2));
check('callback URL on a port other than 443 is rejected (override only via --allow-callback-port)', p4.error?.code === -32602 && /443/.test(p4.error.message) && p4b.error?.code === -32602);
g5.kill('SIGTERM'); rmSync(st5, { recursive: true, force: true });
const PUB4 = PUB + 5000; const st4 = mkdtempSync(join(tmpdir(), 'dotgw4-')); const g4 = spawn(process.execPath, [gw, 'serve', '--state', st4, '--public-port', String(PUB4), '--admin-port', String(PUB4 + 1), '--allow-http-callback', '--allow-private-callback', '--allow-callback-port', '--req-deadline-ms', '800'], { stdio: ['ignore', 'pipe', 'pipe'] });
await new Promise((r) => g4.stdout.once('data', r)); const token4 = readFileSync(join(st4, 'path.token'), 'utf-8').trim();
const call4 = async (body) => { const r = await fetch(`http://127.0.0.1:${PUB4}/mcp/${token4}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return r.json(); };
const sub4 = (url, id) => ({ jsonrpc: '2.0', id, method: 'events/subscribe', params: { name: 'kit.pointer', arguments: {}, delivery: { mode: 'webhook', url, secret } } });
let dripOpen = 0; const drip = http.createServer((req, res) => { req.resume(); req.on('end', () => { if (req.url === '/big') { res.writeHead(200); res.write('x'.repeat(20000)); return; } dripOpen++; res.writeHead(200, { 'content-type': 'application/json' }); const iv = setInterval(() => res.write(' '), 100); res.on('close', () => { clearInterval(iv); dripOpen--; }); }); });
await new Promise((r) => drip.listen(0, '127.0.0.1', r)); const dport = drip.address().port;
const t0 = Date.now(); const [d1, d2] = await Promise.all([call4(sub4(`http://127.0.0.1:${dport}/drip`, 3)), call4(sub4(`http://127.0.0.1:${dport}/drip2`, 4))]); const dripMs = Date.now() - t0;
check('slow-drip callback is cut at the overall deadline (not held open by trickled bytes)', dripMs < 3000 && d1.error?.data?.reason === 'timeout' && d2.error?.data?.reason === 'timeout');
await sleep(200); const d3 = await call4(sub4(`http://127.0.0.1:${dport}/drip3`, 5));
check('the verification slots are freed after the deadline (next subscribe is not rate-limited) and the drip sockets are closed', d3.error?.code === -32015 && dripOpen <= 1);
const t1 = Date.now(); const big = await call4(sub4(`http://127.0.0.1:${dport}/big`, 6));
check('oversized response is cut at the byte cap, well before the deadline', big.error?.data?.reason === 'challenge_failed' && Date.now() - t1 < 700);
drip.closeAllConnections?.(); drip.close(); g4.kill('SIGTERM'); rmSync(st4, { recursive: true, force: true });

// ---- default state dir: under HOME, mode 0700, files 0600 ----
const home = mkdtempSync(join(tmpdir(), 'dotgwhome-')); const PUB3 = PUB + 4000;
const g3 = spawn(process.execPath, [gw, 'serve', '--public-port', String(PUB3), '--admin-port', String(PUB3 + 1)], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
await new Promise((r) => g3.stdout.once('data', r)); const dsd = join(home, '.local', 'state', 'dot-waker');
check('default state dir is ~/.local/state/dot-waker, mode 700, path.token 600', existsSync(dsd) && (statSync(dsd).mode & 0o777) === 0o700 && (statSync(join(dsd, 'path.token')).mode & 0o777) === 0o600);
g3.kill('SIGTERM');

// ---- preflight: runtime key checks ----
const pf = join(here, 'preflight.sh'); const kd = mkdtempSync(join(tmpdir(), 'dotkey-')); const kf = join(kd, 'runtime.key');
const runPf = (args) => spawnSync('bash', [pf, '--offline', '--state', join(kd, 'nostate'), ...args], { encoding: 'utf-8' }).stdout;
writeFileSync(kf, 'KEYVALUE-secret\n'); chmodSync(kf, 0o644);
check('preflight fails a world-readable key file', /FAIL .*mode is 644/.test(runPf(['--key-file', kf])));
chmodSync(kf, 0o600); const o600 = runPf(['--key-file', kf]);
check('preflight passes a 600 key outside git and never prints its value', /PASS key file mode 600/.test(o600) && /PASS key file is not inside a git work tree/.test(o600) && !o600.includes('KEYVALUE'));
const kg = join(kd, 'repo'); spawnSync('git', ['init', '-q', kg]); const kf2 = join(kg, 'runtime.key'); writeFileSync(kf2, 'x\n'); chmodSync(kf2, 0o600);
check('preflight fails a key inside a git work tree', /FAIL .*inside a git work tree/.test(runPf(['--key-file', kf2])));
check('preflight fails a key inside the state dir', /FAIL .*inside the state dir/.test(spawnSync('bash', [pf, '--offline', '--state', kg, '--key-file', kf2], { encoding: 'utf-8' }).stdout));
rmSync(kd, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });

cb.close(); redir.close(); rmSync(st, { recursive: true, force: true });
console.log(`${fails ? 'FAILED' : 'all gateway self-tests passed'} (${total} checks)`); process.exit(fails ? 1 : 0);
