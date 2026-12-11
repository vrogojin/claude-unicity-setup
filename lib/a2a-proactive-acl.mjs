// a2a-proactive-acl.mjs - the private-state GATE of the proactive send (docs/a2a-proactive-send.md, "Windows"): which paths hold the policy and the intents, are they private to the
// current user (lib/a2a-private-state.mjs, the one implementation), and what the OPERATOR runs to fix them. Read-only: nothing here changes an ACL. Used by the operator verbs (`allow`,
// `unattended-on`, `doctor-acl`), `a2a-desktop-cli mcp-config --unattended` (no approve-mode block while it fails) and the doctor. On POSIX only the policy file is checked (its mode/owner, as before);
// the directory ACL gate is a native Windows concern, where a checkout under the user home inherits Modify for other groups.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { policyFileOf } from './a2a-proactive.mjs';
import { proactiveDirOf } from './a2a-proactive-store.mjs';
import { inboxRootFor } from './a2a-inbox.mjs';
import { privateStateReport, aclRemediation, currentUserSid } from './a2a-private-state.mjs';

const agentDirOf = (project) => join(project, '.claude', 'agent');
const desktopStateDir = (project) => { try { const d = JSON.parse(readFileSync(join(agentDirOf(project), 'a2a-wake.json'), 'utf-8')).codexDesktop; return d && typeof d.stateDir === 'string' ? d.stateDir : null; } catch { return null; } };
// The existing paths whose privacy the proactive send relies on (win32: the agent dir, the policy file, the inbox root, the intents dir and the Desktop state dir; POSIX: the policy file).
export function proactivePrivatePaths(project, platform = process.platform) {
  const pol = policyFileOf(project);
  const all = platform === 'win32' ? [agentDirOf(project), pol, inboxRootFor(project), proactiveDirOf(project), desktopStateDir(project)] : [pol];
  return [...new Set(all.filter((p) => p && existsSync(p)))];
}
// -> { problems: [{ path, problems }], fixes: [icacls command per directory] }. Never throws; an unreadable ACL is a problem (unknown = refused).
export function proactiveAclReport(project, opts = {}) {
  const platform = opts.platform || process.platform;
  const problems = privateStateReport(proactivePrivatePaths(project, platform), opts);
  const sid = platform === 'win32' ? currentUserSid(opts.run || undefined) : null;
  const dirs = [...new Set(problems.map((x) => (x.path === policyFileOf(project) ? agentDirOf(project) : x.path)))];
  return { problems, fixes: dirs.map((d) => aclRemediation(d, { platform, userSid: sid })).filter(Boolean) };
}
const lines = (r) => [...r.problems.map((x) => `  ${x.path}: ${x.problems.join('; ')}`), ...(r.fixes.length ? ['Run this YOURSELF in a Windows terminal (nothing here changes an ACL; it removes inherited access and leaves only you, SYSTEM and Administrators):', ...r.fixes.map((f) => `  ${f}`)] : [])];
// The operator-facing text of a failing report ([] when private).
export const aclReportLines = (r) => (r.problems.length ? ['the private state of the proactive send is NOT private to this user:', ...lines(r)] : []);
// The doctor finding shape ({ code, detail, fix }) or null.
export function proactiveAclFinding(project, opts = {}) {
  if (!existsSync(policyFileOf(project))) return null;   // proactive send not in use: nothing to protect (and no PowerShell start on every doctor run)
  const r = proactiveAclReport(project, opts); if (!r.problems.length) return null;
  return { code: 'proactive_private_state', detail: r.problems.map((x) => `${x.path}: ${x.problems.join('; ')}`), fix: `the policy / intent state is readable or writable by others, so a2a_send is refused (fail closed). ${r.fixes.length ? `Operator runs: ${r.fixes.join('   ')}` : 'Make the policy file private to this user (chmod 600, owned by you).'}` };
}
