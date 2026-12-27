// a2a-desktop-bin.mjs — the explicit `codexDesktop.codexBin` rules + a READ-ONLY candidate listing (docs/codex-desktop-experimental.md, "Choosing codexBin").
//   binProblem      -> null | an actionable message: codexBin must be an absolute path of an existing regular file (no PATH search, no relative paths)
//   samePath        path equality for the platform (case-insensitive, slash-insensitive on win32)
//   parseVersion / queueHelp   bounded version parse; queue --help check
//   versionAdvice   the actionable text for a version that is not in codexDesktop.acceptedVersions
//   candidates      standard install locations that EXIST on this host; diagnostic only: never written to config, never used for dispatch
import { statSync, readdirSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { posix, win32 } from 'node:path';
import { isAbsPath } from './a2a-platform.mjs';

export function binProblem(bin, { platform = process.platform, stat = statSync } = {}) {
  if (typeof bin !== 'string' || !bin) return 'codexDesktop.codexBin is not set: set it to the absolute path of the codex binary (run `node lib/a2a-desktop-cli.mjs candidates` to see where this host keeps one)';
  if (!isAbsPath(bin, platform)) return `codexDesktop.codexBin must be an absolute path, got "${bin}" (no PATH search and no relative paths: run \`node lib/a2a-desktop-cli.mjs candidates\`, then set codexBin: "<absolute path>")`;
  if (platform === 'win32' && !/\.exe$/i.test(bin)) return `codexDesktop.codexBin "${bin}" must be the .exe itself on Windows (an extensionless path can run a sibling codex.exe instead): set codexBin: "<absolute path>\\codex.exe"`;
  let st; try { st = stat(bin); } catch (e) { return `codexDesktop.codexBin ${e.code === 'ENOENT' ? 'not found' : `cannot be read (${e.code || 'error'})`}: "${bin}". It moves on every Desktop/Codex upgrade: run \`node lib/a2a-desktop-cli.mjs candidates\`, then update codexBin: "<absolute path>" (and acceptedVersions), and restart the worker`; }
  return st.isFile() ? null : `codexDesktop.codexBin "${bin}" is not a file (a directory?): set it to the codex executable itself`;
}

export const samePath = (a, b, platform = process.platform) => typeof a === 'string' && typeof b === 'string'
  && (platform === 'win32' ? a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase() : a === b);

// the worker persists only ~120 chars of an error: the reason prefix has the found version, this text leads with the setting and the accepted list
export const versionAdvice = (found) => `add "${found}" to it in .claude/agent/a2a-wake.json if you verified this build (then restart the worker), else point codexBin at an accepted build`;

// THE version parser (adapter, `candidates --versions` and `probe` share it). No window: the child's stdout is capped at VERSION_OUTPUT_MAX UTF-8 BYTES by the
// callers (spawnSync maxBuffer / the adapter's output cap) and output at or over the cap is "too long or incomplete" -> null. Otherwise the WHOLE output is judged:
// the FIRST non-empty line must be exactly `codex[-cli] [version] <semver>` (prerelease allowed, e.g. `codex-cli 0.180.0-alpha.5.1`) and no other distinct
// version-like token may appear anywhere (banner, second version, trailing text -> null: unrecognised output, never a guess).
export const VERSION_OUTPUT_MAX = 16 * 1024;
export const VERSION_OUTPUT_PROBLEM = 'version output too long, incomplete or not exactly a `codex-cli X.Y.Z` first line with a single version';
const TOKEN_G = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g;
const VERSION_LINE = /^codex(?:-cli)?\s+(?:version\s+)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)$/;
export function parseVersion(text) {
  text = String(text || ''); if (Buffer.byteLength(text, 'utf8') >= VERSION_OUTPUT_MAX) return null;
  const first = text.split('\n').map((l) => l.trim()).find((l) => l);
  const m = first ? VERSION_LINE.exec(first) : null;
  return m && [...text.matchAll(TOKEN_G)].every((t) => t[0] === m[1]) ? m[1] : null;
}
// `codex queue --help` must list --thread and --message; --remote is optional (reported, never required: the adapter never passes it)
const opt = (name) => new RegExp(`(?:^|[^A-Za-z0-9_-])--${name}(?![A-Za-z0-9_-])`);   // the complete option name (--thread is not --thread-id)
// resume: the help lists --resume (codexDesktop.queueResume needs it; reported, never required otherwise)
export const queueHelp = (text) => ({ ok: opt('thread').test(text) && opt('message').test(text), remote: opt('remote').test(text), resume: opt('resume').test(text) });

// `<bin> --version`, bounded: SIGKILL at the timeout (a child ignoring SIGTERM cannot hang the diagnostic). -> { version|null, why }
// THE bounded child runner of every diagnostic (argv, no shell, byte cap via maxBuffer, SIGKILL at the timeout). -> { ok, stdout, out, why }; ok only for a clean exit 0
export function probeCli(bin, args, { timeoutMs = 10000, maxBytes = VERSION_OUTPUT_MAX } = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf-8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: maxBytes, windowsHide: true, shell: false });
  const stdout = String(r.stdout || '');
  return { ok: !r.error && r.status === 0 && !r.signal, stdout, out: `${stdout}${r.stderr ? ` | stderr: ${r.stderr}` : ''}`.trim(), why: r.error ? r.error.code : `exit ${r.status}` };   // a timeout (even with status 0 and partial output) is never ok
}
export function probeVersion(bin, { timeoutMs = 10000 } = {}) {
  const r = probeCli(bin, ['--version'], { timeoutMs });
  return { version: r.ok ? parseVersion(r.stdout) : null, text: r.stdout.slice(0, 200), why: r.why };
}

// Known locations only (read-only: readdir/stat). `env`/`fsx` are injectable for tests. Each hit: { path, source }.
export function candidates({ platform = process.platform, env = process.env, fsx = { stat: statSync, readdir: readdirSync, realpath: realpathSync } } = {}) {
  const P = platform === 'win32' ? win32 : posix; const join = P.join; const out = []; const isFile = (p) => { try { return fsx.stat(p).isFile(); } catch { return false; } };
  const ls = (d) => { try { return fsx.readdir(d); } catch { return []; } };
  const GUI = (p) => /[\\/]contents[\\/]macos[\\/]/.test(String(p).toLowerCase()); const real = (p) => { try { return fsx.realpath ? fsx.realpath(p) : p; } catch { return null; } };   // case-insensitive; an unresolvable path fails CLOSED   // a candidate that resolves INTO the app's GUI folder is never listed (or run)
  const add = (p, source) => { if (isAbsPath(p, platform) && !GUI(p) && isFile(p) && (() => { const rp = real(p); return rp !== null && !GUI(rp); })() && !out.some((o) => samePath(o.path, p, platform))) out.push({ path: p, source }); };
  const home = [env.HOME, env.USERPROFILE].find((h) => typeof h === 'string' && isAbsPath(h, platform)) || '';   // no absolute base: no per-user location (never a cwd-relative path)
  if (platform === 'win32') {
    const pf = isAbsPath(env.ProgramFiles, 'win32') ? env.ProgramFiles : 'C:\\Program Files'; const apps = join(pf, 'WindowsApps');
    for (const d of ls(apps).filter((n) => /^OpenAI\.Codex_/i.test(n))) for (const rel of [['app', 'resources', 'codex.exe'], ['resources', 'codex.exe'], ['codex.exe']]) add(join(apps, d, ...rel), 'Windows package (WindowsApps)');
    if (isAbsPath(env.LOCALAPPDATA, 'win32')) add(join(env.LOCALAPPDATA, 'Programs', 'codex', 'codex.exe'), 'per-user install');
  } else if (platform === 'darwin') {
    for (const app of ['/Applications/Codex.app', join(home, 'Applications', 'Codex.app')]) for (const rel of ['Contents/Resources/codex']) add(join(app, rel), 'macOS app bundle');
    for (const p of ['/opt/homebrew/bin/codex', '/usr/local/bin/codex']) add(p, 'Homebrew / npm global');
  } else {
    for (const p of ['/usr/local/bin/codex', '/usr/bin/codex', join(home, '.local', 'bin', 'codex'), join(home, '.npm-global', 'bin', 'codex')]) add(p, 'Linux install');
  }
  return out;
}
