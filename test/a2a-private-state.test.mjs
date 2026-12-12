// a2a-private-state.test.mjs — the private-state check (lib/a2a-private-state.mjs) and its proactive gate (lib/a2a-proactive-acl.mjs, verb `doctor-acl`).
// Hermetic and OS-independent: the Windows branch runs on every platform with INJECTED PowerShell output (full-SID lines); no OS tool is started.   node test/a2a-private-state.test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { makePrivateWin } from './lib/win-private-dir.mjs';
import { privateStateProblem, privateStateProblems, parseScan, aclRemediation, currentUserSid, systemTools, systemRoot, MAX_ITEMS, targetsEnv, childEnv, makeRun } from '../lib/a2a-private-state.mjs';
import { proactiveAclReport, proactiveAclFinding, proactiveRuntimeProblem } from '../lib/a2a-proactive-acl.mjs';
import { readPolicyFile, policyFileOf } from '../lib/a2a-proactive.mjs';
import { proactiveDirOf } from '../lib/a2a-proactive-store.mjs';
import { runCli } from '../lib/a2a-proactive-cli.mjs';

let failed = 0;
async function t(name, fn) { try { const r = await fn(); console.log(typeof r === "string" && r.startsWith("SKIP") ? `  SKIP ${name} (${r})` : `  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${String(e.stack || e).split('\n').slice(0, 5).join('\n    ')}`); } }

const ME = 'S-1-5-21-1-2-3-1001'; const OTHER = 'S-1-5-21-1-2-3-1002'; const SY = 'S-1-5-18'; const BA = 'S-1-5-32-544'; const WORLD = 'S-1-1-0';
const FULL = 0x1f01ff; const READ = 0x1200a9; const MODIFY = 0x1301bf;
const ace = (sid, mask = FULL, type = 'Allow') => `${type};${mask | 0};${sid}`;   // `| 0`: PowerShell prints the enum as a signed int
const GOOD_ACES = [ace(ME), ace(SY), ace(BA), ace('S-1-5-32-545', READ)];
const item = (path, owner = ME, aces = GOOD_ACES) => `ITEM\t${path}\t${owner}\t${aces.join('|')}`;
const scanOut = (targets, me = ME, end = true) => [`ME\t${me}`, ...targets.flatMap((items, k) => [`TARGET\t${k}`, ...items]), ...(end ? ['END'] : [])].join('\r\n');
// the targets as the script receives them ("R|F<TAB>path" lines)
const targetsOf = (env) => env.A2A_ACL_TARGETS.split('\n').map((l) => ({ recurse: l[0] === 'R', path: l.slice(2) }));
const P = 'C:\\Users\\vrogojin\\proj\\.claude\\agent\\a2a-proactive.json';
const runOf = (stdout, status = 0) => () => ({ status, stdout, stderr: '' });
const probe = (stdout, o = {}) => privateStateProblem(P, { platform: 'win32', run: runOf(stdout), ...o });

await t('good ACLs pass: you / SYSTEM / Administrators write, Users read-only, DENY ignored; the built-in Administrator (RID 500, SDDL alias LA) and a domain user owned by BA are plain SIDs', () => {
  assert.deepEqual(probe(scanOut([[item(P, ME, [...GOOD_ACES, ace(OTHER, FULL, 'Deny')])]])), []);
  const ADMIN = 'S-1-5-21-1-2-3-500'; assert.deepEqual(probe(scanOut([[item(P, ADMIN, [ace(ADMIN), ace(SY), ace(BA)])]], ADMIN)), [], 'runner built-in Administrator');
  const DOM = 'S-1-5-21-9-8-7-1105'; assert.deepEqual(probe(scanOut([[item(P, BA, [ace(DOM), ace(SY), ace(BA)])]], DOM)), [], 'domain user, file owned by Administrators');
  assert.deepEqual(probe(scanOut([[item(P, ME, [ace(ME), ace('S-1-5-32-545', -2147483648)])]])), [], 'GenericRead (negative signed int) is read only');
});
await t('refused: a sandbox group with Modify, Everyone, generic write, a foreign owner, no rules at all, a rule of only DENY', () => {
  const bad = probe(scanOut([[item(P, ME, [...GOOD_ACES, ace(OTHER, MODIFY)])]])); assert.equal(bad.length, 1); assert.match(bad[0], new RegExp(OTHER)); assert.match(bad[0], /write\/modify/);
  assert.equal(probe(scanOut([[item(P, ME, [ace(ME), ace(WORLD, FULL)])]])).length, 1);
  assert.equal(probe(scanOut([[item(P, ME, [ace(ME), ace(OTHER, 0x40000000)])]])).length, 1, 'generic write');
  assert.match(probe(scanOut([[item(P, OTHER, GOOD_ACES)]]))[0], /owned by/);
  assert.match(probe(scanOut([[item(P, ME, [])]]))[0], /no access rules/);
  assert.match(probe(scanOut([[item(P, ME, [ace(ME, FULL, 'Deny')])]]))[0], /no access rules/);
});
await t('fail closed: a failing / missing / truncated / alias-bearing / garbled query is "not private"; there is NO icacls or name fallback', () => {
  const calls = []; const spy = (cmd) => { calls.push(cmd); return { status: 1, stdout: '', stderr: 'x' }; };
  assert.match(privateStateProblem(P, { platform: 'win32', run: spy })[0], /unknown is refused/); assert.equal(calls.length, 1, 'one query only: nothing else is consulted');
  assert.match(privateStateProblem(P, { platform: 'win32', run: () => { throw new Error('ENOENT'); } })[0], /unknown is refused/);
  assert.match(probe(scanOut([[item(P)]], ME, false))[0], /truncated/);
  assert.match(probe(scanOut([[item(P, ME, ['Allow;2032127;LA'])]]))[0], /unparsable access rule/, 'an SDDL alias is never accepted: full SIDs only');
  assert.match(probe(scanOut([[item(P, 'BA')]]))[0], /unexpected output/, 'an alias owner');
  assert.match(probe('hello')[0], /unknown is refused/); assert.match(probe(scanOut([]))[0], /unknown is refused|truncated/);
  assert.match(probe(scanOut([[item(P, ME, ['Allow;x;S-1-5-18'])]]))[0], /unparsable/);
});
await t('children: a recursive target checks every existing child (foreign owner, explicit foreign grant); too many entries is refused; the report names the child', () => {
  const D = 'C:\\proj\\a2a\\proactive'; const kid = (n, o = ME, a = GOOD_ACES) => item(`${D}\\${n}`, o, a);
  const run = (items) => privateStateProblems([{ path: D, recurse: true }], { platform: 'win32', run: runOf(scanOut([items])) });
  assert.deepEqual(run([item(D), kid('p-1.json'), kid('audit.jsonl')]), []);
  const a = run([item(D), kid('p-1.json'), kid('p-2.json', OTHER)]); assert.equal(a.length, 1); assert.match(a[0].problems[0], /^p-2\.json: owned by/);
  const b = run([item(D), kid('audit.jsonl', ME, [ace(ME), ace(OTHER, MODIFY)])]); assert.match(b[0].problems[0], /^audit\.jsonl: .*write\/modify/);
  const many = [item(D)]; for (let n = 0; n < MAX_ITEMS; n++) many.push(kid(`p-${n}.json`)); assert.match(run(many)[0].problems[0], /too many to verify/);
  const req = []; privateStateProblems([{ path: D, recurse: true }, { path: P }], { platform: 'win32', run: (c, a, e) => { req.push(targetsOf(e)); return { status: 0, stdout: scanOut([[item(D)], [item(P)]]), stderr: '' }; } });
  assert.deepEqual(req, [[{ path: D, recurse: true }, { path: P, recurse: false }]], 'ONE invocation for all targets, recursion per target');
});
await t('the OS tools are started by ABSOLUTE System32 path with that cwd, never by a bare name; SystemRoot is validated; no success is cached', () => {
  const seen = []; const rec = (cmd, args, env, cwd) => { seen.push({ cmd, args, cwd }); return { status: 0, stdout: scanOut([[item(P)]]), stderr: '' }; };
  privateStateProblem(P, { platform: 'win32', run: rec, env: { SystemRoot: 'C:\\Windows' } });
  assert.equal(seen[0].cmd, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'); assert.equal(seen[0].cwd, 'C:\\Windows\\System32'); assert.ok(/^[A-Za-z]:\\/.test(seen[0].cmd));
  assert.deepEqual(seen[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']); const script = Buffer.from(seen[0].args[3], 'base64').toString('utf16le');
  assert.match(script, /GetAccessRules\(\$true,\$true,\[Security\.Principal\.SecurityIdentifier\]\)/); assert.match(script, /GetOwner\(\[Security\.Principal\.SecurityIdentifier\]\)/);
  assert.equal(systemTools({ windir: 'D:\\WINNT' }).icacls, 'D:\\WINNT\\System32\\icacls.exe'); assert.equal(systemRoot({ SystemRoot: '..\\evil' }), 'C:\\Windows'); assert.equal(systemRoot({ SystemRoot: 'C:\\a\\b' }), 'C:\\Windows'); assert.equal(systemRoot({}), 'C:\\Windows');
  const who = []; assert.equal(currentUserSid((c, a, e, cwd) => { who.push({ c, cwd }); return { status: 0, stdout: `"DESKTOP\\v","${ME}"\r\n`, stderr: '' }; }, { SystemRoot: 'C:\\Windows' }), ME); assert.equal(who[0].c, 'C:\\Windows\\System32\\whoami.exe');
  const p = { platform: 'win32' }; assert.deepEqual(privateStateProblem(P, { ...p, run: runOf(scanOut([[item(P)]])) }), []);
  assert.equal(privateStateProblem(P, { ...p, run: runOf(scanOut([[item(P, OTHER)]])) }).length, 1, 'a replaced / loosened file is seen on the very next call');
});
await t('child PowerShell env is an ALLOWLIST: no PSModulePath (any case) or other parent variable reaches it, even when the parent has PS7 entries; PATH is rebuilt from System32', () => {
  const parent = { SystemRoot: 'C:\\Windows', psmodulepath: 'C:\\Program Files\\PowerShell\\7\\Modules', PSExecutionPolicyPreference: 'Bypass', PATH: 'C:\\evil', NODE_OPTIONS: '--x', HOME: 'h', TEMP: 'C:\\T', USERPROFILE: 'C:\\U', ProgramFiles: 'C:\\PF' };
  const e = childEnv(parent, { A2A_ACL_TARGETS: 'F\tC:\\a', PSModulePath: 'x' });
  assert.deepEqual(Object.keys(e).sort(), ['A2A_ACL_TARGETS', 'Path', 'ProgramFiles', 'SystemRoot', 'TEMP', 'USERPROFILE'].sort());
  assert.equal(e.Path, 'C:\\Windows\\System32;C:\\Windows'); assert.equal(e.A2A_ACL_TARGETS, 'F\tC:\\a');
  const seen = []; const spawn = (c, a, o) => { seen.push(o); return { status: 0, stdout: scanOut([[item(P)]]), stderr: '' }; };
  assert.deepEqual(privateStateProblem(P, { platform: 'win32', run: makeRun(spawn, parent) }), []);
  assert.equal(seen.length, 1); assert.ok(!Object.keys(seen[0].env).some((k) => /^PSModulePath$/i.test(k) || k === 'NODE_OPTIONS' || k === 'PSExecutionPolicyPreference'), 'nothing PowerShell-version specific is inherited');
  assert.equal(seen[0].shell, false); assert.equal(seen[0].env.A2A_ACL_TARGETS, targetsEnv([{ path: P }]));
});
await t('fail closed on the PSModulePath symptom: output truncated after ME/TARGET (exit 1 or even 0) is REFUSED; exit 1 adds the PSModulePath hint', () => {
  const trunc = `ME\t${ME}\r\nTARGET\t0\r\n`;
  const a = privateStateProblem(P, { platform: 'win32', run: runOf(trunc, 1) }); assert.equal(a.length, 1); assert.match(a[0], /unknown is refused/); assert.match(a[0], /check PSModulePath \/ module autoload/);
  const b = privateStateProblem(P, { platform: 'win32', run: runOf(trunc, 0) }); assert.equal(b.length, 1); assert.match(b[0], /truncated/);
  assert.doesNotMatch(privateStateProblem(P, { platform: 'win32', run: runOf('', 1) })[0], /PSModulePath/, 'no hint without the symptom');
});
const scriptOf = () => { let sc = ''; privateStateProblem(P, { platform: 'win32', run: (c, a) => { sc = Buffer.from(a[3], 'base64').toString('utf16le'); return { status: 0, stdout: scanOut([[item(P)]]), stderr: '' }; } }); return sc; };
await t('script pins: ErrorActionPreference=Stop (Continue would skip an unreadable child = fail OPEN), the enumeration cap, a TopDirectoryOnly walk of our own (no AllDirectories: it follows junctions), reparse points reported not followed, .NET only', () => {
  const sc = scriptOf();
  assert.match(sc, /^\$ErrorActionPreference="Stop"$/m); assert.doesNotMatch(sc, /ErrorActionPreference\s*=\s*["']?(Continue|SilentlyContinue)/i);
  assert.ok(sc.includes(`$n -gt ${MAX_ITEMS}`), 'the walk stops past MAX_ITEMS entries: an over-cap target is seen as over-cap, never as complete');
  assert.match(sc, /TopDirectoryOnly/); assert.doesNotMatch(sc, /AllDirectories/); assert.ok(sc.includes('$n++; if($n -gt ' + MAX_ITEMS + '){ $stop=$true; break }'), 'EVERY entry is counted before the reparse branch'); assert.ok(sc.indexOf('$n++') < sc.indexOf('ReparsePoint)'), 'budget first');
  assert.ok(sc.includes('ReparsePoint) -or $nm.EndsWith(\'.\') -or $nm.EndsWith(\' \')){ $lk+=$e; $stop=$true; break }'), 'the first link or normalised name is reported and STOPS the walk (no array growth)'); assert.doesNotMatch(sc, /continue \}/); assert.match(sc, /"LINK`t/);
  assert.doesNotMatch(sc, /Get-Acl|Get-Item|Get-ChildItem|Import-Module/);
});
await t('enumeration cap: exactly MAX_ITEMS entries are accepted, one more (what a cap one short would leave unread) is refused; a script that stops at the cap is refused too', () => {
  const D = 'C:\\proj\\cap'; const kid = (n) => item(`${D}\\${n}`); const run = (n) => privateStateProblems([{ path: D, recurse: true }], { platform: 'win32', run: runOf(scanOut([[item(D), ...Array.from({ length: n }, (_, k) => kid(`f${k}`))]])) });
  assert.deepEqual(run(MAX_ITEMS - 1), [], 'MAX_ITEMS entries in all'); assert.match(run(MAX_ITEMS)[0].problems[0], /too many to verify/); assert.match(run(MAX_ITEMS + 5)[0].problems[0], /too many to verify/);
});
await t('links: a reparse point found inside a recursive target is REFUSED (named, not followed); the target root itself is judged by its own ACL', () => {
  const D = 'C:\\proj\\a2a\\proactive'; const out = [`ME\t${ME}`, 'TARGET\t0', `LINK\t${D}\\junc`, item(D), item(`${D}\\p-1.json`), 'END'].join('\r\n');
  const r = privateStateProblems([{ path: D, recurse: true }], { platform: 'win32', run: runOf(out) }); assert.equal(r.length, 1); assert.match(r[0].problems[0], /^junc: is a reparse point \(link, junction or cloud-sync placeholder\)/);
  assert.deepEqual(privateStateProblems([{ path: D, recurse: true }], { platform: 'win32', run: runOf(scanOut([[item(D)]])) }), []);
});
await t('a name Windows normalises (trailing dot or space) is reported like a link and refuses the target', () => {
  const D = 'C:\\proj\\a2a\\proactive'; for (const nm of ['x.', 'y ']) {
    const out = [`ME\t${ME}`, 'TARGET\t0', `LINK\t${D}\\${nm}`, item(D), 'END'].join('\r\n'); const r = privateStateProblems([{ path: D, recurse: true }], { platform: 'win32', run: runOf(out) }); assert.equal(r.length, 1); assert.match(r[0].problems[0], /trailing dot or space/);
  }
});
await t('strict parser: a repeated ME or END, any record after END, ME after TARGET, a mask out of 32-bit range or non-integer, an empty LINK are all refused', () => {
  const base = [`ME\t${ME}`, 'TARGET\t0', item(P)]; const bad = (lines, re) => { const r = probe(lines.join('\r\n')); assert.equal(r.length, 1); assert.match(r[0], re); };
  assert.deepEqual(probe([...base, 'END'].join('\r\n')), []);
  bad([...base, 'END', 'END'], /output after END/); bad([...base, 'END', item(P)], /output after END/); bad([...base, 'END', `ME\t${ME}`], /output after END/);
  bad([`ME\t${ME}`, `ME\t${OTHER}`, 'TARGET\t0', item(P), 'END'], /repeated or misplaced ME/); bad([`ME\t${ME}`, 'TARGET\t0', `ME\t${OTHER}`, item(P), 'END'], /repeated or misplaced ME/);
  bad(['TARGET\t0', `ME\t${ME}`, item(P), 'END'], /unexpected output|misplaced/);
  for (const m of ['4294967296', '99999999999', '-2147483649', '1e3', '1.5', '0x1f']) bad([...base.slice(0, 2), item(P, ME, [`Allow;${m};${ME}`]), 'END'], /unparsable|out of 32-bit/);
  assert.deepEqual(probe([...base.slice(0, 2), item(P, ME, [`Allow;4294967295;${ME}`, `Allow;-2147483648;${SY}`]), 'END'].join('\r\n')), [], 'the extremes of the range still parse');
  bad([...base, 'LINK\t', 'END'], /unexpected output/);
});
await t('the injected targets variable can never be overridden by the parent env (any case): the extra wins', () => {
  const e = childEnv({ A2A_ACL_TARGETS: 'F\tC:\\evil', a2a_acl_targets: 'F\tC:\\evil2', SystemRoot: 'C:\\Windows' }, { A2A_ACL_TARGETS: 'F\tC:\\good' });
  assert.equal(e.A2A_ACL_TARGETS, 'F\tC:\\good'); assert.equal(Object.keys(e).filter((k) => /^a2a_acl_targets$/i.test(k)).length, 1);
  const e2 = childEnv({ A2A_ACL_TARGETS: 'F\tC:\\evil' }, {}); assert.equal(e2.A2A_ACL_TARGETS, 'F\tC:\\evil', 'documented: callers always pass the targets as extra (privateStateProblems does)');
});
await t('every write-class right is refused ONE BIT AT A TIME for a foreign principal (incl. WRITE_DAC 0x40000 and WRITE_OWNER); read-class rights are not', () => {
  for (const [bit, name] of [[0x2, 'write data'], [0x4, 'append'], [0x10, 'write EA'], [0x40, 'delete child'], [0x100, 'write attributes'], [0x10000, 'DELETE'], [0x40000, 'WRITE_DAC'], [0x80000, 'WRITE_OWNER'], [0x40000000, 'generic write'], [0x10000000, 'generic all']]) {
    assert.equal(probe(scanOut([[item(P, ME, [ace(ME), ace(OTHER, bit)])]])).length, 1, `${name} (0x${bit.toString(16)}) must be refused`);
  }
  for (const [bit, name] of [[0x1, 'read data'], [0x8, 'read EA'], [0x20, 'execute'], [0x80, 'read attributes'], [0x20000, 'READ_CONTROL'], [0x100000, 'SYNCHRONIZE'], [0x80000000, 'generic read'], [0x20000000, 'generic execute']]) {
    assert.deepEqual(probe(scanOut([[item(P, ME, [ace(ME), ace(OTHER, bit)])]])), [], `${name} (0x${bit.toString(16)}) is read-class`);
  }
});
await t('targetsEnv: one "R|F<TAB>path" line per target, NO trailing newline; a path with a tab, CR or LF is refused before any process starts', () => {
  assert.equal(targetsEnv([{ path: 'C:\\a' }, { path: 'C:\\b', recurse: true }]), 'F\tC:\\a\nR\tC:\\b');
  let called = 0; for (const bad of ['C:\\a\nb', 'C:\\a\rb', 'C:\\a\tb', 'C:\\a\n']) {
    assert.match(privateStateProblem(bad, { platform: 'win32', run: () => { called++; return { status: 0, stdout: '', stderr: '' }; } })[0], /control character/, JSON.stringify(bad)); }
  assert.equal(called, 0, 'the OS tool is never started for such a path');
});
await t('POSIX rules go through the same function: group/other write or another owner is refused; a missing path is "unreadable"', () => {
  const st = (mode, uid) => ({ mode, uid });
  assert.deepEqual(privateStateProblem('/x', { platform: 'linux', stat: st(0o100600, 1000), uid: 1000 }), []);
  assert.equal(privateStateProblem('/x', { platform: 'linux', stat: st(0o100666, 1000), uid: 1000 }).length, 1);
  assert.equal(privateStateProblem('/x', { platform: 'linux', stat: st(0o100600, 0), uid: 1000 }).length, 1);
  assert.match(privateStateProblem('/definitely/missing', { platform: 'linux' })[0], /unreadable/);
});
await t('remediation: two variants named for their shell, LITERAL quoting for a hostile path, SIDs, save/undo, the warnings; printed only on win32', () => {
  const dir = "C:\\Users\\Zoë $(calc) `x` it's &^ ‘q’\\proj\\.claude\\agent\\";
  const txt = aclRemediation(dir, { platform: 'win32', userSid: ME, env: { SystemRoot: 'C:\\Windows' } }).join('\n');
  const ps = txt.split('\n').filter((l) => /PowerShell:/.test(l)); assert.ok(ps.length >= 3, 'save, fix and undo in PowerShell');
  const fixPs = ps.find((l) => l.includes('/inheritance:r')); assert.ok(fixPs.includes("'C:\\Users\\Zoë $(calc) `x` it''s &^ ‘‘q’’\\proj\\.claude\\agent'"), fixPs); assert.ok(fixPs.startsWith("   PowerShell:   & 'C:\\Windows\\System32\\icacls.exe' "));
  assert.ok(fixPs.includes(`'*${ME}:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'`)); assert.ok(!/"C:\\Users[^"]*\$\(calc\)/.test(fixPs), 'never a double-quoted interpolation in PowerShell');
  const fixCmd = txt.split('\n').find((l) => /cmd\.exe:/.test(l) && l.includes('/inheritance:r')); assert.ok(fixCmd.includes('"C:\\Users\\Zoë $(calc) `x` it\'s &^ ‘q’\\proj\\.claude\\agent"') && fixCmd.includes('"*S-1-5-18:(OI)(CI)F"'), fixCmd);
  assert.match(txt, /\/save .*\/t/); assert.match(txt, /\/restore/); assert.match(txt, /READ/); assert.match(txt, /not repaired|NOT repaired/); assert.match(txt, /\.claude\/hooks/);
  const pct = aclRemediation('C:\\100%\\x', { platform: 'win32', userSid: ME }).join('\n'); assert.match(pct, /not offered: the path contains %/); assert.ok(!/cmd\.exe:\s+"[^\n]*100%/.test(pct)); assert.match(pct, /'C:\\100%\\x'/);
  assert.equal(aclRemediation('/d', { platform: 'linux' }), null); assert.match(aclRemediation('C:\\d', { platform: 'win32' }).join('\n'), /<DOMAIN\\USER>/);
});

const tmp = mkdtempSync(join(tmpdir(), 'a2a-private-state-')); process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
const project = join(tmp, 'proj'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
const pol = policyFileOf(project); writeFileSync(pol, JSON.stringify({ v: 2, grants: [] }), { mode: 0o600 }); if (process.platform !== 'win32') chmodSync(pol, 0o600);
mkdirSync(proactiveDirOf(project), { recursive: true }); writeFileSync(join(proactiveDirOf(project), 'p-x.json'), '{}');
// a fake PowerShell that answers every requested target; `loose(path)` returns the extra ACEs of a path
const world = (loose = () => []) => (cmd, args, env) => ({ status: 0, stderr: '', stdout: scanOut(targetsOf(env).map((tg) => [item(tg.path, ME, [...GOOD_ACES, ...loose(tg.path)]), ...(tg.recurse ? [item(join(tg.path, 'p-x.json'), ME, [...GOOD_ACES, ...loose(join(tg.path, 'p-x.json'))])] : [])])) });
await t('readPolicyFile refuses a policy whose (injected) win32 ACL gives another principal Modify; a clean ACL is not refused for its ACL', () => {
  const r = readPolicyFile(project, { platform: 'win32', run: world((p) => (p === pol ? [ace(OTHER, MODIFY)] : [])) }); assert.equal(r.kind, 'corrupt'); assert.match(r.problems.join(), /write\/modify/);
  assert.doesNotMatch((readPolicyFile(project, { platform: 'win32', run: world() }).problems || []).join(), /write\/modify|unknown is refused/);
});
await t('proactive gate (win32, injected): report names the paths (incl. a child) and prints the commands; the finding is a doctor entry; the RUNTIME scope checks proactive/ and its children; clean = nothing', () => {
  const env = { SystemRoot: 'C:\\Windows' }; const kid = join(proactiveDirOf(project), 'p-x.json');
  const bad = proactiveAclReport(project, { platform: 'win32', run: world((p) => (p === kid ? [ace(OTHER, MODIFY)] : [])), env });
  assert.ok(bad.problems.some((x) => x.problems.some((m) => /^p-x\.json: /.test(m)))); assert.ok(bad.fixes.length >= 1 && bad.fixes[0].join('\n').includes('/inheritance:r'));
  const f = proactiveAclFinding(project, { platform: 'win32', run: world((p) => (p === kid ? [ace(OTHER, MODIFY)] : [])), env }); assert.equal(f.code, 'proactive_private_state'); assert.match(f.fix, /doctor-acl/);
  assert.equal(proactiveRuntimeProblem(project, { platform: 'win32', run: world((p) => (p === kid ? [ace(OTHER, MODIFY)] : [])), env }), 'the proactive state is not private to this user', 'FIXED model-facing text: no file name, no tool output');
  assert.match(proactiveRuntimeProblem(project, { platform: 'win32', run: world((p) => (p === kid ? [ace(OTHER, MODIFY)] : [])), env }), /not private/);
  assert.equal(proactiveRuntimeProblem(project, { platform: 'win32', run: world(), env }), null); assert.equal(proactiveAclReport(project, { platform: 'win32', run: world(), env }).problems.length, 0);
  assert.equal(proactiveRuntimeProblem(project, { platform: 'linux' }), null, 'POSIX: readPolicyFile already covers the policy file');
});
await t('doctor-acl: exit 0 when private, EXACTLY 4 (with the verdict) when not; allow is refused with 4 too', () => {
  if (process.platform === 'win32') return 'SKIP: the real-OS ACL query is the Windows job; the injected cases above cover the logic';
  const r = runCli(['doctor-acl', '--project', project]); assert.equal(r.code, 0); assert.match(r.out.join('\n'), /private state: ok/);
  chmodSync(pol, 0o666); try {
    const d = runCli(['doctor-acl', '--project', project]); assert.equal(d.code, 4); assert.match(d.err, /NOT private/);
    const b = runCli(['allow', '--project', project, '--peer', 'x', '--thread', 'y', '--expires', '1h', '--yes']); assert.equal(b.code, 2, 'argument errors come first'); } finally { chmodSync(pol, 0o600); }
});

await t('REAL OS (native Windows only): a directory made private with the documented icacls command is ACCEPTED by the real PowerShell gate, children included; one that grants another SID Modify is refused', () => {
  if (process.platform !== 'win32') return 'SKIP: the real query needs Windows (the windows CI job runs it)';
  const d = mkdtempSync(join(tmpdir(), 'a2a-real-acl-')); try {
    makePrivateWin(d); writeFileSync(join(d, 'child.json'), '{}'); mkdirSync(join(d, 'sub')); writeFileSync(join(d, 'sub', 'x'), '1');
    const g1 = privateStateProblems([{ path: d, recurse: true }, { path: join(d, 'child.json') }]); assert.deepEqual(g1, [], 'the real gate accepts the operator-style private dir and its children: ' + JSON.stringify(g1).replace(/\s+/g, ' ').slice(0, 1800));
    execFileSync(systemTools().icacls, [join(d, 'sub', 'x'), '/grant', '*S-1-5-32-545:M'], { stdio: 'pipe' });   // loosen ONLY a grandchild: proves the -Recurse walk reaches it
    const deep = privateStateProblems([{ path: d, recurse: true }]); assert.equal(deep.length, 1); assert.match(deep[0].problems.join(), /sub\\x: .*S-1-5-32-545 holds write\/modify/, 'a loosened grandchild is seen');
    assert.deepEqual(privateStateProblems([{ path: d, recurse: false }]), [], 'without recurse only the directory itself is checked');
    execFileSync(systemTools().icacls, [d, '/grant', '*S-1-5-32-545:(OI)(CI)M'], { stdio: 'pipe' });   // BUILTIN\Users: Modify, a test-only loosening of OUR temp dir
    const bad = privateStateProblems([{ path: d, recurse: true }]); assert.equal(bad.length, 1); assert.match(bad[0].problems.join(), /S-1-5-32-545 holds write\/modify/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

await t('REAL OS (native Windows only): a PRIVATE root with an unsafe DESCENDANT whose Modify is INHERITED from a subdirectory is refused, naming the descendant; the R (recurse) flag matters', () => {
  if (process.platform !== 'win32') return 'SKIP: the real query needs Windows (the windows CI job runs it)';
  const d = mkdtempSync(join(tmpdir(), 'a2a-real-acl2-')); try {
    makePrivateWin(d); mkdirSync(join(d, 'sub2')); writeFileSync(join(d, 'sub2', 'y.json'), '{}');
    const g2 = privateStateProblems([{ path: d, recurse: true }]); assert.deepEqual(g2, [], 'the private root with its children is accepted: ' + JSON.stringify(g2).replace(/\s+/g, ' ').slice(0, 1800));
    execFileSync(systemTools().icacls, [join(d, 'sub2'), '/grant', '*S-1-5-32-545:(OI)(CI)M'], { stdio: 'pipe' });   // Users Modify on sub2 only: y.json INHERITS it
    const r = privateStateProblems([{ path: d, recurse: true }]); assert.equal(r.length, 1, 'refused'); assert.match(r[0].problems.join('\n'), /sub2\\y\.json: .*S-1-5-32-545 holds write\/modify/, 'names the inheriting descendant');
    assert.deepEqual(privateStateProblems([{ path: d, recurse: false }]), [], 'the same root WITHOUT recurse is accepted: the R flag is what finds the descendant');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

if (failed) { console.log(`${failed} FAILED`); process.exit(1); }
console.log('private-state tests passed');
