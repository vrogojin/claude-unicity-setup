// tools/pkg-boundary.mjs: the repo is clean, and an injected core -> plugin import (static, dynamic, side-effect) fails. Hermetic: a temp copy of lib/ + the manifest.
import { mkdtempSync, cpSync, rmSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = join(REPO, 'tools', 'pkg-boundary.mjs');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'pkg-boundary-'))); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } });
const run = (root, extra = []) => spawnSync(process.execPath, [TOOL, '--root', root, ...extra], { encoding: 'utf-8' });
let n = 0; let failed = 0;
const t = (name, fn) => { try { fn(); console.log(`  PASS ${name}`); n++; } catch (e) { failed++; console.log(`  FAIL ${name}\n${e.stack}`); } };
const fresh = () => { const r = join(TMP, `r${++n}`); cpSync(join(REPO, 'lib'), join(r, 'lib'), { recursive: true }); cpSync(join(REPO, 'packages.manifest.json'), join(r, 'packages.manifest.json')); return r; };
const append = (r, f, line) => { const p = join(r, f); writeFileSync(p, `${readFileSync(p, 'utf-8')}\n${line}\n`); };

t('the repository passes', () => { const r = run(REPO); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /ok/); });
t('a core module importing a Codex module is refused (static import)', () => {
  const r = fresh(); append(r, 'lib/a2a-bridge.mjs', "import { CODEX } from './a2a-codex-delivery.mjs';");
  const x = run(r); assert.equal(x.status, 1); assert.match(x.stderr, /lib\/a2a-bridge\.mjs \(core\) imports lib\/a2a-codex-delivery\.mjs \(codex\)/);
});
t('the same through a dynamic import() and a bare side-effect import', () => {
  const r = fresh(); append(r, 'lib/a2a-doctor.mjs', "const m = await import('./a2a-desktop-harness.mjs');"); append(r, 'lib/a2a-worker.mjs', "import './a2a-adapters/codex.mjs';");
  const x = run(r); assert.equal(x.status, 1); assert.match(x.stderr, /a2a-doctor\.mjs \(core\) imports lib\/a2a-desktop-harness\.mjs/); assert.match(x.stderr, /a2a-worker\.mjs \(core\) imports lib\/a2a-adapters\/codex\.mjs/);
});
t('a Claude plugin file importing a Codex module is refused (plugins do not import each other)', () => {
  const r = fresh(); append(r, 'lib/a2a-plugin-claude.mjs', "import { CODEX } from './a2a-codex-delivery.mjs';");
  const x = run(r); assert.equal(x.status, 1); assert.match(x.stderr, /a2a-plugin-claude\.mjs \(claude\) imports .* \(codex\)/);
});
t('the declared seam (a2a-plugins.mjs) may import plugins; another core file may not', () => {
  const r = fresh(); append(r, 'lib/a2a-harnesses.mjs', "import { plugin } from './a2a-plugin-codex.mjs';");
  const x = run(r); assert.equal(x.status, 1); assert.match(x.stderr, /a2a-harnesses\.mjs \(core\) imports lib\/a2a-plugin-codex\.mjs/); assert.doesNotMatch(x.stderr, /a2a-plugins\.mjs \(core\)/);
});
t('a plugin may import core', () => { const r = fresh(); append(r, 'lib/a2a-plugin-codex.mjs', "import { Inbox } from './a2a-inbox.mjs';"); assert.equal(run(r).status, 0); });
t('an unreadable manifest is a usage error (2), not a pass', () => { const r = fresh(); const x = run(r, ['--manifest', join(r, 'missing.json')]); assert.equal(x.status, 2); });

console.log(failed ? `\nFAILED ${failed}` : `\nALL PASSED (${n} passed, 0 failed)`); process.exit(failed ? 1 : 0);
