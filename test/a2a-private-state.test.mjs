// a2a-private-state.test.mjs — the private-state check (lib/a2a-private-state.mjs) and its proactive gate (lib/a2a-proactive-acl.mjs, verb `doctor-acl`).
// Hermetic and OS-independent: the Windows branch runs on every platform with INJECTED PowerShell / whoami / icacls output (English, German, Finnish captures).   node test/a2a-private-state.test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { privateStateProblem, parseSddl, parseIcacls, aclRemediation } from '../lib/a2a-private-state.mjs';
import { proactiveAclReport, proactiveAclFinding } from '../lib/a2a-proactive-acl.mjs';
import { readPolicyFile, policyFileOf } from '../lib/a2a-proactive.mjs';
import { runCli } from '../lib/a2a-proactive-cli.mjs';

let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${String(e.stack || e).split('\n').slice(0, 5).join('\n    ')}`); } }

const ME = 'S-1-5-21-1-2-3-1001'; const OTHER = 'S-1-5-21-1-2-3-1002';
const sddl = (owner, aces) => `O:${owner}G:S-1-5-21-1-2-3-513D:PAI${aces.join('')}`;
const GOOD = sddl(ME, [`(A;OICIID;FA;;;${ME})`, '(A;OICIID;FA;;;SY)', '(A;OICIID;FA;;;BA)', '(A;OICIID;0x1200a9;;;BU)', `(D;;FW;;;${OTHER})`]);
const SANDBOX_MODIFY = sddl(ME, [`(A;OICIID;FA;;;${ME})`, '(A;OICIID;FA;;;SY)', '(A;OICIID;FA;;;BA)', `(A;OICIID;0x1301bf;;;${OTHER})`]);
const psOut = (s) => ({ status: 0, stdout: `${ME}\r\n${s}\r\n`, stderr: '' });
const WHOAMI = { status: 0, stdout: `"DESKTOP\\vrogojin","${ME}"\r\n`, stderr: '' };
const fake = ({ ps, icacls }) => (cmd) => {
  if (cmd === 'powershell.exe') { if (ps === undefined) throw new Error('ENOENT'); return ps; }
  if (cmd === 'whoami') return WHOAMI;
  if (cmd === 'icacls') { if (icacls === undefined) throw new Error('ENOENT'); return icacls; }
  throw new Error(`unexpected ${cmd}`);
};
const P = 'C:\\Users\\vrogojin\\proj\\.claude\\agent\\a2a-proactive.json';
const probe = (run) => privateStateProblem(P, { platform: 'win32', run });

const ICACLS_EN = `${P} DESKTOP\\vrogojin:(I)(F)
                                              NT AUTHORITY\\SYSTEM:(I)(F)
                                              BUILTIN\\Administrators:(I)(F)
                                              BUILTIN\\Users:(I)(RX)

Successfully processed 1 files; Failed processing 0 files
`;
const ICACLS_DE = `${P} DESKTOP\\vrogojin:(I)(F)
                                              NT-AUTORITÄT\\SYSTEM:(I)(F)
                                              VORDEFINIERT\\Administratoren:(I)(F)
                                              VORDEFINIERT\\Benutzer:(I)(RX)

1 Dateien erfolgreich verarbeitet; bei 0 Dateien ist ein Verarbeitungsfehler aufgetreten.
`;
const ICACLS_FI = `${P} DESKTOP\\vrogojin:(I)(F)
                                              NT AUTHORITY\\SYSTEM:(I)(F)
                                              BUILTIN\\Järjestelmänvalvojat:(I)(F)
                                              BUILTIN\\Users:(I)(RX)

Käsiteltiin onnistuneesti 1 tiedostoa; 0 tiedoston käsittelyssä tapahtui virhe
`;
const ICACLS_SANDBOX = ICACLS_EN.replace('BUILTIN\\Users:(I)(RX)', 'BUILTIN\\Users:(I)(RX)\n                                              CodexSandbox\\Users:(I)(M)');
const ICACLS_SID = ICACLS_EN.replace('BUILTIN\\Users:(I)(RX)', `*${OTHER}:(I)(OI)(CI)(W,D)`);
const ICACLS_DENY = ICACLS_EN.replace('BUILTIN\\Users:(I)(RX)', 'CodexSandbox\\Users:(DENY)(W)');

await t('SDDL parsing: owner, ACEs, aliases; an unparsable string is reported, never accepted', () => {
  const a = parseSddl(GOOD); assert.equal(a.owner, ME); assert.equal(a.dacl.length, 5); assert.deepEqual(a.dacl.map((x) => x.trustee), [ME, 'S-1-5-18', 'S-1-5-32-544', 'BU', OTHER]);
  assert.ok(parseSddl('X:nonsense').unsupported.length); assert.equal(parseSddl(`O:${ME}G:${ME}`).dacl, null, 'no D: section = no DACL');
});
await t('PowerShell SDDL: only the current user, SYSTEM and Administrators may write; read-only Users and a DENY are fine', () => {
  assert.deepEqual(probe(fake({ ps: psOut(GOOD) })), []);
});
await t('PowerShell SDDL: a sandbox group with Modify (inherited) is refused and named; so are Everyone, a foreign owner, no DACL, unknown rights, a failing query', () => {
  const bad = probe(fake({ ps: psOut(SANDBOX_MODIFY) })); assert.equal(bad.length, 1); assert.match(bad[0], new RegExp(OTHER)); assert.match(bad[0], /write\/modify/);
  assert.equal(probe(fake({ ps: psOut(sddl(ME, [`(A;;FA;;;${ME})`, '(A;;FA;;;WD)'])) })).length, 1, 'Everyone full control');
  assert.match(probe(fake({ ps: psOut(sddl(OTHER, [`(A;;FA;;;${ME})`])) }))[0], /owned by/);
  assert.match(probe(fake({ ps: psOut(`O:${ME}G:${ME}`) }))[0], /no DACL/);
  assert.match(probe(fake({ ps: psOut(sddl(ME, [`(A;;ZZ;;;${OTHER})`])) }))[0], /unknown rights/);
  assert.match(probe(fake({ ps: { status: 1, stdout: '', stderr: 'x' }, icacls: { status: 5, stdout: 'Access is denied.', stderr: '' } }))[0], /unknown is refused/, 'both queries failing = refused');
  assert.match(probe(fake({}))[0], /unknown is refused/, 'no tool at all = refused');
});
await t('icacls fallback (PowerShell unavailable): English, German and Finnish captures with only the three trusted principals pass', () => {
  for (const out of [ICACLS_EN, ICACLS_DE, ICACLS_FI]) assert.deepEqual(probe(fake({ icacls: { status: 0, stdout: out, stderr: '' } })), [], out.slice(0, 80));
});
await t('icacls fallback: Modify for a sandbox group, a foreign SID (*S-1-..) with W,D are refused; read rights and DENY are not', () => {
  const run = (o) => probe(fake({ icacls: { status: 0, stdout: o, stderr: '' } }));
  assert.match(run(ICACLS_SANDBOX)[0], /CodexSandbox.*\(I,M\)|CodexSandbox.*M/); assert.match(run(ICACLS_SID)[0], new RegExp(OTHER)); assert.deepEqual(run(ICACLS_DENY), []);
  assert.equal(run('Successfully processed 0 files').length, 1, 'no ACE printed = refused');
  assert.ok(parseIcacls(ICACLS_DE, P).every((a) => a.rights.includes('I')));
});
await t('POSIX rules go through the same function: group/other write or another owner is refused', () => {
  const st = (mode, uid) => ({ mode, uid });
  assert.deepEqual(privateStateProblem('/x', { platform: 'linux', stat: st(0o100600, 1000), uid: 1000 }), []);
  assert.equal(privateStateProblem('/x', { platform: 'linux', stat: st(0o100666, 1000), uid: 1000 }).length, 1);
  assert.equal(privateStateProblem('/x', { platform: 'linux', stat: st(0o100600, 0), uid: 1000 }).length, 1);
  assert.match(privateStateProblem('/definitely/missing', { platform: 'linux' })[0], /unreadable/);
});
await t('remediation: icacls command with SIDs (language independent), printed only on win32', () => {
  assert.equal(aclRemediation('C:\\d', { platform: 'win32', userSid: ME }), `icacls "C:\\d" /inheritance:r /grant:r "*${ME}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"`);
  assert.equal(aclRemediation('/d', { platform: 'linux' }), null);
});

const tmp = mkdtempSync(join(tmpdir(), 'a2a-private-state-')); process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
const project = join(tmp, 'proj'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
const pol = policyFileOf(project); writeFileSync(pol, JSON.stringify({ v: 2, grants: [] }), { mode: 0o600 }); if (process.platform !== 'win32') chmodSync(pol, 0o600);
await t('readPolicyFile refuses a policy whose (injected) win32 ACL gives another principal Modify; accepts a clean one', () => {
  const r = readPolicyFile(project, { platform: 'win32', run: fake({ ps: psOut(SANDBOX_MODIFY) }) }); assert.equal(r.kind, 'corrupt'); assert.match(r.problems.join(), /write\/modify/);
  assert.doesNotMatch((readPolicyFile(project, { platform: 'win32', run: fake({ ps: psOut(GOOD) }) }).problems || []).join(), /write\/modify|unknown is refused/, 'the (empty) fixture policy may be invalid, but not for its ACL');
});
await t('proactive gate (win32, injected): report names the paths and the icacls command; the finding is a doctor degraded entry; clean ACL = no finding', () => {
  const bad = proactiveAclReport(project, { platform: 'win32', run: fake({ ps: psOut(SANDBOX_MODIFY) }) });
  assert.ok(bad.problems.length >= 2, 'agent dir and policy file'); assert.ok(bad.fixes.length >= 1); assert.match(bad.fixes[0], /^icacls ".*" \/inheritance:r \/grant:r "\*S-1-5-21-1-2-3-1001:\(OI\)\(CI\)F" "\*S-1-5-18:\(OI\)\(CI\)F" "\*S-1-5-32-544:\(OI\)\(CI\)F"$/);
  const f = proactiveAclFinding(project, { platform: 'win32', run: fake({ ps: psOut(SANDBOX_MODIFY) }) }); assert.equal(f.code, 'proactive_private_state'); assert.match(f.fix, /icacls/);
  assert.equal(proactiveAclReport(project, { platform: 'win32', run: fake({ ps: psOut(GOOD) }) }).problems.length, 0);
});
await t('doctor-acl verb is read-only and reports ok on a private POSIX state; the allow gate is covered in a2a-proactive-policy.test.mjs', () => {
  if (process.platform === 'win32') return;   // the real-OS ACL query is the operator's Windows run (docs): the injected cases above cover the logic
  const r = runCli(['doctor-acl', '--project', project]); assert.equal(r.code, 0); assert.match(r.out.join('\n'), /private state: ok/);
});

if (failed) { console.log(`${failed} FAILED`); process.exit(1); }
console.log('private-state tests passed');
