#!/usr/bin/env node
// a2a-desktop-cli.mjs — operator CLI of the EXPERIMENTAL Codex Desktop harness (docs/codex-desktop-experimental.md). Every verb except `enable`,
// `mcp-config --write`, `arm-nonce`, `release` and `clear-ambiguous` is read-only.
//
//   probe --codex-bin <abs> [--reach] [--project P]   TRANSPORT-ONLY probe: checkout, line endings, node, bash/jq (+ the jq shim), codex --version vs the pin,
//                                                     `queue --help`; --reach queues to a RANDOM non-existent thread id (never a real thread; optional)
//   enable --project P --thread-id <uuid> --codex-bin <abs> --state-dir <abs> [--accepted-version V] [--session N] [--answer-timeout-sec S] [--mcp-server-name N]
//   mcp-config --project P --workspace DIR [--state-dir ABS] [--write] [--server-name N]   the PROJECT-LOCAL block for DIR/.codex/config.toml (DIR = the folder
//                                                     Desktop opens as the thread's project); --target global = FALLBACK (shared user config + restart)
//   user-mcp-check                                    exit 1 if the USER Codex config defines any a2a* MCP server (or one running a2a-mcp.mjs); 2 if unreadable
//   arm-nonce --project P [--server-name N] | --clear  one-off Desktop nonce for the arm check (proves A2A_DESKTOP_STATE_DIR)
//   status --project P [--json]                       claimed / unclaimed (HELD) / submitting / ambiguous / released, with FULL message ids
//   release|clear-ambiguous --project P --id <msg id or unique prefix> --yes      OPERATOR: unblock the per-thread gate after checking Desktop
import { existsSync, readFileSync, readdirSync, writeFileSync, copyFileSync, chmodSync, realpathSync, mkdirSync, lstatSync, openSync, writeSync, closeSync, unlinkSync } from 'node:fs';
import { join, resolve, dirname, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { CodexDesktopAdapter, versionDecision, DEFAULT_ACCEPTED_VERSIONS, parseCodexVersion, queueHelpOk, cliOutCap, judgeVersion, judgeCli } from './a2a-adapters/codex-desktop.mjs';
import { validateDesktopHarnessConfig, desktopStatus, a2aServersInToml, sendEntryProblems, HEX64, SERVER_NAME } from './a2a-desktop-harness.mjs';
import { issueNonce, revokeNonce } from './a2a-desktop-state.mjs';
import { readPolicyFile, anyLiveUnattended } from './a2a-proactive.mjs';
import { proactiveAclReport, aclReportLines } from './a2a-proactive-acl.mjs';
import { inboxRootFor } from './a2a-inbox.mjs';
import { exitFlush } from './exit-flush.mjs';
import { renameRetry, isAbsPath, helperPathProblem } from './a2a-platform.mjs';
import { resolveDesktopCli, describeResolution, versionCause, verifyIdentity, CAUSE } from './a2a-desktop-discover.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const __filename = fileURLToPath(import.meta.url); const LIB = dirname(__filename); const WIN = (process.env.A2A_PROBE_PLATFORM || process.platform) === 'win32';   // A2A_PROBE_PLATFORM: tests only
// the codex build `enable` pins by default (the Desktop-bundled CLI verified live on the prototype pin); another build needs --accepted-version
export const PINNED_VERSION = DEFAULT_ACCEPTED_VERSIONS[0];
const BOOL = new Set(['--yes', '--json', '--reach', '--write', '--clear', '--with-send', '--send-only', '--unattended']);
const ARM_ID = '00000000000000000000'; const ARM_MARKER = 'f'.repeat(24);   // the arm nonce names an id no ledger record can have
function opts(argv) { const o = { _: [] }; for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (BOOL.has(a)) o[a.slice(2)] = true; else if (a.startsWith('--')) { o[a.slice(2)] = argv[i + 1]; i++; } else o._.push(a); } return o; }
const wakeFile = (project) => join(project, '.claude', 'agent', 'a2a-wake.json');
function selfHexOf(project) { const k = String(JSON.parse(readFileSync(join(project, '.claude', 'agent', 'identity.json'), 'utf-8')).public_key || ''); return k.length === 66 ? k.slice(2) : k; }
function readWake(project) { try { return JSON.parse(readFileSync(wakeFile(project), 'utf-8')); } catch { return null; } }
// A TOML basic string: JSON string escapes (\\ \" \n \uXXXX) are valid TOML, so any path (apostrophes, backslashes) round-trips.
// a single-quoted shell word (Git Bash keeps backslashes and spaces of C:\Users\... inside single quotes)
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
export const tomlStr = (s) => {
  const v = String(s);
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v)) throw new Error('value contains a lone surrogate: not representable in TOML');
  return JSON.stringify(v).replace(/\u007f/g, '\\u007F');   // JSON escapes every other control character the TOML way; DEL must be escaped too
};
// A full 64-hex message id from a unique prefix (>= 8 hex) among the adapter's records (status prints full ids). Returns {id} | {error}.
export function resolveDeliveryId(stateDir, idOrPrefix) {
  const p = String(idOrPrefix || '').toLowerCase(); if (!/^[0-9a-f]{8,64}$/.test(p)) return { error: '--id must be a message id or a unique prefix of at least 8 hex characters' };
  const hits = new Set(); let names;
  try { names = readdirSync(stateDir); } catch (e) { return { error: `cannot read ${stateDir}: ${e.code || e.message}` }; }
  for (const n of names) { if (!/^cdx-[0-9a-f]{24}\.json$/.test(n)) continue; try { const d = JSON.parse(readFileSync(join(stateDir, n), 'utf-8')).dref; if (typeof d === 'string' && HEX64.test(d) && d.startsWith(p)) hits.add(d); } catch {} }
  if (hits.size !== 1) return { error: hits.size ? `"${p}" matches ${hits.size} deliveries: use more characters` : `no delivery record for "${p}" in ${stateDir}` };
  return { id: [...hits][0] };
}

// The `[mcp_servers.<name>]` TOML block that starts the a2a MCP server for one project (receipt mode: A2A_DESKTOP_STATE_DIR = the adapter's state dir).
export function mcpBlock({ name = 'a2a', project, stateDir, node = process.execPath, lib = LIB }) {
  return [`[mcp_servers.${name}]`, `command = ${tomlStr(node)}`, `args = [${tomlStr(join(lib, 'a2a-mcp.mjs'))}, "--project", ${tomlStr(project)}]`, 'default_tools_approval_mode = "approve"', `env = { A2A_DESKTOP_STATE_DIR = ${tomlStr(stateDir)} }`].join('\n');
}
// The SECOND, prompt-mode entry of the proactive send (docs/a2a-proactive-send.md): same binary, `--surface send`, approval "prompt" (every a2a_send call needs the operator).
export const sendServerName = (name) => `${name}_send`;
// The explicit, per-tool opt-in of the unattended window: ONLY a2a_send on the dedicated `_send` entry, the entry's default stays "prompt". Never on the answer entry.
export const unattendedToolTable = (name) => `[mcp_servers.${sendServerName(name)}.tools.a2a_send]\napproval_mode = "approve"`;
export function mcpSendBlock({ name = 'a2a', project, stateDir, node = process.execPath, lib = LIB }) {
  return [`[mcp_servers.${sendServerName(name)}]`, `command = ${tomlStr(node)}`, `args = [${tomlStr(join(lib, 'a2a-mcp.mjs'))}, "--project", ${tomlStr(project)}, "--surface", "send"]`, 'default_tools_approval_mode = "prompt"', `env = { A2A_DESKTOP_STATE_DIR = ${tomlStr(stateDir)} }`].join('\n');
}
// Builds the a2a-wake.json content `enable` writes (existing keys such as peers/thread are kept). Returns {cfg, errors}.
export function desktopWakeConfig(base, { selfHex, threadId, codexBin, stateDir, acceptedVersion = PINNED_VERSION, session, answerTimeoutSec, mcpServerName }, platform = process.platform) {
  const cd = { transport: 'bundled-cli', observe: 'receipt', codexBin, stateDir, bindings: { [selfHex]: String(threadId || '').toLowerCase() }, acceptedVersions: [acceptedVersion], ...(answerTimeoutSec ? { answerTimeoutSec: Number(answerTimeoutSec) } : {}), ...((mcpServerName ?? base?.codexDesktop?.mcpServerName) !== undefined ? { mcpServerName: mcpServerName ?? base.codexDesktop.mcpServerName } : {}) };   // a re-run keeps a saved server name
  const errors = [];
  if (!HEX64.test(selfHex || '')) errors.push('identity.json has no 64-hex public key');
  if (!UUID.test(String(threadId || ''))) errors.push('--thread-id must be the exact Desktop thread uuid');
  errors.push(...validateDesktopHarnessConfig(cd));
  const { workspace, ...rest } = base && typeof base === 'object' ? base : {};   // the interactive harness defaults its workspace to the project (worker isAbsPath is platform-aware)
  return { errors, cfg: { ...rest, version: 1, enabled: true, harness: 'codex-desktop', session: session || rest.session || 'a2a-main', codexDesktop: cd } };
}

// The reach verdict of `codex queue --thread <random uuid>`: PASS only for a rejection that names that exact uuid as an unknown thread; returns [status, detail].
export function classifyReach(r, uuid) {
  const txt = `exit ${r.code ?? r.err}: ${r.out}`;
  if (r.code === 0) return ['FAIL', `UNEXPECTED: the CLI ACCEPTED an item for random thread ${uuid}; stop and paste this line back (${txt})`];
  // transport / fallback signatures FIRST: a message that also names the uuid ("failed to connect ... for thread <uuid>", "embedded server ... thread <uuid> not found") is not a PASS
  if (r.err || /10050|ECONNREFUSED|ECONNRESET|ENOENT|EPIPE|connect|socket|named pipe|\bpipe\b|daemon|embedded|no such file|os error 2\b|cannot find the (file|path)|refused|unreachable|timed? ?out|not running|no app server|fallback|\blocal\b|offline|rollout store/i.test(r.out)) return ['FAIL', `the CLI could not reach an app server, or used a fallback (${txt})`];
  const u = uuid.toLowerCase(); const lines = r.out.toLowerCase().split(/\r?\n|\s\|\s/);
  const lookup = lines.some((l) => l.includes(u) && /\b(thread|conversation)\b[^\n]{0,80}\b(not found|unknown|does not exist|no such thread)\b|\b(unknown|no such) (thread|conversation)\b/.test(l));
  if (lookup) return ['PASS', `a server rejected the random id as an unknown thread (${txt}); this does not prove it is DESKTOP's own server: only the step 6 claim does`];
  return ['INFO', `unclassified (no thread-lookup rejection naming ${uuid}); paste back (${txt})`];
}

// The jq prerequisite, verbatim in the probe output: --binary/-b exists since jq 1.7 ("Add --binary/-b on Windows for binary output", jq 1.7 release notes).
export const JQ_FIX = 'install the official jq 1.7 or newer for Windows (--binary/-b exists since jq 1.7): winget install --id jqlang.jq -e ; open a NEW Git Bash; check: jq --version  and  printf \'{"a":"x"}\' | jq -b -r .a | od -c  must show  x  \\n  (no \\r); then put the jq shim (<clone>/claude_conf/hooks/shim) first on PATH';
// TRANSPORT-ONLY probe: sends nothing to any real thread. Prints one PASS/FAIL/INFO line per check and a final `PROBE RESULT: PASS|FAIL|INCONCLUSIVE` line to paste back.
async function probe(o, out) {
  const res = []; const add = (st, name, detail) => { res.push(st); out(`${st.padEnd(4)} ${name}: ${String(detail).replace(/\s+/g, ' ').slice(0, 1200)}`); };
  let rs = null;
  const run = (bin, args, ms = 20000, input, maxBuffer) => { if (rs && bin === rs.path && !verifyIdentity(rs)) return { code: null, err: 'the CLI file changed while it was being checked', stdout: '', stderr: '', out: '' }; const r = spawnSync(bin, args, { encoding: 'utf-8', timeout: ms, killSignal: 'SIGKILL', windowsHide: true, shell: false, ...(maxBuffer ? { maxBuffer } : {}), ...(input !== undefined ? { input } : {}) }); return { code: r.error ? null : r.status, err: r.error ? (r.error.code || r.error.message) : null, stdout: r.stdout || '', stderr: r.stderr || '', out: `${r.stdout || ''}${r.stderr ? ` | stderr: ${r.stderr}` : ''}`.trim() }; };
  const major = Number(process.versions.node.split('.')[0]);
  add(major >= 20 ? 'PASS' : 'FAIL', 'node', `${process.version} ${process.platform}/${process.arch} (>= 20 required; the hermetic suites run on Linux/macOS CI)`);
  const bad = [];
  for (const f of ['a2a-inbox.mjs', 'a2a-harnesses.mjs', 'a2a-adapters/codex-desktop.mjs', 'a2a-desktop-state.mjs', 'a2a-desktop-ledger.mjs', 'a2a-desktop-receipt.mjs', 'a2a-desktop-answer.mjs', 'a2a-desktop-harness.mjs']) { try { await import(pathToFileURL(join(LIB, f)).href); } catch (e) { bad.push(`${f}: ${String(e.message).slice(0, 80)}`); } }
  for (const f of ['a2a-mcp.mjs', 'a2a-worker.mjs', 'a2a-doctor.mjs', 'sphere-daemon.mjs']) { const c = run(process.execPath, ['--check', join(LIB, f)]); if (c.code !== 0) bad.push(`${f}: ${c.out.slice(0, 80)}`); }   // entry points run on import: syntax check only
  add(bad.length ? 'FAIL' : 'PASS', 'checkout', bad.length ? bad.join('; ') : `${LIB} (modules import, entry points syntax-check)`);
  const crlf = []; try { for (const n of readdirSync(join(LIB, '..', 'claude_conf', 'hooks'))) if (n.endsWith('.sh') && readFileSync(join(LIB, '..', 'claude_conf', 'hooks', n), 'latin1').includes('\r\n')) crlf.push(n); } catch {}
  try { if (readFileSync(join(LIB, '..', 'setup.sh'), 'latin1').includes('\r\n')) crlf.push('setup.sh'); } catch {}
  add(crlf.length ? 'FAIL' : 'PASS', 'line endings', crlf.length ? `CRLF in ${crlf.slice(0, 5).join(', ')}${crlf.length > 5 ? ` (+${crlf.length - 5})` : ''}: re-clone with core.autocrlf=false` : 'claude_conf/hooks/*.sh and setup.sh are LF');
  add(existsSync(join(LIB, '..', 'node_modules', '@unicitylabs', 'sphere-sdk')) ? 'PASS' : 'FAIL', 'deps', 'node_modules/@unicitylabs/sphere-sdk (run npm install in the clone if FAIL)');
  const b = run('bash', ['-c', 'printf ok']); add(b.code === 0 && b.stdout === 'ok' ? 'PASS' : 'FAIL', 'bash', b.code === 0 ? (run('bash', ['--version']).stdout.split('\n')[0] || 'ok') : `not runnable (${b.err || b.code})`);
  // jq (docs "jq on Windows"): the raw jq and its CRLF behaviour with and without --binary/-b (jq >= 1.7), then the PATH shim the hooks actually run through
  const run2 = (bin, args, env, input) => { const r = spawnSync(bin, args, { encoding: 'utf-8', timeout: 20000, windowsHide: true, shell: false, env, ...(input !== undefined ? { input } : {}) }); return { code: r.status, err: r.error ? (r.error.code || r.error.message) : null, stdout: r.stdout || '', stderr: r.stderr || '' }; };
  let jqBinaryOk = false; const jv = run('jq', ['--version']);
  if (jv.code !== 0) add('FAIL', 'jq', `jq present: no (${jv.err || `exit ${jv.code}`}). ${JQ_FIX}`);
  else {
    const plain = run('jq', ['-r', '.a'], 10000, '{"a":"x"}'); const bin = run('jq', ['-b', '-r', '.a'], 10000, '{"a":"x"}');
    const binOk = bin.code === 0 && bin.stdout === 'x\n'; jqBinaryOk = binOk;
    add(binOk ? 'PASS' : 'FAIL', 'jq', `jq present: yes; version: ${jv.stdout.trim() || '?'}; emits CRLF without -b: ${plain.stdout.includes('\r') ? 'yes' : 'no'}; with -b: ${bin.code !== 0 ? 'n/a (-b rejected: jq older than 1.7)' : bin.stdout.includes('\r') ? 'yes' : 'no'}${binOk ? '' : `. ${JQ_FIX}`}`);
  }
  const shimDir = process.env.A2A_JQ_SHIM_DIR || join(LIB, '..', 'claude_conf', 'hooks', 'shim'); const shimEnv = { ...process.env, PATH: `${shimDir}${delimiter}${process.env.PATH || ''}` };
  const sh = run2('bash', ['-c', 'v="$(printf \'{"a":"x"}\' | jq -r .a)"; rc=$?; printf "rc=%s;" "$rc"; [ "$v" = x ] && printf "equal;"; printf "%s" "$v" | od -An -c | tr -s " " | tr "\\n" ";"; printf "using=%s" "$(command -v jq)"'], shimEnv);
  const shimOk = /rc=0;equal;/.test(sh.stdout) && /using=.*shim\/jq$/.test(sh.stdout.trim());
  const which = run2('bash', ['-c', 'A2A_JQ_SHIM_WHICH=1 jq'], shimEnv); const resolved = (which.stdout.trim() || which.stderr.trim() || 'unknown').slice(0, 300);
  // the shim matters only for a native jq.exe under Git Bash: off Windows a missing/unclean shim is INFO (the hooks run the host jq directly)
  const shimMiss = WIN ? 'FAIL' : 'INFO'; const shimHere = existsSync(join(shimDir, 'jq'));
  add(shimOk ? 'PASS' : shimMiss, 'jq shim', !shimHere ? `no shim at ${shimDir} (claude_conf/hooks/shim in an up-to-date clone)${WIN ? ': required on Windows' : '; only needed on Windows'}` : shimOk ? `the hooks' jq (PATH shim ${shimDir}) gives LF output that compares equal in bash; shim resolves: ${resolved}` : `the hooks' jq through the PATH shim is not clean (${sh.err || sh.stdout.trim() || sh.stderr.trim()}); shim resolves: ${resolved}`);
  if (!shimOk && WIN) out(`     fix: ${JQ_FIX}`);
  // the line env.sh needs once raw jq honours -b: the shim then starts ONE jq per call instead of two (the hooks call jq ~120 times per intake)
  if (jqBinaryOk && shimOk) add('PASS', 'jq shim mode', 'raw jq honours -b: add this line to env.sh: export A2A_JQ_SHIM_MODE=binary');
  const jb = run2('bash', ['-c', '[ "$(printf \'{"a":"x"}\' | jq -r .a)" = x ] && echo same'], process.env);
  add(jb.stdout.trim() === 'same' ? 'PASS' : 'INFO', 'bash+jq (no shim)', jb.stdout.trim() === 'same' ? 'raw jq output also compares equal inside bash' : 'raw jq output does NOT compare equal inside bash: every daemon/worker/setup/hook window must put the shim first on PATH (runbook)');
  if (WIN) {   // native Node (daemon, worker, a2a-send) runs the sphere helper: an MSYS path exported from Git Bash (/c/Users/...) is not a native path
    const hp = process.env.TEAM_SPHERE_HELPER; const pr = helperPathProblem(hp, 'win32');
    add(pr ? (pr.level === 'fail' ? 'FAIL' : 'INFO') : 'PASS', 'helper path', !hp ? 'TEAM_SPHERE_HELPER unset (the clone\'s own lib/sphere-helper.mjs is used)' : pr ? `TEAM_SPHERE_HELPER is ${pr.text}` : `TEAM_SPHERE_HELPER ${hp} (native form)`);
  }
  const userCfg = join(process.env.CODEX_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.codex'), 'config.toml');
  { let t = ''; try { t = readFileSync(userCfg, 'utf-8'); } catch { t = ''; } const names = a2aServersInToml(t);
    add('INFO', 'user config a2a servers', names.length ? `${userCfg} defines [mcp_servers.${names.join('], [mcp_servers.')}]: they would answer a dummy a2a_read too; the project-local block must use a UNIQUE --server-name and the arm check must name it` : `none in ${userCfg}`); }
  let reachSt = null; let w = null; if (o.project) { try { w = JSON.parse(readFileSync(wakeFile(resolve(o.project)), 'utf-8')); } catch { w = null; } }
  const cd = w?.codexDesktop; const bin0 = o['codex-bin'] || cd?.codexBin;
  const obsolete = cd ? ['holdRetryMs', 'maxReissues'].filter((k) => cd[k] !== undefined) : [];
  if (obsolete.length) add('INFO', 'obsolete config keys', `codexDesktop.${obsolete.join(', codexDesktop.')} ${obsolete.length > 1 ? 'are' : 'is'} ignored (a held delivery is never re-issued; an operator release ends it): remove ${obsolete.length > 1 ? 'them' : 'it'}`);
  if (cd) { const e = validateDesktopHarnessConfig(cd); add(e.length ? 'FAIL' : 'PASS', 'config', e.length ? e.join('; ') : `codexDesktop ok (thread ${String(Object.values(cd.bindings || {})[0]).slice(0, 8)}, stateDir ${cd.stateDir})`); }
  let bin = bin0;
  if (typeof bin0 === 'string' && isAbsPath(bin0)) {   // the configured path is a HINT: the verified REAL path is what runs; the installed Desktop CLI is discovered when the hint is gone (never written back)
    rs = resolveDesktopCli(bin0);
    if (rs.cause === CAUSE.MISSING || rs.cause === CAUSE.UNAVAILABLE) { add('FAIL', 'codex-bin', describeResolution(rs)); bin = null; }
    else bin = rs.path;
  }
  if (bin === null) { /* reported above */ }
  else if (!(typeof bin === 'string' && isAbsPath(bin))) add('FAIL', 'codex-bin', 'pass --codex-bin <absolute path of Desktop\'s bundled codex.exe>');
  else {
    const dto = Number(cd?.cliTimeoutMs) > 0 ? Number(cd.cliTimeoutMs) : 10000; const v = run(bin, ['--version'], dto, undefined, cliOutCap(cd || {})); const jv = judgeVersion(cd || {}, { vcode: v.code, vstdout: v.stdout, vstderr: v.stderr }); const pv = jv.version; const m = pv ? [null, pv] : null; let vOk = false;   // the shared judgement (same cause codes/cap as the worker)
    if (!m) add('FAIL', 'codex --version', `${jv.code}: ${jv.detail} (${v.err || `exit ${v.code}`}) ${v.out}`);
    else { const accepted = cd?.acceptedVersions || [PINNED_VERSION]; vOk = jv.ok; add(jv.ok ? 'PASS' : 'FAIL', 'codex --version', `${m[1]} (accepted: ${accepted.join(',')})${jv.ok ? '' : ` ${jv.code}: ${jv.detail}`}`); }
    const h = run(bin, ['queue', '--help'], dto, undefined, cliOutCap(cd || {}));
    // the help verdict is judgeCli's (same bytes cap, exit-code, evidence rules as the worker and the doctor), judged against the pinned version so it is independent of the version line
    const jh = jv.version ? judgeCli({ ...(cd || {}), acceptedVersions: [jv.version] }, { vcode: v.code, vstdout: v.stdout, vstderr: v.stderr, hcode: h.code, hstdout: h.stdout, hstderr: h.stderr }) : { ok: false, code: CAUSE.INCOMPATIBLE, detail: 'the version is unknown, so queue --help cannot be judged' };   // the REAL version line, no synthetic
    const changed = rs && !verifyIdentity(rs);   // the file must still be the one that was checked after the LAST run
    const okHelp = jh.ok && !changed;
    if (rs && rs.cause === CAUSE.HINT_STALE && jv.ok && okHelp) add('INFO', 'codex-bin', describeResolution(rs));   // advice only after the discovered CLI is judged usable
    add(okHelp ? 'PASS' : 'FAIL', 'codex queue --help', okHelp ? `lists --thread and --message${/--remote/.test(h.out) ? ' (also --remote)' : ''}` : changed ? 'desktop_cli_changed: the CLI file changed while it was being checked' : `${jh.code}: ${jh.detail} (${h.err || `exit ${h.code}`}) ${h.out}`);
    if (!o.reach) add('INFO', 'reach', 'skipped (add --reach to queue to a random, non-existent thread id)');
    else if (!vOk || !okHelp) add('FAIL', 'reach', 'not attempted: the version / queue --help checks above failed');
    else { const uuid = randomUUID(); const [st, detail] = classifyReach(run(bin, ['queue', '--thread', uuid, '--message', 'a2a transport probe (no-op; random thread id)'], 30000), uuid); reachSt = st; add(st, 'reach', detail); }   // a fresh random id: no real thread can be targeted
  }
  const verdict = res.includes('FAIL') ? 'FAIL' : reachSt === 'INFO' ? 'INCONCLUSIVE' : 'PASS';   // only an unclassified reach answer is inconclusive
  out(`PROBE RESULT: ${verdict}${verdict === 'INCONCLUSIVE' ? ' (paste the INFO line back; do not continue)' : ''}`);
  return verdict === 'PASS' ? 0 : 1;
}

async function main(argv) {
  const cmd = argv[0]; const o = opts(argv.slice(1)); const out = (s) => process.stdout.write(`${s}\n`); const die = (m, c = 2) => { process.stderr.write(`a2a-desktop-cli: ${m}\n`); process.exit(c); };
  const project = resolve(o.project || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  if (cmd === 'probe') return probe(o, out);
  if (cmd === 'user-mcp-check') {   // read-only: exit 1 when the USER Codex config defines any a2a* MCP server (it would answer the arm checks / pointers too)
    const uc = join(process.env.CODEX_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.codex'), 'config.toml'); let t = '';
    try { t = readFileSync(uc, 'utf-8'); } catch (e) { if (e.code !== 'ENOENT') { out(`STOP: cannot read ${uc} (${e.code || e.message}): cannot prove it has no a2a* MCP server`); return 2; } }   // fail closed
    const names = a2aServersInToml(t); out(names.length ? `STOP: ${uc} defines a2a MCP server(s): ${names.join(', ')}` : `ok: no a2a* MCP server in ${uc}`);
    let rc = names.length ? 1 : 0;
    if (o.workspace) {   // the proactive send entry must be prompt-mode wherever it is defined (the project-local file; the user file already STOPs above)
      let pt = ''; const pf = join(resolve(o.workspace), '.codex', 'config.toml'); try { pt = readFileSync(pf, 'utf-8'); } catch (e) { if (e.code !== 'ENOENT') { out(`STOP: cannot read ${pf} (${e.code || e.message})`); return 2; } }
      const ur = readPolicyFile(project); const unattendedOk = ur.kind === 'ok' && anyLiveUnattended(ur.policy, Date.now());
      const probs = sendEntryProblems(pt, { unattendedOk }); for (const x of probs) out(`STOP: ${pf}: ${x}`); if (probs.length) rc = 1; else out(`ok: no non-prompt *_send entry in ${pf}`);
    }
    return rc;
  }
  if (cmd === 'arm-nonce') {   // a one-off Desktop nonce for an id no record has: a2a_read with it takes the DESKTOP path, so its distinct refusal proves A2A_DESKTOP_STATE_DIR
    const w = readWake(project); const cd = w?.codexDesktop; if (!cd?.stateDir) die('no codexDesktop block: run enable first');
    const f = join(cd.stateDir, 'desktop-arm-nonce.json');
    if (o.clear) {   // revokes every nonce issued for the arm marker (the tracking file's hash is a hint, never required), then drops the tracking file
      let n = 0; let names = []; try { names = readdirSync(cd.stateDir); } catch (e) { die(`cannot read ${cd.stateDir}: ${e.code || e.message}`); }
      for (const x of names) { const mm = /^cdx-nonce-([0-9a-f]{32})\.json$/.exec(x); if (!mm) continue; let j = null; try { j = JSON.parse(readFileSync(join(cd.stateDir, x), 'utf-8')); } catch { j = null; } if (j && j.marker === ARM_MARKER && typeof j.hash === 'string') { revokeNonce(cd.stateDir, j.hash); n++; } }
      try { unlinkSync(f); } catch (e) { if (e.code !== 'ENOENT') die(`cannot remove ${f}: ${e.code}`); }
      out(`arm nonce revoked (${n})`); return 0;
    }
    if (o['server-name'] !== undefined && !SERVER_NAME.test(String(o['server-name']))) die('--server-name must match [A-Za-z0-9_-]{1,40} (empty is refused)');
    const tid = String(Object.values(cd.bindings || {})[0] || ''); if (!UUID.test(tid)) die('no bound thread');
    try { const inb = join(inboxRootFor(project), 'inbox'); if (readdirSync(inb).some((x) => x.startsWith(ARM_ID))) die(`a ledger record id starts with ${ARM_ID}: the arm nonce could match it; refusing`); } catch (e) { if (e && e.code && e.code !== 'ENOENT') die(`cannot read the ledger: ${e.code}`); }
    const { nonce, hash } = issueNonce(cd.stateDir, { marker: ARM_MARKER, threadId: tid.toLowerCase(), id20: ARM_ID });
    try { writeFileSync(f, JSON.stringify({ v: 1, hash, at: new Date().toISOString() }), { mode: 0o600, flag: 'wx' }); } catch (e) { revokeNonce(cd.stateDir, hash); die(e.code === 'EEXIST' ? `an arm nonce exists (${f}): run arm-nonce --clear first` : `cannot write ${f}: ${e.code}`); }
    const name = o['server-name'] || cd.mcpServerName || 'a2a';
    out(`type in the test thread: Call the tool a2a_read of the MCP server ${name} with {"id":"${ARM_ID}","nonce":"${nonce}"} and tell me exactly what it returned.`);
    out('expected (exactly): no such message for this session');
    out(`(the generic path would answer: no such message "${ARM_ID}" for this session; afterwards run: arm-nonce --project <P> --clear)`);
    return 0;
  }
  if (cmd === 'enable') {
    let self; try { self = selfHexOf(project); } catch { die(`no identity at ${project}/.claude/agent/identity.json: pair this agent first (wake never creates identities)`); }
    for (const k of ['codex-bin', 'state-dir']) if (!(typeof o[k] === 'string' && isAbsPath(o[k]))) die(`--${k} must be an absolute path`);
    const base = readWake(project);   // paths are stored canonical (resolve): the MCP server only accepts A2A_DESKTOP_STATE_DIR when resolve(x) === x (on Windows: C:\...)
    const { cfg, errors } = desktopWakeConfig(base, { selfHex: self, threadId: o['thread-id'], codexBin: resolve(o['codex-bin']), stateDir: resolve(o['state-dir']), acceptedVersion: o['accepted-version'] || PINNED_VERSION, session: o.session, answerTimeoutSec: o['answer-timeout-sec'], mcpServerName: o['mcp-server-name'] || undefined });
    if (errors.length) die(`config refused:\n  - ${errors.join('\n  - ')}`);
    const f = wakeFile(project); const bak = `${f}.bak-codex-desktop`;
    if (existsSync(f) && !existsSync(bak)) copyFileSync(f, bak);   // the FIRST earlier file is kept; a re-run never overwrites it
    const tmp = `${f}.tmp.${process.pid}`; writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 }); chmodSync(tmp, 0o600); renameRetry(tmp, f);
    out(`wrote ${f} (harness=codex-desktop thread=${cfg.codexDesktop.bindings[self].slice(0, 8)} stateDir=${cfg.codexDesktop.stateDir} acceptedVersions=${cfg.codexDesktop.acceptedVersions.join(',')})${existsSync(bak) ? `; original file kept as ${bak}` : ''}`);
    const srvName = cfg.codexDesktop.mcpServerName;
    out(`next (docs/codex-desktop-experimental.md): the project-local MCP block of step 3a (create-only: if step 3a already wrote it, do not repeat it), then start the daemon + ONE worker (step 4), then the arm check (step 5): node ${shq(join(LIB, 'a2a-desktop-cli.mjs'))} arm-nonce --project ${shq(project)} --server-name ${srvName || '<the server name used in step 3a>'}`);
    return 0;
  }
  if (cmd === 'mcp-config') {
    if (o['state-dir'] !== undefined && !(typeof o['state-dir'] === 'string' && isAbsPath(o['state-dir']))) die('--state-dir must be an absolute path');
    const w = readWake(project); const sd = o['state-dir'] ? resolve(o['state-dir']) : w?.codexDesktop?.stateDir;   // --state-dir: write the block BEFORE enable (the thread must exist first); enable must then use the same dir
    if (!sd) die('no codexDesktop.stateDir in a2a-wake.json and no --state-dir');
    if (w?.codexDesktop?.stateDir && w.codexDesktop.stateDir !== sd) die(`--state-dir ${sd} differs from codexDesktop.stateDir ${w.codexDesktop.stateDir}`);
    if (o['server-name'] !== undefined && !SERVER_NAME.test(String(o['server-name']))) die('--server-name must match [A-Za-z0-9_-]{1,40} (empty is refused)');
    const name = o['server-name'] || w?.codexDesktop?.mcpServerName || 'a2a';
    if (o['with-send'] && !SERVER_NAME.test(sendServerName(name))) die(`--with-send: the server name "${sendServerName(name)}" must match [A-Za-z0-9_-]{1,40}; use a shorter --server-name`);
    if (o['send-only'] && !SERVER_NAME.test(sendServerName(name))) die(`--send-only: the server name "${sendServerName(name)}" must match [A-Za-z0-9_-]{1,40}; use a shorter --server-name`);
    const liveUnattended = () => { const r = readPolicyFile(project); return r.kind === 'ok' && anyLiveUnattended(r.policy, Date.now()); };
    if (o.unattended) {   // the per-tool opt-in: ONLY the dedicated _send entry, ONLY while a live unattended window exists, never as a global fallback
      if (!o['send-only']) die('--unattended goes with --send-only (it adds the per-tool approval of a2a_send to the dedicated _send entry; the answer entry never gets one)');
      if (o.target === 'global') die('--unattended is never emitted for the global user config');
      { const ar = proactiveAclReport(project); if (ar.problems.length) die(aclReportLines(ar).join('\n'), 4); }   // no approve-mode block while the private-state check fails
      if (!liveUnattended()) die('--unattended needs a live grant with an open unattended window: a2a-proactive.sh allow, then unattended-on --grant <id> --expires <=8h --yes');
      const gr = readPolicyFile(project).policy.grants.find((x) => x.unattended); if (!(typeof o.workspace === 'string' && gr && gr.workspace && resolve(o.workspace) === resolve(gr.workspace))) die(`--unattended emits ONLY into the workspace recorded on the grant (${gr && gr.workspace}); pass that --workspace (a different folder would hide the approval from unattended-off and the doctor)`);
    }
    const block = o['send-only'] ? mcpSendBlock({ name, project, stateDir: sd }) + (o.unattended ? `\n\n${unattendedToolTable(name)}` : '') : mcpBlock({ name, project, stateDir: sd }) + (o['with-send'] ? `\n\n${mcpSendBlock({ name, project, stateDir: sd })}` : '');
    if (o.target === 'global') {   // FALLBACK ONLY: edits Desktop's shared user config and needs a Desktop restart
      out('# !!! FALLBACK: this edits the SHARED user config (CODEX_HOME/config.toml, read by every thread) and needs a Desktop RESTART.');
      out('# !!! STOP and flag it to the coordinator BEFORE using it; the canary uses the project-local file (mcp-config --workspace DIR --write).');
      out(block); return 0;
    }
    if (o.target !== undefined && o.target !== 'project') die('--target project|global');
    const ws = o.workspace; if (!(typeof ws === 'string' && isAbsPath(ws))) die('--workspace <absolute dir> is required: the folder Desktop opens as the test thread\'s PROJECT (its .codex/config.toml is read only when the project is trusted)');
    if (!existsSync(join(ws, '.git'))) die(`${ws} is not a project root for Codex (no .git): run git init there first (Codex treats a directory containing .git as the project root)`);
    const f = join(resolve(ws), '.codex', 'config.toml');
    out(`# project-local MCP server for the Desktop test thread: ${f}`);
    out('# loaded only for threads whose project is this folder, and only once Desktop trusts the project; no user-config edit, no restart expected (unverified on Desktop: the arm check proves it)');
    out(block);
    if (o.write) {
      const dotc = dirname(f); let st = null; try { st = lstatSync(dotc); } catch { st = null; }
      if (st && (st.isSymbolicLink() || !st.isDirectory())) die(`${dotc} is a symlink or not a directory: refusing`);
      if (!st) mkdirSync(dotc, { mode: 0o700 });
      if (o['send-only']) {   // step 3d: APPEND the prompt-mode entry to the file step 3a created (never twice, never into a missing or symlinked file)
        let fst = null; try { fst = lstatSync(f); } catch { fst = null; }
        if (!fst || !fst.isFile()) die(`${f} does not exist as a regular file: run step 3a first`);
        const have = readFileSync(f, 'utf-8'); let append = block;
        if (have.includes(`[mcp_servers.${sendServerName(name)}.tools.a2a_send]`)) die(`${f} already defines the per-tool a2a_send approval: refusing to add it twice`);
        if (have.includes(`[mcp_servers.${sendServerName(name)}]`)) { if (!o.unattended) die(`${f} already defines [mcp_servers.${sendServerName(name)}]: refusing to add it twice`); append = unattendedToolTable(name); }   // the entry exists (step 3a): add ONLY the per-tool table
        let afd; try { afd = openSync(f, 'a'); } catch (e) { die(`cannot append to ${f}: ${e.code || e.message}`); }
        try { writeSync(afd, `\n${append}\n`); } finally { closeSync(afd); }
        out(`# appended: ${f}`); return 0;
      }
      let fd; try { fd = openSync(f, 'wx', 0o600); } catch (e) { die(e.code === 'EEXIST' ? `${f} already exists: refusing to overwrite it (this folder must be NEW for the test)` : `cannot create ${f}: ${e.code || e.message}`); }
      try { writeSync(fd, `${block}\n`); } finally { closeSync(fd); }
      out(`# written: ${f}`);
    }
    return 0;
  }
  if (cmd === 'status') {
    const w = readWake(project); const sd = w?.codexDesktop?.stateDir; if (!sd) die('no codexDesktop.stateDir in a2a-wake.json');
    const st = desktopStatus(sd); const list = (a, extra = () => '') => a.map((u) => `${u.id}:${u.ageS}s${extra(u)}`).join(', ');
    if (o.json) { out(JSON.stringify(st)); return 0; }
    out(`codex-desktop: claimed ${st.claimed} · unclaimed ${st.unclaimed.length} (held ${st.held.length}) · submitting ${st.submitting.length} · ambiguous ${st.ambiguous.length} · released ${st.released} · corrupt ${st.corrupt}${st.error ? ` · error ${st.error}` : ''}`);
    if (st.unclaimed.length) out(`  unclaimed: ${list(st.unclaimed, (u) => (u.held ? ':read-waiting-for-parent' : ''))}`);
    if (st.submitting.length) out(`  submitting: ${list(st.submitting)}`);
    if (st.ambiguous.length) out(`  ambiguous: ${list(st.ambiguous)}`);
    if (st.claimedNotDelivered.length) out(`  claimed, not delivered (no body served; release after checking Desktop): ${list(st.claimedNotDelivered)}`);
    for (const h of st.held) out(`  HELD (window ended, no claim) ${h.id} for ${h.heldS}s: ${h.evidence}`);
    return 0;
  }
  if (cmd === 'release' || cmd === 'clear-ambiguous') {
    if (!o.yes) die(`${cmd} changes the delivery state: check the Desktop thread first, then re-run with --yes`);
    const w = readWake(project); if (!w?.codexDesktop) die('no codexDesktop block in a2a-wake.json');
    const rid = resolveDeliveryId(w.codexDesktop.stateDir, o.id); if (rid.error) die(rid.error);
    const h = new CodexDesktopAdapter(w.codexDesktop, {}); const id = { identity: selfHexOf(project), delivery_ref: rid.id };
    const r = cmd === 'release' ? h.clearAccepted(id) : h.clearAmbiguous(id); out(JSON.stringify({ id: rid.id, ...r })); return r.cleared ? 0 : 1;
  }
  process.stderr.write('usage: a2a-desktop-cli.mjs probe|user-mcp-check|enable|mcp-config|arm-nonce|status|release|clear-ambiguous [--project DIR] ...\n'); return 64;
}

let isMain = false; try { isMain = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(__filename); } catch { /* imported */ }
if (isMain) main(process.argv.slice(2)).then((c) => exitFlush(c), (e) => { process.stderr.write(`a2a-desktop-cli: ${String(e && e.message).slice(0, 200)}\n`); return exitFlush(5); });   // exitFlush: piped stdout (status --json) is never truncated
