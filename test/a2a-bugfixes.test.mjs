// a2a-bugfixes.test.mjs — regression tests for the structure-audit bugs B1-B6. Each assertion fails on the pre-fix code. Hermetic.
//   node test/a2a-bugfixes.test.mjs
import { mkdirSync, writeFileSync, readFileSync, rmSync, mkdtempSync, realpathSync, symlinkSync, readdirSync, existsSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { pidAlive, npubToHex } from '../lib/a2a-inbox.mjs';
import { atomicWrite } from '../lib/a2a-thread-service.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const ROOT = join(HERE, '..');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-bugs-'))); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n     ${e.stack.split('\n').slice(0, 4).join('\n     ')}`); } }

await t('B1: thread-service atomicWrite never follows a planted file at a predictable temp name, replaces durably, leaves no temp', () => {
  const dir = join(TMP, 'b1'); mkdirSync(dir); const victim = join(dir, 'victim'); writeFileSync(victim, 'ORIGINAL');
  const path = join(dir, 'rescan');
  symlinkSync(victim, `${path}.${process.pid}.tmp`);   // the old fixed temp name
  atomicWrite(path, '{"since":1}');
  assert.equal(readFileSync(victim, 'utf-8'), 'ORIGINAL');
  assert.equal(readFileSync(path, 'utf-8'), '{"since":1}');
  atomicWrite(path, '{"since":2}'); assert.equal(readFileSync(path, 'utf-8'), '{"since":2}');
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp') && !f.startsWith('rescan.' + process.pid + '.tmp')).filter((f) => f !== `rescan.${process.pid}.tmp`), []);
});

await t('B1b: atomicWrite unlinks its temp on ANY failure and rethrows the original error', () => {
  const dir = join(TMP, 'b1b'); mkdirSync(dir); const path = join(dir, 'rescan');
  assert.throws(() => atomicWrite(path, 12345), (e) => e instanceof TypeError);   // writeSync rejects a non-string AFTER the temp was created
  assert.deepEqual(readdirSync(dir), [], 'no leaked temp');
  // NOT covered: that fsync is issued on the file and the directory (no portable spy on the ESM-internal calls); asserted by review only.
});

await t('B2: pidAlive refuses 0, negatives and non-integers (kill(0) signals the whole group)', () => {
  assert.equal(pidAlive(0), false); assert.equal(pidAlive(-1), false); assert.equal(pidAlive(1.5), false); assert.equal(pidAlive('12'), false); assert.equal(pidAlive(NaN), false);
  assert.equal(pidAlive(process.pid), true);
});

const EVID = `ev-${process.pid}-${Date.now()}`;
const CH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function polymod(v) { const g = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]; let c = 1; for (const x of v) { const b = c >>> 25; c = ((c & 0x1ffffff) << 5) ^ x; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) c ^= g[i]; } return c; }
function encode(data5) { const hrp = 'npub'; const exp = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31)); const pm = polymod([...exp, ...data5, 0, 0, 0, 0, 0, 0]) ^ 1; const cs = []; for (let i = 0; i < 6; i++) cs.push((pm >> (5 * (5 - i))) & 31); return hrp + '1' + [...data5, ...cs].map((v) => CH[v]).join(''); }
function to5(bytes, padBits = 0) { let acc = 0, bits = 0; const out = []; for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); acc &= (1 << bits) - 1; } } if (bits) out.push(((acc << (5 - bits)) | padBits) & 31); return out; }
await t('B3: npubToHex rejects non-zero padding and over-long padding, accepts the canonical form', () => {
  const key = Buffer.from('0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20', 'hex');
  assert.equal(npubToHex(encode(to5(key))), key.toString('hex'));
  assert.equal(npubToHex(encode(to5(key, 1))), null, 'non-zero padding bit');
  for (const pad of [1, 2, 4, 8]) assert.equal(npubToHex(encode(to5(key, pad))), null, `non-zero padding value ${pad}`);
  const key2 = Buffer.alloc(32, 0xff); assert.equal(npubToHex(encode(to5(key2))), key2.toString('hex'), 'all-ones key with zero padding stays valid');
  assert.equal(npubToHex(encode(to5(key2, 15))), null, 'all four padding bits set');
});

await t('B4: a2a-share runs when invoked through a symlink to the script', () => {
  const link = join(TMP, 'share-link.mjs'); symlinkSync(join(ROOT, 'lib', 'a2a-share.mjs'), link);
  const r = spawnSync(process.execPath, [link, 'schema'], { encoding: 'utf-8' });
  assert.equal(r.status, 0, r.stderr); assert.ok(r.stdout.length > 50, 'schema printed');
});

await t('B5: team_enqueue_event publishes create-once when hard links are unavailable and never overwrites', () => {
  const proj = join(TMP, 'proj'); mkdirSync(join(proj, '.claude', 'agent'), { recursive: true });
  const me = 'npub1coordAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  writeFileSync(join(proj, '.claude', 'agent', 'identity.json'), JSON.stringify({ npub: me, agent_nametag: 'bug-test' }));
  writeFileSync(join(proj, '.claude', 'agent', 'config.json'), '{"agent_nametag":"bug-test"}');
  const bin = join(TMP, 'bin'); mkdirSync(bin); writeFileSync(join(bin, 'ln'), '#!/bin/sh\nexit 1\n'); chmodSync(join(bin, 'ln'), 0o755);
  const home = join(TMP, 'home'); mkdirSync(home);
  const script = '. "$1/team-coord.sh" >/dev/null 2>&1; e=\'{"id":"'+EVID+'","kind":"team.invite","team":"t","payload":{"n":1}}\'; team_enqueue_event pkhex 2026-01-01T00:00:00Z "$e" npub1x nm; echo "rc1=$?"; f="$TEAM_EVENTS_DIR/$(_tc_sender_token pkhex)-'+EVID+'.json"; echo "queued=$(jq -r .status "$f")"; sed -i.bak \'s/"queued"/"done"/\' "$f"; rm -f "$f.bak"; team_enqueue_event pkhex 2026-01-01T00:00:00Z "$e" npub1x nm; echo "rc2=$?"; echo "after=$(jq -r .status "$f")"; ls "$TEAM_EVENTS_DIR" | grep -c tmp';
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CLAUDE_PROJECT_DIR: proj, TEAM_ROOT: join(TMP, 'teamstore'), TEAM_SELF_NPUB: me, TEAM_SELF_NAME: 'bug-test', TEAM_DRY_RUN: '1', AGENT_REGISTRY_FILE: join(proj, '.claude', 'agent', 'agent-registry.json') };
  const r = spawnSync('bash', ['-c', script, '_', join(ROOT, 'claude_conf', 'hooks')], { encoding: 'utf-8', env });
  assert.match(r.stdout, /rc1=0/, r.stdout + r.stderr); assert.match(r.stdout, /queued=queued/);
  assert.match(r.stdout, /rc2=0/); assert.match(r.stdout, /after=done/, 'a second enqueue never rewrites a consumed record');
});

await t('B5b: a failed copy on the no-hard-link path removes our partial record and fails (never reports success)', () => {
  const proj = join(TMP, 'proj2'); mkdirSync(join(proj, '.claude', 'agent'), { recursive: true });
  const me = 'npub1coordAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  writeFileSync(join(proj, '.claude', 'agent', 'identity.json'), JSON.stringify({ npub: me, agent_nametag: 'bug-test' }));
  writeFileSync(join(proj, '.claude', 'agent', 'config.json'), '{"agent_nametag":"bug-test"}');
  const bin = join(TMP, 'bin2'); mkdirSync(bin);
  writeFileSync(join(bin, 'ln'), '#!/bin/sh\nexit 1\n'); chmodSync(join(bin, 'ln'), 0o755);
  writeFileSync(join(bin, 'cat'), '#!/bin/sh\nfor a in "$@"; do case "$a" in *.tmp.*) printf PARTIAL; exit 1;; esac; done\nexec /bin/cat "$@"\n'); chmodSync(join(bin, 'cat'), 0o755);
  const home = join(TMP, 'home2'); mkdirSync(home);
  const script = '. "$1/team-coord.sh" >/dev/null 2>&1; e=\'{"id":"'+EVID+'b","kind":"team.invite","team":"t","payload":{"n":1}}\'; team_enqueue_event pkhex 2026-01-01T00:00:00Z "$e" npub1x nm >/dev/null; echo "rc=$?"; f="$TEAM_EVENTS_DIR/$(_tc_sender_token pkhex)-'+EVID+'b.json"; [ -e "$f" ] && echo present || echo absent';
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CLAUDE_PROJECT_DIR: proj, TEAM_ROOT: join(TMP, 'teamstore2'), TEAM_SELF_NPUB: me, TEAM_SELF_NAME: 'bug-test', TEAM_DRY_RUN: '1', AGENT_REGISTRY_FILE: join(proj, '.claude', 'agent', 'agent-registry.json') };
  const r = spawnSync('bash', ['-c', script, '_', join(ROOT, 'claude_conf', 'hooks')], { encoding: 'utf-8', env });
  assert.match(r.stdout, /rc=1/, r.stdout + r.stderr); assert.match(r.stdout, /absent/);
});

await t('B6: no personal home path is hard-coded in deployed hooks or skills', () => {
  const bad = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else { let s = ''; try { s = readFileSync(p, 'utf-8'); } catch { continue; } if (/\/home\/[a-z][a-z0-9_-]*\//.test(s.replace(/\/home\/<user>/g, ''))) bad.push(p.slice(ROOT.length + 1)); } } };
  walk(join(ROOT, 'claude_conf'));
  assert.deepEqual(bad, []);
});

await t('B7: the harness-registry test never touches the operator bridge directory (HOME and XDG_STATE_HOME are scratch dirs, A2A_BRIDGE_DIR unset)', () => {
  const home = join(TMP, 'home7'); mkdirSync(home); const xdg = join(TMP, 'xdg7'); mkdirSync(xdg);
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: xdg, TMPDIR: TMP }; delete env.A2A_BRIDGE_DIR;
  const r = spawnSync(process.execPath, [join(HERE, 'a2a-harnesses.test.mjs')], { encoding: 'utf-8', env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(readdirSync(xdg), [], 'created under XDG_STATE_HOME'); assert.deepEqual(readdirSync(home), [], 'created under HOME');
});

console.log(`\n${failed ? 'FAILED' : 'ALL PASSED'} (${passed} passed, ${failed} failed)`); process.exit(failed ? 1 : 0);
