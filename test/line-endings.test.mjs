// line-endings.test.mjs - every tracked text file is committed with LF and pinned to eol=lf by .gitattributes, so a Windows checkout with
// core.autocrlf=true cannot turn a hook into CRLF ("bad interpreter", "$'\r': command not found") or hand a CRLF workflow/doc to a line-based test.
// Binary files (a NUL byte in the first 8000 bytes, git's own heuristic) are exempt; a future binary format without one needs an explicit `binary` line in
// .gitattributes. A test fixture that needs CRLF bytes must be generated at run time: no CR may be committed in a text file. Needs a git work tree (CI checkout, worktrees).
//   node test/line-endings.test.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const git = (args, input) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, ...(input !== undefined ? { input } : {}) });
let failed = 0, passed = 0;
function t(name, fn) { try { fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n    ${e.message}`); } }

const files = git(['ls-files', '-z']).split('\0').filter(Boolean);
const bytes = (f) => { try { return readFileSync(join(ROOT, f)); } catch { return null; } };   // a tracked path deleted in the work tree is skipped
const target = files.filter((f) => { const b = bytes(f); return b !== null && !b.subarray(0, 8000).includes(0); });
// the shell-read set is always included, whatever its content (a CR in a hook is the failure this test exists for)
const MUST = ['setup.sh', 'claude_conf/hooks/shim/jq', 'claude_conf/hooks/a2a-wake.sh', '.github/workflows/ci.yml', 'test/suites.list', 'AGENTS.md'];

t('the set under test is non-trivial and covers workflows, docs, hooks and the extensionless shim', () => {
  assert.ok(target.length > 200, String(target.length)); for (const m of MUST) assert.ok(target.includes(m), `${m} is not under test`);
});
t('no tracked text file is committed with CR line endings', () => {
  const bad = target.filter((f) => bytes(f).includes(13));
  assert.deepEqual(bad, [], `CR bytes in: ${bad.join(', ')}`);
});
t('.gitattributes pins every one of them to eol=lf', () => {
  const res = git(['check-attr', '--stdin', '-z', 'eol'], target.join('\0') + '\0');
  const parts = res.split('\0').filter((x, i, a) => !(i === a.length - 1 && x === ''));
  const unpinned = [];
  for (let i = 0; i + 2 < parts.length; i += 3) if (parts[i + 2] !== 'lf') unpinned.push(parts[i]);
  assert.deepEqual(unpinned, [], `not eol=lf: ${unpinned.join(', ')}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
