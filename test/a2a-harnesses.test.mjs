// a2a-harnesses.test.mjs — the harness registry (lib/a2a-harnesses.mjs): claude/codex/session resolve as the old switch did, codex-session is registered,
// an unknown harness is refused with the same message and exit codes, the contract view is conformant. Hermetic.
//   node test/a2a-harnesses.test.mjs
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { HARNESSES, harnessNames, enableableNames, isHarness, harnessNameError, validateHarnessConfig, createAdapter, contractView } from '../lib/a2a-harnesses.mjs';
import { loadWakeConfig } from '../lib/a2a-worker.mjs';
import { ClaudeAdapter } from '../lib/a2a-adapters/claude.mjs';
import { CodexAdapter } from '../lib/a2a-adapters/codex.mjs';
import { SessionAdapter } from '../lib/a2a-adapters/session.mjs';
import { CodexSessionAdapter } from '../lib/a2a-adapters/codex-session.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const LIB = join(HERE, '..', 'lib');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-harn-'))); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
process.env.A2A_BRIDGE_DIR = join(TMP, 'bridge'); // SessionAdapter creates the bridge dir: never the operator's real ~/.local/state/unicity-a2a-bridge
let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n     ${e.stack.split('\n').slice(0, 4).join('\n     ')}`); } }
const proj = (cfg) => { const p = mkdtempSync(join(TMP, 'p-')); mkdirSync(join(p, '.claude', 'agent'), { recursive: true }); const ws = mkdtempSync(join(TMP, 'ws-')); writeFileSync(join(p, '.claude', 'agent', 'a2a-wake.json'), JSON.stringify({ workspace: ws, ...cfg })); return p; };
const worker = (...a) => spawnSync(process.execPath, [join(LIB, 'a2a-worker.mjs'), ...a], { encoding: 'utf-8' });
const ctx = { project: TMP, selfHex: 'a'.repeat(64), inboxRoot: join(TMP, 'ib'), lib: LIB, log() {} };

await t('names and enableable set', () => {
  assert.deepEqual(harnessNames(), ['claude', 'codex', 'session', 'codex-session']);
  assert.deepEqual(enableableNames(), ['claude', 'codex']);
  assert.ok(isHarness('claude') && !isHarness('toString') && !isHarness('__proto__') && !isHarness(undefined));
  assert.equal(harnessNameError(), 'harness must be "claude", "codex", "session" or "codex-session"');
});
await t('adapters resolve to the same classes as before', () => {
  assert.ok(createAdapter({ harness: 'claude', claude: {}, workspace: TMP }) instanceof ClaudeAdapter);
  assert.ok(createAdapter({ harness: 'codex', codex: {}, workspace: TMP }) instanceof CodexAdapter);
  assert.ok(createAdapter({ harness: 'session', bridge: {}, workspace: TMP }, ctx) instanceof SessionAdapter);
  assert.ok(createAdapter({ harness: 'codex-session', codexSession: {}, workspace: TMP }, ctx) instanceof CodexSessionAdapter);
  assert.equal(HARNESSES['codex-session'].interactive, true); assert.equal(HARNESSES['codex-session'].enableable, false);
});
await t('config validation: valid harnesses load, unknown is refused with the old message', () => {
  for (const h of ['claude', 'codex', 'session', 'codex-session']) { const lc = loadWakeConfig(proj({ harness: h })); assert.ok(lc.ok, lc.errors && lc.errors.join()); assert.equal(lc.cfg.harness, h); }
  for (const h of ['gemini', '', 'constructor', 7]) { const lc = loadWakeConfig(proj({ harness: h })); assert.equal(lc.ok, false); assert.ok(lc.errors.includes('harness must be "claude", "codex", "session" or "codex-session"'), lc.errors.join()); }
  assert.deepEqual(validateHarnessConfig({ harness: 'gemini' }), []);
});
await t('config key errors come from the harness own section', () => {
  assert.deepEqual(validateHarnessConfig({ harness: 'session', bridge: {} }), HARNESSES.session.validate({ bridge: {} }));
  assert.deepEqual(validateHarnessConfig({ harness: 'claude', claude: {} }), HARNESSES.claude.validate({ claude: {} }));
});
await t('check-harness verb: exit 0 for claude|codex, 2 otherwise (session is not enable-able), 64 unknown verb', () => {
  assert.equal(worker('check-harness', '--harness', 'claude').status, 0);
  assert.equal(worker('check-harness', '--harness', 'codex').status, 0);
  for (const h of ['session', 'codex-session', 'gemini', '']) { const r = worker('check-harness', '--harness', h); assert.equal(r.status, 2); assert.match(r.stderr, /--harness claude\|codex required/); }
  assert.equal(worker('check-harnes').status, 64);
});
await t('registry CLI lists names', () => {
  const run = (...a) => spawnSync(process.execPath, [join(LIB, 'a2a-harnesses.mjs'), ...a], { encoding: 'utf-8' });
  assert.equal(run('list').stdout.trim(), 'claude\ncodex\nsession\ncodex-session');
  assert.equal(run('enableable').stdout.trim(), 'claude|codex');
  assert.equal(run('nope').status, 64);
});
await t('contract view: every harness has valid capabilities and a conformant shim; unknown harness is reported', () => {
  for (const n of harnessNames()) {
    const a = createAdapter({ harness: n, claude: {}, codex: {}, bridge: {}, codexSession: {}, workspace: TMP }, ctx);
    const v = contractView(n, a, { readFile: () => '' }); assert.deepEqual(v.problems, [], n);
    for (const m of ['submit', 'status', 'reconcile', 'capabilities']) assert.equal(typeof v.shim()[m], 'function');
    assert.deepEqual(v.shim().capabilities(), HARNESSES[n].capabilities);
  }
  assert.ok(contractView('gemini', {}, {}).problems.length);
});
console.log(`\n${failed ? 'FAILED' : 'ALL PASSED'} (${passed} passed, ${failed} failed)`); process.exit(failed ? 1 : 0);
