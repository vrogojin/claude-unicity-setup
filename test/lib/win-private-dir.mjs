// win-private-dir.mjs — test helper (native Windows only): make a REAL private directory the way the operator would, by running the documented
// `icacls <dir> /inheritance:r /grant:r *<SID>:(OI)(CI)F *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F`, so the REAL gate (absolute-path PowerShell, full SIDs) accepts the fixture projects
// created below it (their ACL is inherited from this directory). No production seam, no injection: elsewhere it does nothing. Never used outside tests.
import { execFileSync } from 'node:child_process';
import { systemTools, currentUserSid, ADMINS_SID, SYSTEM_SID } from '../../lib/a2a-private-state.mjs';

export function makePrivateWin(dir) {
  if (process.platform !== 'win32') return dir;
  const sid = currentUserSid(); if (!sid) throw new Error('cannot read the current user SID (whoami /user)');
  execFileSync(systemTools().icacls, [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, `*${SYSTEM_SID}:(OI)(CI)F`, `*${ADMINS_SID}:(OI)(CI)F`], { stdio: 'pipe' });
  return dir;
}
