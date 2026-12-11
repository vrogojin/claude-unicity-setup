// a2a-proactive-acl.mjs - the private-state GATE of the proactive send (docs/a2a-proactive-send.md, "Private state on Windows"): which paths hold the policy and the intents, are they (and, for the
// state directories, EVERY existing child) private to the current user (lib/a2a-private-state.mjs, the one implementation), and what the OPERATOR runs to fix them. Read-only: nothing here changes an ACL.
// Two scopes: OPERATOR (`allow`, `unattended-on`, `doctor-acl`, `mcp-config --unattended`, the doctor: the agent dir, policy file, inbox root, `proactive/` + children, the Desktop state dir + children)
// and RUNTIME (admission of a send, materialization, publish time: `proactive/` + its intent / audit children; the policy file is checked by readPolicyFile itself). Success is never cached.
// On POSIX only the policy file is checked (mode/owner, as before); the directory ACL gate is a native Windows concern, where a checkout under the user home inherits Modify for other groups.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { policyFileOf } from './a2a-proactive.mjs';
import { proactiveDirOf } from './a2a-proactive-store.mjs';
import { inboxRootFor } from './a2a-inbox.mjs';
import { privateStateProblems, aclRemediation, currentUserSid } from './a2a-private-state.mjs';

const agentDirOf = (project) => join(project, '.claude', 'agent');
const desktopStateDir = (project) => { try { const d = JSON.parse(readFileSync(join(agentDirOf(project), 'a2a-wake.json'), 'utf-8')).codexDesktop; return d && typeof d.stateDir === 'string' ? d.stateDir : null; } catch { return null; } };
// absent (ENOENT) is skipped; ANY other lstat error (access denied, ...) keeps the path in, so the check fails closed instead of hiding it
const notAbsent = (p) => { try { lstatSync(p); return true; } catch (e) { return !(e && e.code === 'ENOENT'); } };
// -> [{ path, recurse }]: the OPERATOR scope (win32: agent dir, policy file, inbox root, proactive/ and the Desktop stateDir with their children; POSIX: the policy file)
export function proactiveTargets(project, platform = process.platform) {
  const t = platform === 'win32' ? [{ path: agentDirOf(project) }, { path: policyFileOf(project) }, { path: inboxRootFor(project) }, { path: proactiveDirOf(project), recurse: true }, ...(desktopStateDir(project) ? [{ path: desktopStateDir(project), recurse: true }] : [])] : [{ path: policyFileOf(project) }];
  return t.filter((x) => notAbsent(x.path));
}
// -> { problems: [{ path, problems }], fixes: [lines of the commands the operator runs] }. Never throws; an unreadable ACL is a problem (unknown = refused).
export function proactiveAclReport(project, opts = {}) {
  const platform = opts.platform || process.platform; const problems = privateStateProblems(proactiveTargets(project, platform), opts);
  const sid = platform === 'win32' ? currentUserSid(opts.run || undefined, opts.env) : null;
  const dirs = [...new Set(problems.map((x) => (x.path === policyFileOf(project) ? agentDirOf(project) : x.path)))];
  return { problems, fixes: dirs.map((d) => aclRemediation(d, { platform, userSid: sid, env: opts.env })).filter(Boolean) };
}
// RUNTIME scope (win32 only; null elsewhere, where readPolicyFile already covers the policy file): -> null | reason. ONE PowerShell call, bounded by MAX_ITEMS entries and a timeout; never cached.
export function proactiveRuntimeProblem(project, opts = {}) {
  const platform = opts.platform || process.platform; if (platform !== 'win32') return null;
  const t = [{ path: proactiveDirOf(project), recurse: true }].filter((x) => notAbsent(x.path)); const r = privateStateProblems(t, opts);
  // FIXED text only: this reaches the model-facing MCP error and the worker hold, and the detail (file names, PowerShell output) can be attacker-controlled. The detail goes to the operator log (stderr) and `doctor-acl`.
  if (r.length && !opts.run) process.stderr.write(`a2a-proactive: private-state check failed: ${r.map((x) => `${x.path}: ${x.problems.join('; ')}`).join(' | ').replace(/[^\x20-\x7e]/g, '?').slice(0, 600)}\n`);
  return r.length ? 'the proactive state is not private to this user' : null;
}
const lines = (r) => [...r.problems.map((x) => `  ${x.path}: ${x.problems.join('; ')}`), ...(r.fixes.length ? ['Run this YOURSELF in a Windows terminal (nothing here changes an ACL):', ...r.fixes.flatMap((f) => f.map((l) => `  ${l}`))] : [])];
// The operator-facing text of a failing report ([] when private).
export const aclReportLines = (r) => (r.problems.length ? ['the private state of the proactive send is NOT private to this user:', ...lines(r)] : []);
// The doctor finding shape ({ code, detail, fix }) or null.
export function proactiveAclFinding(project, opts = {}) {
  if (!notAbsent(policyFileOf(project))) return null;   // proactive send not in use: nothing to protect (and no PowerShell start on every doctor run)
  const r = proactiveAclReport(project, opts); if (!r.problems.length) return null;
  return { code: 'proactive_private_state', detail: r.problems.map((x) => `${x.path}: ${x.problems.join('; ')}`), fix: `the policy / intent state is writable by others (or cannot be verified), so a2a_send is refused (fail closed). ${r.fixes.length ? 'Run `a2a-proactive.sh doctor-acl` and execute the printed icacls commands yourself.' : 'Make the policy file private to this user (chmod 600, owned by you).'}` };
}
