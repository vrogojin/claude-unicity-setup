import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnv, systemTools, targetsEnv } from '../lib/a2a-private-state.mjs';
const d = mkdtempSync(join(tmpdir(), 'diag-')); writeFileSync(join(d, 'c.json'), '{}');
const T = systemTools(); const tg = targetsEnv([{ path: d, recurse: true }]);
const scripts = {
  trivial: '"hi"',
  dotnet: '$p=$env:A2A_ACL_TARGETS.Substring(2); $a=[System.IO.Directory]::GetAccessControl($p); $a.GetOwner([Security.Principal.SecurityIdentifier]).Value; @($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])).Count',
  getitem: '$p=$env:A2A_ACL_TARGETS.Substring(2); @(Get-Item -LiteralPath $p -Force).Count; @(Get-ChildItem -LiteralPath $p -Force -Recurse).Count',
};
for (const [name, env] of [['full', { ...process.env, A2A_ACL_TARGETS: tg }], ['allow', childEnv(process.env, { A2A_ACL_TARGETS: tg })]]) for (const [sn, sc] of Object.entries(scripts)) {
  const t0 = Date.now(); const r = spawnSync(T.powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(sc, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 60000, windowsHide: true, cwd: T.cwd, shell: false, env });
  console.log(`${name}/${sn}: ${Date.now() - t0}ms status=${r.status} err=${r.error && r.error.code} out=${JSON.stringify((r.stdout || '').slice(0, 200))} stderr=${JSON.stringify((r.stderr || '').slice(0, 300))}`);
}
console.log('allow env keys', Object.keys(childEnv(process.env, {})).join(','));
