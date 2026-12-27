// a2a-cli.mjs - the `bin/a2a` front door: ONE argument-mapping table from the frozen M1 verbs to the existing CLIs (lib/*.mjs, hooks/*.sh).
// No logic beyond argument mapping: every verb's behaviour, output and exit code is the target's, passed through unchanged.
// Pure planning (planCommand) is separate from process spawning (runCli) so the verb table is testable without running anything.
//
// Front-door exit codes (everything else is the target's own exit code, passed through):
//   0 help printed (`a2a` / `a2a --help`; `a2a --project P` with NO verb is a usage error: 2, help on stderr)   2 usage: unknown verb/subcommand or bad front-door argument (nothing was run)
//   3 target unavailable: its script, the project's deployed hooks or bash cannot be found, or it could not be launched   128+signo target killed by a signal
// Dispatch is Node-only (no shell, no bash assumption). Hook verbs run `bash <hook>.sh`: on Windows that is Git Bash (A2A_BASH, then the
// standard Git for Windows locations, never the WSL launcher), exactly as the hooks themselves expect.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path, { dirname, join, resolve } from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '..');

// spec: kind 'node' (lib/<target>) | 'hook' (hooks dir/<target>, run with bash) | 'setup' (setup.sh <project>)
//       pre = argv prepended; proj 'flag' = --project <dir> appended unless given (target accepts it), 'env' = CLAUDE_PROJECT_DIR only
const N = (target, extra = {}) => ({ kind: 'node', target, proj: 'flag', ...extra });
const H = (target, extra = {}) => ({ kind: 'hook', target, proj: 'env', ...extra });
// [verb, subcommand-or-null, spec, usage]
export const TABLE = [
  ['install', null, { kind: 'setup', target: 'setup.sh', proj: 'positional' }, 'a2a install --project P [--dry-run] [--yes] [--interactive] [--serena-only] [--ticket T]'],
  ['whoami', null, H('a2a.sh', { pre: ['whoami'] }), 'a2a whoami'],
  ['verify', null, H('a2a.sh', { pre: ['verify'] }), 'a2a verify'],
  ['probe', null, H('a2a.sh', { pre: ['probe'] }), 'a2a probe [--peer P]'],
  ['doctor', null, N('a2a-doctor.mjs'), 'a2a doctor [--project P] [--json] [--messages N]   (exit 0 healthy, 4 degraded, 5 attention needed, 3 down)'],
  ...['create', 'attach', 'fork', 'show', 'list', 'release', 'revoke', 'root'].map((s) => ['identity', s, H('a2a-identity.sh', { pre: [s] }), `a2a identity ${s} [...]`]),
  ['pair', 'issue', H('a2a.sh', { pre: ['issue'] }), 'a2a pair issue [...]'],
  ['pair', 'redeem', H('a2a.sh', { pre: ['redeem'] }), 'a2a pair redeem <ticket>'],
  ['pair', 'revoke', H('a2a.sh', { pre: ['revoke'] }), 'a2a pair revoke <ticket>'],
  ['pair', 'list', H('a2a.sh', { pre: ['tickets'] }), 'a2a pair list'],
  ['peers', 'list', H('agent-registry.sh', { pre: ['list'] }), 'a2a peers list [status]'],
  ['peers', 'show', H('agent-registry.sh', { pre: ['get'] }), 'a2a peers show <npub|pubkey|name>'],
  ['authorize', null, H('a2a.sh', { pre: ['authorize'] }), 'a2a authorize <peer> <caps> [--note T]'],
  ['deny', null, H('a2a.sh', { pre: ['deny'] }), 'a2a deny <peer> [--note T]'],
  ...['start', 'stop', 'status', 'restart'].map((s) => ['daemon', s, H('a2a.sh', { pre: ['daemon', s] }), `a2a daemon ${s}`]),
  ['wake', 'enable', H('a2a-wake.sh', { pre: ['enable'] }), 'a2a wake enable --harness claude --workspace W [--peers a,b] [--no-services]'],
  ['wake', 'disable', H('a2a-wake.sh', { pre: ['disable'] }), 'a2a wake disable'],
  ['wake', 'status', H('a2a-wake.sh', { pre: ['status'] }), 'a2a wake status [--json]'],
  ['wake', 'allow-peer', H('a2a-wake.sh', { pre: ['allow-peer'] }), 'a2a wake allow-peer <peer> [--no-restart]'],
  ['wake', 'install-units', H('a2a-wake.sh', { pre: ['install-units'] }), 'a2a wake install-units'],
  ['session', 'register', H('a2a-bridge.sh', { pre: ['register'] }), 'a2a session register   (run inside the interactive session)'],
  ['session', 'unregister', H('a2a-bridge.sh', { pre: ['unregister'] }), 'a2a session unregister'],
  ['session', 'status', H('a2a-bridge.sh', { pre: ['status'] }), 'a2a session status'],
  ...['start', 'stop', 'status', 'prune-gone', 'install-unit'].map((s) => ['bridge', s, H('a2a-bridge.sh', { pre: [s] }), `a2a bridge ${s} [...]`]),
  ...['read', 'reply', 'ack'].map((v) => [v, null, N('a2a-session.mjs', { pre: [v], proj: 'env' }), `a2a ${v} <id>${v === 'reply' ? ' [--text-file F|-]' : ''}   (exit 0-6 as documented in a2a-session.mjs)`]),
  ['send', null, N('a2a-send.mjs'), 'a2a send --to P (--text S | --text-file F|-) [--thread T [--reply-to M] | --new-thread --topic X] [--cc ...]'],
  ...['list', 'show', 'gaps', 'pending', 'resend', 'release', 'peer', 'verify'].map((s) => ['thread', s, N('a2a-thread-cli.mjs', { pre: [s] }), `a2a thread ${s} [...]`]),
];
export const VERBS = [...new Set(TABLE.map((t) => t[0]))];
const subsOf = (verb) => TABLE.filter((t) => t[0] === verb && t[1]).map((t) => t[1]);

export function helpText() {
  const w = Math.max(...TABLE.map((t) => t[3].length));
  return ['usage: a2a [--project DIR] <verb> [args...]', '       a2a <verb> --help', '', ...TABLE.map((t) => '  ' + t[3].padEnd(w)), '',
    "Verbs map 1:1 onto the existing CLIs; exit codes are the target's. Front door: 0 help, 2 usage/unknown verb, 3 target unavailable; a signalled target exits 128+signo.",
    '--project goes BEFORE the verb (a2a --project DIR whoami); only `install` and the node verbs accept it after the verb. After `install --project` only setup.sh flags are accepted.',
    'Environment: A2A_HOOKS_DIR (dev/test: hooks dir; default <project>/.claude/hooks), A2A_BASH (bash for hook verbs; Windows: Git Bash), CLAUDE_PROJECT_DIR (default project).', ''].join('\n');
}

// Hooks come from A2A_HOOKS_DIR (dev/test override: the directory whose scripts run) or the TARGET PROJECT's deployed <project>/.claude/hooks.
// Never the clone's claude_conf/hooks: that is a source tree, and the hooks derive their sibling scripts, --hooks links and fallbacks from their own location.
// A2A_HOOKS_DIR, when SET, is authoritative: if it lacks a2a.sh that is an error (`{error}`), never a silent fallback to the project hooks.
export function resolveHooksDir(project, env = process.env, platform = process.platform, exists = existsSync) {
  const pth = platform === 'win32' ? path.win32 : path.posix;
  if (env.A2A_HOOKS_DIR) return exists(pth.join(env.A2A_HOOKS_DIR, 'a2a.sh')) ? env.A2A_HOOKS_DIR : { error: `A2A_HOOKS_DIR is set to '${env.A2A_HOOKS_DIR}' but it has no a2a.sh (unset it to use the project's deployed hooks)` };
  const d = pth.join(project, '.claude', 'hooks');
  return exists(pth.join(d, 'a2a.sh')) ? d : null;
}

// bash for hook verbs. Non-Windows: A2A_BASH or `bash`. Windows: ONLY an absolute Git Bash path (A2A_BASH, or a standard Git for Windows location);
// never a bare name (libuv would search the cwd then PATH, where System32\bash.exe is the WSL launcher) and never anything under %SystemRoot%. null = none.
export function resolveBash(env = process.env, platform = process.platform, exists = existsSync) {
  if (platform !== 'win32') return env.A2A_BASH || 'bash';
  const w = path.win32;
  const sysRoot = (env.SystemRoot || env.windir || 'C:\\Windows').toLowerCase().replace(/[\\/]+$/, '');
  // refused: relative/bare names, anything under %SystemRoot% (the WSL launcher), device paths (\\?\ and \\.\), WSL UNC shares, 8.3 short names (~N)
  const okBash = (p) => /^[a-z]:[\\/]|^\\\\/i.test(p) && w.isAbsolute(p) && !/^[\\/]{2}[?.][\\/]/.test(p) && !/^[\\/]{2}wsl(\$|\.localhost)[\\/]/i.test(p) && !/~\d/.test(p)
    && !(w.normalize(p).toLowerCase()).startsWith(sysRoot + '\\');
  if (env.A2A_BASH) return okBash(env.A2A_BASH) ? env.A2A_BASH : null;
  const bases = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && env.LOCALAPPDATA + '\\Programs'].filter(Boolean);
  for (const base of bases) for (const rel of ['Git\\bin\\bash.exe', 'Git\\usr\\bin\\bash.exe']) { const p = base + '\\' + rel; if (okBash(p) && exists(p)) return p; }
  return null;
}

const BASH_HINT = 'a2a: no usable bash for hook verbs (Windows needs Git Bash: install Git for Windows or set A2A_BASH to its absolute bash.exe; the WSL launcher under %SystemRoot% is refused)\n';
const projVal = (v) => (v === undefined || v === '' || v.startsWith('-') ? null : v);

// -> {code, out?, err?} (nothing to run) | {cmd, args, env} (run it). Pure apart from the injected env/platform/cwd/exists.
// Front-door options (--project) are read ONLY before the verb (`--` ends them); everything after the verb is the target's, passed through unchanged
// (an option VALUE such as `--note --project=/x` or `--text --project` is never reinterpreted). `install` alone takes --project right after the verb.
export function planCommand(argv, { env = process.env, platform = process.platform, cwd = process.cwd(), exists = existsSync } = {}) {
  const pth = platform === 'win32' ? path.win32 : path.posix;
  const bad = (m) => ({ code: 2, err: `a2a: ${m}\n` });
  let project; let i = 0;
  const takeProject = (list, k) => {   // -> number of args consumed | error object
    const x = list[k];
    const v = projVal(x === '--project' ? list[k + 1] : x.slice(10));
    if (project !== undefined) return bad('--project given twice');
    if (v === null) return bad('--project needs a directory');
    project = v; return x === '--project' ? 2 : 1;
  };
  for (; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--') { i++; break; }
    if (x === '--project' || x.startsWith('--project=')) { const r = takeProject(argv, i); if (typeof r !== 'number') return r; i += r - 1; continue; }
    break;
  }
  const rest = argv.slice(i);
  if (!rest.length && project !== undefined) return { code: 2, err: `a2a: --project needs a verb\n${helpText()}` };
  if (!rest.length || rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help') return { code: 0, out: helpText() };
  const verb = rest[0];
  if (!VERBS.includes(verb)) return bad(`unknown verb '${verb}' (try: a2a --help)`);
  let entry; let args;
  const subs = subsOf(verb);
  if (subs.length) {
    const sub = rest[1];
    if (sub === undefined) return bad(`${verb}: missing subcommand (${subs.join('|')})`);
    if (sub === '--help' || sub === '-h') return { code: 0, out: TABLE.filter((t) => t[0] === verb).map((t) => t[3]).join('\n') + '\n' };
    entry = TABLE.find((t) => t[0] === verb && t[1] === sub);
    if (!entry) return bad(`${verb}: unknown subcommand '${sub}' (${subs.join('|')})`);
    args = rest.slice(2);
  } else { entry = TABLE.find((t) => t[0] === verb); args = rest.slice(1); }
  if (args[0] === '--help' || args[0] === '-h') return { code: 0, out: entry[3] + '\n' };
  const spec = entry[2];
  if (spec.kind === 'hook') {   // a post-verb --project would not select the hooks/project the front door resolved: refuse rather than guess
    const bp = args.find((a) => a === '--project' || a.startsWith('--project='));
    if (bp) return bad(`${verb}: put --project BEFORE the verb (a2a --project DIR ${verb} ...); a post-verb --project is not accepted for this verb`);
  }
  if (spec.kind === 'setup') {   // install must name its target explicitly: never the session's project or the cwd by default
    if (args[0] === '--project' || (args[0] || '').startsWith('--project=')) { const r = takeProject(args, 0); if (typeof r !== 'number') return r; args = args.slice(r); }
    if (project === undefined) return bad('install requires an explicit --project DIR');
    // setup.sh takes its LAST bare argument as the target: only its own flags may follow (a repeated --project or a stray path would retarget the install)
    const known = new Set(['--dry-run', '--yes', '-y', '--non-interactive', '--interactive', '--serena-only']);
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (known.has(a) || a.startsWith('--ticket=')) continue;
      if (a === '--ticket' && args[k + 1] !== undefined) { k++; continue; }
      return bad(`install: unexpected argument '${a}' (only --dry-run --yes --non-interactive --interactive --serena-only --ticket T; the target is the one --project)`);
    }
  }
  const proj = pth.resolve(cwd, project || env.CLAUDE_PROJECT_DIR || cwd);
  const penv = { ...env, CLAUDE_PROJECT_DIR: proj };
  const fwd = (p) => (platform === 'win32' ? p.replace(/\\/g, '/') : p);
  if (spec.kind === 'setup') {
    const sh = join(ROOT, 'setup.sh');
    if (!exists(sh)) return { code: 3, err: 'a2a install: setup.sh is not available here (run from a clone of the framework)\n' };
    const bash = resolveBash(env, platform, exists); if (!bash) return { code: 3, err: BASH_HINT };
    return { cmd: bash, args: [fwd(sh), proj, ...args], env: penv };
  }
  if (spec.kind === 'node') {
    const lib = join(ROOT, 'lib', spec.target);
    if (!exists(lib)) return { code: 3, err: `a2a: ${spec.target} not found under ${join(ROOT, 'lib')}\n` };
    // the injected --project goes BEFORE the caller's args, so a --project the caller gave the target itself still wins
    return { cmd: process.execPath, args: [lib, ...(spec.pre || []), ...(spec.proj === 'flag' ? ['--project', proj] : []), ...args], env: penv };
  }
  const hooks = resolveHooksDir(proj, env, platform, exists);
  if (hooks && hooks.error) return { code: 3, err: `a2a: ${hooks.error}\n` };
  if (!hooks) return { code: 3, err: `a2a: no deployed hooks for ${proj} (expected ${pth.join(proj, '.claude', 'hooks')}; run setup.sh for that project, or set A2A_HOOKS_DIR for development)\n` };
  const script = pth.join(hooks, spec.target);
  if (!exists(script)) return { code: 3, err: `a2a: ${spec.target} not found in ${hooks}\n` };
  const bash = resolveBash(env, platform, exists); if (!bash) return { code: 3, err: BASH_HINT };
  return { cmd: bash, args: [fwd(script), ...(spec.pre || []), ...args], env: penv };
}

export function runCli(argv, io = {}) {
  const plan = planCommand(argv, io.plan);
  if (plan.code !== undefined) { (plan.code === 0 ? process.stdout : process.stderr).write(plan.out || plan.err || ''); return Promise.resolve(plan.code); }
  return new Promise((res) => {
    let child; const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => [s, () => { try { child && child.kill(s); } catch { /* already gone */ } }]);
    const done = (c) => { for (const [s, h] of handlers) process.removeListener(s, h); res(c); };
    try { child = spawn(plan.cmd, plan.args, { stdio: 'inherit', env: plan.env, windowsHide: true }); } catch (e) { process.stderr.write(`a2a: cannot launch ${plan.cmd}: ${e.code || e.message}\n`); return res(3); }
    for (const [s, h] of handlers) process.on(s, h);
    child.on('error', (e) => { process.stderr.write(`a2a: cannot launch ${plan.cmd}: ${e.code || e.message}\n`); done(3); });
    // a target killed by a signal exits 128+signo (the shell convention), so a supervisor can tell it from an ordinary failure
    child.on('exit', (code, sig) => done(code !== null ? code : (sig ? 128 + (os.constants.signals[sig] || 1) : 3)));
  });
}
