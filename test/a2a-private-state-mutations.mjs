#!/usr/bin/env node
// a2a-private-state-mutations.mjs — mutation check for the ACL gate's child-env allowlist and failure hint (docs/a2a-proactive-send.md, "Private state on Windows"). NOT a CI suite.
// Plants ONE fault at a time into lib/a2a-private-state.mjs (restored afterwards) and expects test/a2a-private-state.test.mjs to FAIL.   node test/a2a-private-state-mutations.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..'); const LIB = resolve(REPO, 'lib/a2a-private-state.mjs'); const TEST = resolve(REPO, 'test/a2a-private-state.test.mjs');
const orig = readFileSync(LIB, 'utf8');
const MUTANTS = [
  ['child env inherits the whole parent env', "env: childEnv(parent, env) }", "env: { ...parent, ...env } }"],
  ['PSModulePath added to the allowlist', "'SystemDrive', 'TEMP'", "'SystemDrive', 'PSModulePath', 'TEMP'"],
  ['PSExecutionPolicyPreference added to the allowlist', "'COMSPEC',", "'COMSPEC', 'PSExecutionPolicyPreference',"],
  ['allowlist match is case-sensitive (a lower-case psmodulepath variant of another name slips / SystemRoot lost)', "want.get(k.toLowerCase())", "want.get(k)"],
  ['allowlist drops the injected targets variable', ", 'A2A_ACL_TARGETS']", "]"],
  ['PATH inherited from the parent', "out.Path = `${s};${systemRoot(out)}`;", "out.Path = parent.Path || parent.PATH || '';"],
  ['the runner no longer passes the filtered env to the child', "shell: false, env: childEnv(parent, env) }", "shell: false }"],
  ['no hint on the PSModulePath symptom', "check PSModulePath / module autoload", "check the shell"],
  ['truncated output (no END) accepted', "if (!me || !ended || targets.length !== expected)", "if (!me || targets.length !== expected)"],
];
const run = () => spawnSync(process.execPath, [TEST], { encoding: 'utf8', timeout: 120000 }).status;
let bad = 0;
try {
  if (run() !== 0) { console.log('control FAILED'); process.exit(1); }
  for (const [what, find, rep] of MUTANTS) {
    if (orig.split(find).length !== 2) { console.log(`  BROKEN mutant (find not unique): ${what}`); bad++; continue; }
    writeFileSync(LIB, orig.replace(find, () => rep));
    const code = run(); if (code === 0) { console.log(`  SURVIVED ${what}`); bad++; } else console.log(`  killed   ${what}`);
  }
} finally { writeFileSync(LIB, orig); }
console.log(bad ? `${bad} mutant(s) not killed` : 'all mutants killed'); process.exit(bad ? 1 : 0);
