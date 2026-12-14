// lib/a2a-plugins.mjs + the registry API of lib/a2a-harnesses.mjs: the static plugin list, registrar/caller lookups, sealed registry.
import assert from 'node:assert/strict';
import { PLUGINS, registrarFor, proactiveCaller, doctorFindings } from '../lib/a2a-plugins.mjs';
import { registerHarness, harnessNames, HARNESSES } from '../lib/a2a-harnesses.mjs';

let n = 0; let failed = 0;
const t = (name, fn) => { try { fn(); console.log(`  PASS ${name}`); n++; } catch (e) { failed++; console.log(`  FAIL ${name}\n${e.stack}`); } };

t('the static list is claude then codex', () => assert.deepEqual(PLUGINS.map((p) => p.name), ['claude', 'codex']));
t('harness order and ownership are unchanged', () => {
  assert.deepEqual(harnessNames(), ['claude', 'codex', 'session', 'codex-session', 'codex-desktop']);
  assert.deepEqual(Object.fromEntries(PLUGINS.map((p) => [p.name, p.harnesses.map((h) => h.name)])), { claude: ['claude', 'session'], codex: ['codex', 'codex-session', 'codex-desktop'] });
});
t('registrar and caller lookups: known keys resolve, unknown / inherited keys do not', () => {
  assert.equal(typeof registrarFor('codex').register, 'function');
  for (const k of ['claude', 'session', undefined, null, 'toString', '__proto__', 'constructor', 7]) assert.equal(registrarFor(k), null, String(k));
  assert.deepEqual(Object.keys(proactiveCaller('codex-desktop')).sort(), ['mcpSendBlock', 'ownerGate', 'sendEntryProblems']);
  for (const k of ['codex', 'toString', undefined]) assert.equal(proactiveCaller(k), null, String(k));
});
t('doctorFindings is a list (no project state needed to ask)', () => assert.ok(Array.isArray(doctorFindings('/nonexistent-a2a-project'))));
t('the registry is sealed and refuses duplicates and malformed entries', () => {
  assert.throws(() => registerHarness({ name: 'late', validate: () => [], create: () => ({}) }), /sealed/);
  assert.throws(() => registerHarness({ name: 'claude', validate: () => [], create: () => ({}) }), /sealed|duplicate/);
  assert.ok(Object.isFrozen(HARNESSES) && Object.isFrozen(HARNESSES.claude));
});

console.log(failed ? `\nFAILED ${failed}` : `\nALL PASSED (${n} passed, 0 failed)`); process.exit(failed ? 1 : 0);
