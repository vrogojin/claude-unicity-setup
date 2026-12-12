// a2a-private-state.mjs - "is this path private to the current user?": the ONE implementation of the private-state check (docs/a2a-proactive-send.md, "Private state on Windows").
// POSIX: the owner is the current uid and group/others cannot write (mode & 0o022).
// win32: ONE PowerShell invocation reads the owner and every access rule of each target as FULL SIDs (never SDDL aliases such as LA/BA/SY, never localized names) and, for a recursive target, of all
// existing children too (bounded: MAX_ITEMS). The target is private only when the owner and every principal holding write / append / delete / change-permission / change-owner rights (inherited
// included) is the current user, SYSTEM (S-1-5-18), Administrators (S-1-5-32-544) or CREATOR OWNER / OWNER RIGHTS (S-1-3-0 / S-1-3-4). There is NO name-based trust and NO fallback gate: if
// PowerShell cannot supply SIDs, or anything is unreadable, unparsable, truncated or too big, the answer is "not private" (unknown = refused). Success is NEVER cached across calls.
// The OS tools are started by ABSOLUTE path under %SystemRoot%\System32 (never PATH or the current directory, which a principal that can write the checkout controls) with that folder as cwd.
// We NEVER change an ACL: `aclRemediation` only PRINTS commands for the operator. Pure and injectable (`platform`, `run`, `stat`, `uid`, `env`) so Linux tests cover the Windows branch.
import { lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { win32 } from 'node:path';

export const SYSTEM_SID = 'S-1-5-18'; export const ADMINS_SID = 'S-1-5-32-544';
const ALWAYS_TRUSTED = [SYSTEM_SID, ADMINS_SID, 'S-1-3-0', 'S-1-3-4'];
export const MAX_ITEMS = 2000;   // entries (the target + its children) checked per recursive target; more = refused
const QUERY_TIMEOUT_MS = 10000;   // one PowerShell invocation; the send path runs it at most a few times per call (docs: worst case is bounded, not zero)
// write/append data, EA, delete child, attributes, DELETE, WRITE_DAC, WRITE_OWNER, generic write/all (what lets the holder change the object, its contents or its ACL)
const WRITE_BITS = (0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | 0x10000000) >>> 0;
const SID_RE = /^S-1-\d+(?:-\d+)+$/;

// The folder of the OS tools: SystemRoot / windir when it looks like a drive-rooted single folder, else C:\Windows. Never PATH.
export function systemRoot(env = process.env) {
  for (const v of [env.SystemRoot, env.windir]) if (typeof v === 'string' && /^[A-Za-z]:\\[^\\/:*?"<>|]+$/.test(v)) return v;
  return 'C:\\Windows';
}
export const systemTools = (env = process.env) => { const s = win32.join(systemRoot(env), 'System32'); return { powershell: win32.join(s, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), whoami: win32.join(s, 'whoami.exe'), icacls: win32.join(s, 'icacls.exe'), cwd: s }; };

// the targets as the script reads them: one "R|F<TAB>path" per line (a path with a tab or newline cannot be passed: refused)
export const targetsEnv = (targets) => targets.map((t) => { if (/[\t\r\n]/.test(t.path)) throw new Error('a path with a control character cannot be checked'); return `${t.recurse ? 'R' : 'F'}\t${t.path}`; }).join('\n');
// The child's environment is an ALLOWLIST, never process.env minus a few: a parent started from PowerShell 7 carries PS7 PSModulePath entries, and Windows PowerShell 5.1 then loads the PS7
// Security module (Get-Acl fails to autoload; Import-Module hits FormatXmlUpdateException), so every real directory looked "not private". PSModulePath (and every other PS-version-specific
// variable) is simply not passed: PS 5.1 computes its own default. PATH is rebuilt from the validated System32 folder (the tools are absolute anyway).
const CHILD_ENV_ALLOW = ['SystemRoot', 'windir', 'SystemDrive', 'TEMP', 'TMP', 'USERNAME', 'USERDOMAIN', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'COMPUTERNAME', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'A2A_ACL_TARGETS'];
export function childEnv(parent = process.env, extra = {}) {
  const out = {}; const want = new Map(CHILD_ENV_ALLOW.map((k) => [k.toLowerCase(), k]));   // Windows names are case-insensitive
  for (const src of [parent, extra]) for (const [k, v] of Object.entries(src)) { const w = want.get(k.toLowerCase()); if (w && typeof v === 'string') out[w] = v; }   // two passes: `extra` (the targets) wins over ANY-case parent key
  const s = win32.join(systemRoot(out), 'System32'); out.Path = `${s};${systemRoot(out)}`; return out;
}
export const makeRun = (spawn = spawnSync, parent = process.env) => (cmd, args, env, cwd) => {
  const r = spawn(cmd, args, { encoding: 'utf8', timeout: QUERY_TIMEOUT_MS, windowsHide: true, cwd, shell: false, env: childEnv(parent, env) });
  if (r.error) throw r.error; return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
};
const defaultRun = makeRun();
const PS_SCRIPT = [
  '$ErrorActionPreference="Stop"',
  '$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; "ME`t$me"',
  '$k=0',   // targets come as lines "R<TAB>path" (recurse) / "F<TAB>path" (the path itself): no JSON (Windows PowerShell 5.1 does not unroll a JSON array)
  'foreach($ln in ($env:A2A_ACL_TARGETS -split "`n")){ if(-not $ln){continue}; $rec=($ln.Substring(0,1) -eq "R"); $tp=$ln.Substring(2); "TARGET`t$k"; $k++',
  // .NET only (no Get-Item / Get-ChildItem / Get-Acl / New-Object / ForEach-Object): on a runner the cmdlet path costs 30 s of "Preparing modules for first use" once PSModulePath is not inherited, and the Security module is what PSModulePath contamination breaks
  // The walk is OURS (TopDirectoryOnly, breadth first): .NET Framework's AllDirectories FOLLOWS junctions / directory symlinks (cycles too). Every encountered entry counts against the budget BEFORE anything else; the first reparse point or Win32-normalised name (trailing dot / space) is reported as a LINK record (not followed) and STOPS the walk: we refuse anyway.
  ` $paths=@($tp); $lk=@(); if($rec -and ([System.IO.File]::GetAttributes($tp) -band [System.IO.FileAttributes]::Directory)){ $n=0; $stop=$false; $q=[System.Collections.Generic.Queue[string]]::new(); $q.Enqueue($tp); while($q.Count -gt 0 -and -not $stop){ $cur=$q.Dequeue(); foreach($e in [System.IO.Directory]::EnumerateFileSystemEntries($cur,'*',[System.IO.SearchOption]::TopDirectoryOnly)){ $n++; if($n -gt ${MAX_ITEMS}){ $stop=$true; break }; $nm=[System.IO.Path]::GetFileName($e); $at=[System.IO.File]::GetAttributes($e); if(($at -band [System.IO.FileAttributes]::ReparsePoint) -or $nm.EndsWith('.') -or $nm.EndsWith(' ')){ $lk+=$e; $stop=$true; break }; $paths+=$e; if($at -band [System.IO.FileAttributes]::Directory){ $q.Enqueue($e) } } } }`,
  " foreach($l in $lk){ \"LINK`t$($l -replace '[\\t\\r\\n]','?')\" }",
  ' foreach($p in $paths){ if([System.IO.File]::GetAttributes($p) -band [System.IO.FileAttributes]::Directory){$a=[System.IO.Directory]::GetAccessControl($p)}else{$a=[System.IO.File]::GetAccessControl($p)}; $o=$a.GetOwner([Security.Principal.SecurityIdentifier]).Value',
  " $r=@(); foreach($x in $a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){ $r+=('{0};{1};{2}' -f $x.AccessControlType,[int]$x.FileSystemRights,$x.IdentityReference.Value) }",
  "  \"ITEM`t$($p -replace '[\\t\\r\\n]','?')`t$o`t$($r -join '|')\" } }",
  '"END"'].join('\n');

// PowerShell output -> { me, targets: [{ items: [{ path, owner, aces: [{ type, mask, sid }] }] }] }; throws on anything malformed or truncated (no END line, a count mismatch)
export function parseScan(stdout, expected) {
  const lines = String(stdout).split(/\r?\n/).filter(Boolean); let me = null; const targets = []; let ended = false;
  for (const line of lines) {
    if (ended) throw new Error('output after END');
    const f = line.split('\t');
    if (f[0] === 'ME' && f.length === 2 && SID_RE.test(f[1])) { if (me !== null || targets.length) throw new Error('repeated or misplaced ME'); me = f[1]; }
    else if (f[0] === 'TARGET' && f.length === 2 && me !== null && Number(f[1]) === targets.length) targets.push({ items: [], links: [] });
    else if (f[0] === 'LINK' && f.length === 2 && f[1] && targets.length) targets[targets.length - 1].links.push(f[1]);
    else if (f[0] === 'ITEM' && f.length === 4 && targets.length && SID_RE.test(f[2])) {
      const aces = f[3] === '' ? [] : f[3].split('|').map((x) => { const p = x.split(';'); if (p.length !== 3 || !/^(Allow|Deny)$/.test(p[0]) || !/^-?\d+$/.test(p[1]) || !SID_RE.test(p[2])) throw new Error(`unparsable access rule ${JSON.stringify(x)}`); const m = Number(p[1]); if (!Number.isSafeInteger(m) || m < -2147483648 || m > 4294967295) throw new Error(`access mask out of 32-bit range ${JSON.stringify(x)}`); return { type: p[0], mask: m >>> 0, sid: p[2] }; });
      targets[targets.length - 1].items.push({ path: f[1], owner: f[2], aces });
    } else if (line.trim() === 'END') ended = true;
    else throw new Error(`unexpected output ${JSON.stringify(line.slice(0, 60))}`);
  }
  if (!me || !ended || targets.length !== expected) throw new Error('truncated or incomplete output');
  return { me, targets };
}
function itemProblems(it, trusted, label) {
  const bad = []; if (!trusted.has(it.owner)) bad.push(`${label}owned by ${it.owner}`);
  const allows = it.aces.filter((a) => a.type === 'Allow'); if (!allows.length) bad.push(`${label}no access rules`);
  for (const a of allows) if (!trusted.has(a.sid) && (a.mask & WRITE_BITS) !== 0) bad.push(`${label}${a.sid} holds write/modify/delete/change-permission rights (0x${a.mask.toString(16)})`);
  return bad;
}
const scanProblems = (scan, targets) => scan.targets.map((t, k) => {
  const trusted = new Set([scan.me, ...ALWAYS_TRUSTED]); const root = targets[k].path; const bad = [];
  for (const l of t.links) bad.push(`${l.startsWith(root) ? l.slice(root.length + 1) : l}: is a reparse point (link, junction or cloud-sync placeholder) or a name Windows normalises (trailing dot or space): not followed, refused`);
  if (!t.items.length) bad.push('not found'); else if (t.items.length > MAX_ITEMS) bad.push(`more than ${MAX_ITEMS} entries: too many to verify`);
  else for (const [n, it] of t.items.entries()) bad.push(...itemProblems(it, trusted, n === 0 ? '' : `${it.path.startsWith(root) ? it.path.slice(root.length + 1) : it.path}: `));
  return bad.length > 8 ? [...bad.slice(0, 8), `... and ${bad.length - 8} more`] : bad;
});

// -> [{ path, problems }] for the targets that are NOT private (empty list = all private). `targets`: [{ path, recurse? }] (recurse = also every existing child; win32 only). One PowerShell call for ALL targets.
export function privateStateProblems(targets, { platform = process.platform, run = null, stat = null, uid = null, env = process.env } = {}) {
  if (!targets.length) return [];
  if (platform !== 'win32') {
    const me = uid !== null ? uid : typeof process.getuid === 'function' ? process.getuid() : null; const out = [];
    for (const t of targets) {
      let st = stat; if (!st) { try { st = lstatSync(t.path); } catch (e) { out.push({ path: t.path, problems: [`unreadable (${e && e.code})`] }); continue; } }
      if ((st.mode & 0o022) !== 0 || (me !== null && st.uid !== me)) out.push({ path: t.path, problems: ['file mode or owner is not private to this user'] });
    }
    return out;
  }
  const tools = systemTools(env); const r = run || defaultRun; let probs;
  try {
    const res = r(tools.powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(PS_SCRIPT, 'utf16le').toString('base64')]   // no quoting layer between us and PowerShell
    , { A2A_ACL_TARGETS: targetsEnv(targets) }, tools.cwd);
    const diag = () => ` | stdout: ${JSON.stringify(String(res.stdout).slice(0, 240))} stderr: ${JSON.stringify(String(res.stderr).slice(0, 240))}`;
    if (res.status !== 0) { const x = new Error(`PowerShell exited with ${res.status}`); x.detail = diag() + (res.status === 1 && /^TARGET\t/m.test(res.stdout) && !/^ITEM\t/m.test(res.stdout) ? ' | hint: output stops after TARGET: check PSModulePath / module autoload: run from a shell without PowerShell 7 module paths' : ''); throw x; }
    try { probs = scanProblems(parseScan(res.stdout, targets.length), targets); } catch (e) { e.detail = diag(); throw e; }
  } catch (e) { probs = targets.map(() => [`cannot read the ACL as SIDs (${e.message}${e.detail || ''}): unknown is refused; read it yourself with icacls`]); }
  return targets.flatMap((t, k) => (probs[k].length ? [{ path: t.path, problems: probs[k] }] : []));
}
// -> [] when `path` is private to the current user, else the reasons it is not (a query error is a reason). Never changes anything.
export const privateStateProblem = (path, opts = {}) => { const { recurse = false, ...o } = opts; const r = privateStateProblems([{ path, recurse }], o); return r.length ? r[0].problems : []; };

// ---- remediation text: PRINTED for the operator, never run by us
const trimSlash = (p) => String(p).replace(/[\\/]+$/, '');
const quoteCmd = (p) => (p.includes('%') ? null : `"${p}"`);   // inside double quotes cmd.exe keeps & ^ | < > literal; only %VAR% still expands and cannot be escaped at the prompt
const quotePs = (p) => `'${p.replace(/['\u2018\u2019\u201A\u201B]/g, (m) => m + m)}'`;   // single-quoted LITERAL ($ and ` are not special); every quote form PowerShell accepts is doubled
const GRANTS = (sid) => [`*${sid}:(OI)(CI)F`, `*${SYSTEM_SID}:(OI)(CI)F`, `*${ADMINS_SID}:(OI)(CI)F`];
// -> lines (two variants, each named for its shell) or null off win32. `userSid` defaults to a placeholder the operator replaces (`whoami /user`).
export function aclRemediation(dir, { platform = process.platform, userSid = null, env = process.env } = {}) {
  if (platform !== 'win32') return null;
  const d = trimSlash(dir); const parent = win32.dirname(d); const ic = systemTools(env).icacls; const me = userSid || '<DOMAIN\\USER>'; const g = GRANTS(me);
  const bak = (sh) => (sh === 'cmd' ? '"%USERPROFILE%\\a2a-acl-backup.txt"' : '"$env:USERPROFILE\\a2a-acl-backup.txt"');
  const out = ['1. SAVE the current ACL first (undo = step 4):'];
  const cmdD = quoteCmd(d); const cmdP = quoteCmd(parent);
  if (cmdD && cmdP) out.push(`   cmd.exe:      "${ic}" ${cmdD} /save ${bak('cmd')} /t`);
  out.push(`   PowerShell:   & ${quotePs(ic)} ${quotePs(d)} /save ${bak('ps')} /t`);
  out.push('2. FIX (run ONE of these yourself; this removes ALL inherited access, so every other account, including the Codex sandbox account, loses READ as well as write; ownership and other explicit grants are NOT repaired: check `icacls` afterwards):');
  if (cmdD) out.push(`   cmd.exe:      "${ic}" ${cmdD} /inheritance:r /grant:r ${g.map((x) => `"${x}"`).join(' ')}`);
  else out.push('   cmd.exe:      (not offered: the path contains %, which cmd.exe cannot quote; use PowerShell)');
  out.push(`   PowerShell:   & ${quotePs(ic)} ${quotePs(d)} /inheritance:r /grant:r ${g.map(quotePs).join(' ')}`);
  out.push('3. VERIFY: `a2a-proactive.sh doctor-acl` must print "private state: ok".');
  out.push(`4. UNDO: ${cmdP ? `cmd.exe: "${ic}" ${cmdP} /restore ${bak('cmd')}   |   ` : ''}PowerShell: & ${quotePs(ic)} ${quotePs(parent)} /restore ${bak('ps')}`);
  out.push('Note: the hook scripts under .claude/hooks live inside the workspace and are not covered by this check (docs/TECH-DEBT.md).');
  return out;
}
// The current user's SID through the OS (win32), or null (the remediation then carries a placeholder). Absolute System32 path: Git Bash's own `whoami` does not understand /user.
export function currentUserSid(run = defaultRun, env = process.env) {
  try { const t = systemTools(env); const r = run(t.whoami, ['/user', '/fo', 'csv', '/nh'], {}, t.cwd); const m = /^"[^"]+","(S-1-[0-9-]+)"/.exec(String(r.stdout).trim()); return r.status === 0 && m ? m[1] : null; } catch { return null; }
}
