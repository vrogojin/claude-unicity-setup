// a2a-doctor prints ONE informational line when an ENABLED wake config uses a headless harness (claude/codex): an interactive session is not woken.
// No line for a disabled config, the `session` harness, or no config at all (no false alarms). Hermetic: temp projects, no network.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..'); const LIB = process.env.A2A_LIB_DIR || join(REPO, 'lib');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-dhn-'))); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const base = JSON.parse(readFileSync(join(REPO, 'claude_conf/templates/a2a-wake.example.json'), 'utf-8'));
let n = 0;
const doctor = (cfg) => {
  const proj = join(TMP, `p${++n}`); mkdirSync(join(proj, '.claude/agent'), { recursive: true }); mkdirSync(join(TMP, `ws${n}`), { recursive: true });
  if (cfg) writeFileSync(join(proj, '.claude/agent/a2a-wake.json'), JSON.stringify({ ...base, workspace: join(TMP, `ws${n}`), ...cfg }));
  const r = spawnSync(process.execPath, [join(LIB, 'a2a-doctor.mjs'), '--project', proj, '--json'], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: join(TMP, 'br') }, timeout: 60000 });
  return JSON.parse(r.stdout).notes.filter((x) => x.code === 'headless_harness');
};
let failed = 0;
const t = (name, fn) => { try { fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${e.message}`); } };
for (const h of ['claude', 'codex']) t(`enabled ${h}: exactly one line naming the harness and the bridge remedy`, () => {
  const x = doctor({ harness: h, enabled: true }); assert.equal(x.length, 1);
  assert.match(x[0].detail, new RegExp(`messages are handled by headless harness ${h}: an interactive session in this project is NOT woken`)); assert.match(x[0].detail, /a2a-bridge\.sh register/);
});
t('disabled config: no line', () => assert.equal(doctor({ harness: 'claude', enabled: false }).length, 0));
t('no config: no line', () => assert.equal(doctor(null).length, 0));
t('session harness: no line', () => assert.equal(doctor({ harness: 'session', enabled: true }).length, 0));
console.log(failed ? `a2a-doctor-headless-note: ${failed} failed` : 'a2a-doctor-headless-note: all passed'); process.exit(failed ? 1 : 0);
