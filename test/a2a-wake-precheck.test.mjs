// a2a-wake-precheck.mjs: the single decision point for the consult.request wake (issue #140). Hermetic: temp projects, no network, no model.
// Exit-code contract: 0 record-only, 10 wake, 11 quarantine, 12 retry. Every snapshot must be exactly one strict JSON object.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { precheck, EXIT } from '../lib/a2a-wake-precheck.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-pre-'))); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const PEER = 'a'.repeat(64); const OTHER = 'b'.repeat(64); const SELF = 'c'.repeat(64); const MID = 'd'.repeat(64);
const GOOD = JSON.stringify({ status: 'clean', decision: 'pass', reasons: [] });
let n = 0; let failed = 0;
function proj({ registry, wake, identity } = {}) {
  const p = join(TMP, `p${++n}`); const d = join(p, '.claude/agent'); mkdirSync(d, { recursive: true });
  const put = (f, v) => { if (v === undefined) return; if (v === 'DIR') mkdirSync(join(d, f)); else if (v === 'DANGLING') symlinkSync(join(TMP, 'nowhere'), join(d, f)); else writeFileSync(join(d, f), typeof v === 'string' ? v : JSON.stringify(v)); };
  put('agent-registry.json', registry === undefined ? { agents: { [PEER]: { status: 'authorized', capabilities: ['chat', 'consult'] } } } : registry);
  put('a2a-wake.json', wake === undefined ? { enabled: true } : wake);
  put('identity.json', identity === undefined ? { public_key: `02${SELF}` } : identity);
  return p;
}
const run = (project, o = {}) => precheck({ project, verb: 'consult.request', from: PEER, msgid: MID, type: 'dm', guardPresent: true, guardRc: 0, guardText: GOOD, env: {}, ...o });
const t = (name, project, want, o = {}) => { try { const r = run(project, o); assert.equal(r.code, want, `${name}: got ${r.code} (${r.reason}), want ${want}`); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${e.message}`); } };

t('consult+chat, enabled, no allowlist -> wake', proj(), EXIT.WAKE);
t('peers: [] (the shipped example) -> unrestricted -> wake', proj({ wake: { enabled: true, peers: [] } }), EXIT.WAKE);
t('allowlist LISTING the sender -> wake (positive control)', proj({ wake: { enabled: true, peers: [PEER] } }), EXIT.WAKE);
t('allowlist without the sender -> record-only', proj({ wake: { enabled: true, peers: [OTHER] } }), EXIT.RECORD_ONLY);
t('enabled:false -> record-only', proj({ wake: { enabled: false } }), EXIT.RECORD_ONLY);
t('"enabled":"true" (a STRING) is not enabled -> record-only (no coercion)', proj({ wake: { enabled: 'true' } }), EXIT.RECORD_ONLY);
t('"enabled":1 -> record-only', proj({ wake: { enabled: 1 } }), EXIT.RECORD_ONLY);
t('no wake config at all -> record-only', proj({ wake: undefined }) && (() => { const p = proj(); rmSync(join(p, '.claude/agent/a2a-wake.json')); return p; })(), EXIT.RECORD_ONLY);
for (const bad of [null, { a: 1 }, 'x', [PEER, false], [PEER + '\n'], [PEER.toUpperCase()]]) t(`malformed peers ${JSON.stringify(bad)} -> record-only (deny, never unrestricted)`, proj({ wake: { enabled: true, peers: bad } }), EXIT.RECORD_ONLY);
t('consult-only sender -> record-only', proj({ registry: { agents: { [PEER]: { status: 'authorized', capabilities: ['consult'] } } } }), EXIT.RECORD_ONLY);
t('chat-only sender -> record-only', proj({ registry: { agents: { [PEER]: { status: 'authorized', capabilities: ['chat'] } } } }), EXIT.RECORD_ONLY);
t('denied sender -> record-only', proj({ registry: { agents: { [PEER]: { status: 'denied', capabilities: ['chat', 'consult'] } } } }), EXIT.RECORD_ONLY);
t('upper-case registry key still resolves (case-insensitive) -> wake', proj({ registry: { agents: { [PEER.toUpperCase()]: { status: 'authorized', capabilities: ['chat', 'consult'] } } } }), EXIT.WAKE);
t('upper/lower duplicate registry keys -> ambiguous -> retry', proj({ registry: { agents: { [PEER]: { status: 'authorized', capabilities: ['chat', 'consult'] }, [PEER.toUpperCase()]: { status: 'denied', capabilities: [] } } } }), EXIT.RETRY);
t('group message -> record-only', proj(), EXIT.RECORD_ONLY, { type: 'group' });
t('non-canonical message id -> record-only', proj(), EXIT.RECORD_ONLY, { msgid: 'nope' });
t('other verb -> record-only', proj(), EXIT.RECORD_ONLY, { verb: 'consult.advise' });
t('self-addressed -> record-only', proj({ identity: { public_key: PEER } }), EXIT.RECORD_ONLY);
// indeterminate sources -> retry (and ONLY when the message could otherwise wake)
for (const [label, o] of [['empty wake config', { wake: '' }], ['directory as wake config', { wake: 'DIR' }], ['dangling symlink as wake config', { wake: 'DANGLING' }], ['two JSON documents in the wake config', { wake: '{"enabled":true}{"enabled":true}' }], ['duplicate keys in the wake config', { wake: '{"enabled":false,"enabled":true}' }], ['wake config that is not an object', { wake: '[1]' }],
  ['empty registry', { registry: '' }], ['two registry documents', { registry: '{"agents":{}}{"agents":{}}' }], ['registry without agents', { registry: {} }],
  ['zero-byte identity', { identity: '' }], ['identity without a key', { identity: {} }], ['directory as identity', { identity: 'DIR' }]]) t(`${label} -> retry`, proj(o), EXIT.RETRY);
t('empty wake config but a consult-ONLY sender -> record-only (definite no-wake wins)', proj({ wake: '', registry: { agents: { [PEER]: { status: 'authorized', capabilities: ['consult'] } } } }), EXIT.RECORD_ONLY);
t('empty wake config but a GROUP message -> record-only', proj({ wake: '' }), EXIT.RECORD_ONLY, { type: 'group' });
t('unreadable identity but wake DISABLED -> record-only (identity is only read for a would-be wake)', proj({ identity: '', wake: { enabled: false } }), EXIT.RECORD_ONLY);
t('unreadable identity but sender OFF the allowlist -> record-only', proj({ identity: '', wake: { enabled: true, peers: [OTHER] } }), EXIT.RECORD_ONLY);
// guard verdicts
t('guard flagged -> quarantine', proj(), EXIT.QUARANTINE, { guardText: '{"decision":"quarantine","status":"flagged"}', guardRc: 10 });
t('guard config unreadable -> retry, not a quarantine', proj(), EXIT.RETRY, { guardText: '{"decision":"quarantine","status":"error-failclosed","reasons":["guard-config-unreadable"]}', guardRc: 10 });
t('guard script missing -> retry (a would-be wake cannot be screened)', proj(), EXIT.RETRY, { guardPresent: false });
t('guard script missing but consult-only sender -> record-only', proj({ registry: { agents: { [PEER]: { status: 'authorized', capabilities: ['consult'] } } } }), EXIT.RECORD_ONLY, { guardPresent: false });
for (const [label, g, rc] of [['trailing null document', '{"decision":"pass"}null', 0], ['two documents', '{"decision":"quarantine"}{"decision":"pass"}', 0], ['duplicate decision key', '{"decision":"pass","decision":"quarantine"}', 0], ['escaped duplicate key', '{"decisi\\u006fn":"quarantine","decision":"pass"}', 0],
  ['container-valued duplicate', '{"decision":{"x":1},"decision":"pass"}', 0], ['scalar document', '"pass"', 0], ['empty output', '', 0], ['decision "error"', '{"decision":"error"}', 0], ['pass with a non-zero guard exit', GOOD, 1], ['decision "pass\\n"', '{"decision":"pass\\n"}', 0]])
  t(`guard ${label} -> retry`, proj(), EXIT.RETRY, { guardText: g, guardRc: rc });
t('a valid pass whose reasons mention the word "decision" -> wake', proj(), EXIT.WAKE, { guardText: '{"status":"clean","decision":"pass","reasons":["decision"]}' });

// the CLI: exit code carries the answer; stdout is one JSON line
{
  const p = proj(); const gf = join(TMP, 'g.json'); writeFileSync(gf, GOOD);
  const r = spawnSync(process.execPath, [join(HERE, '../lib/a2a-wake-precheck.mjs'), '--project', p, '--verb', 'consult.request', '--from', PEER.toUpperCase(), '--msgid', MID, '--type', 'dm', '--guard-present', '1', '--guard-rc', '0', '--guard-file', gf], { encoding: 'utf-8' });
  try { assert.equal(r.status, 10); assert.equal(JSON.parse(r.stdout).reason, 'wake'); console.log('  PASS CLI: exit 10 + one JSON line'); } catch (e) { failed++; console.log(`  FAIL CLI\n        ${e.message}`); }
  const r2 = spawnSync(process.execPath, [join(HERE, '../lib/a2a-wake-precheck.mjs'), '--project', p, '--verb', 'consult.request', '--from', PEER, '--msgid', MID, '--type', 'dm', '--guard-present', '1', '--guard-rc', '0', '--guard-file', join(TMP, 'does-not-exist')], { encoding: 'utf-8' });
  try { assert.equal(r2.status, 12); console.log('  PASS CLI: an unreadable guard file is a retry'); } catch (e) { failed++; console.log(`  FAIL CLI guard file\n        ${e.message}`); }
}
console.log(failed ? `a2a-wake-precheck: ${failed} failed` : 'a2a-wake-precheck: all passed');
process.exit(failed ? 1 : 0);
