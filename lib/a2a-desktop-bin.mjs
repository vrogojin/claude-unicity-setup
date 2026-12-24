// a2a-desktop-bin.mjs — the explicit `codexDesktop.codexBin` rules + a READ-ONLY candidate listing (docs/codex-desktop-experimental.md, "Choosing codexBin").
//   binProblem      -> null | an actionable message: codexBin must be an absolute path of an existing regular file (no PATH search, no relative paths)
//   samePath        path equality for the platform (case-insensitive, slash-insensitive on win32)
//   versionAdvice   the actionable text for a version that is not in codexDesktop.acceptedVersions
//   candidates      standard install locations that EXIST on this host; diagnostic only: never written to config, never used for dispatch
import { statSync, readdirSync } from 'node:fs';
import { join as pjoin, win32 } from 'node:path';
import { isAbsPath } from './a2a-platform.mjs';

export function binProblem(bin, { platform = process.platform, stat = statSync } = {}) {
  if (typeof bin !== 'string' || !bin) return 'codexDesktop.codexBin is not set: set it to the absolute path of the codex binary (run `node lib/a2a-desktop-cli.mjs candidates` to see where this host keeps one)';
  if (!isAbsPath(bin, platform)) return `codexDesktop.codexBin must be an absolute path, got "${bin}" (no PATH search and no relative paths: run \`node lib/a2a-desktop-cli.mjs candidates\`, then set codexBin: "<absolute path>")`;
  let st; try { st = stat(bin); } catch (e) { return `codexDesktop.codexBin "${bin}" cannot be read (${e.code || 'error'}): it moves on every Desktop upgrade; run \`node lib/a2a-desktop-cli.mjs candidates\` and update codexBin: "<absolute path>"`; }
  return st.isFile() ? null : `codexDesktop.codexBin "${bin}" is not a file (a directory?): set it to the codex executable itself`;
}

export const samePath = (a, b, platform = process.platform) => typeof a === 'string' && typeof b === 'string'
  && (platform === 'win32' ? a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase() : a === b);

export const versionAdvice = (found, accepted) => `codex reports version ${found}, which is not in codexDesktop.acceptedVersions [${accepted.join(', ')}]: if you verified this build, add "${found}" to codexDesktop.acceptedVersions in .claude/agent/a2a-wake.json; otherwise point codexBin at an accepted build`;

// Known locations only (read-only: readdir/stat). `env`/`fsx` are injectable for tests. Each hit: { path, source }.
export function candidates({ platform = process.platform, env = process.env, fsx = { stat: statSync, readdir: readdirSync } } = {}) {
  const join = platform === 'win32' ? win32.join : pjoin; const out = []; const isFile = (p) => { try { return fsx.stat(p).isFile(); } catch { return false; } };
  const ls = (d) => { try { return fsx.readdir(d); } catch { return []; } };
  const add = (p, source) => { if (isFile(p) && !out.some((o) => samePath(o.path, p, platform))) out.push({ path: p, source }); };
  const home = env.HOME || env.USERPROFILE || '';
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files'; const apps = join(pf, 'WindowsApps');
    for (const d of ls(apps).filter((n) => /^OpenAI\.Codex_/i.test(n))) for (const rel of [['app', 'resources', 'codex.exe'], ['resources', 'codex.exe'], ['codex.exe']]) add(join(apps, d, ...rel), 'Windows package (WindowsApps)');
    if (env.LOCALAPPDATA) add(join(env.LOCALAPPDATA, 'Programs', 'codex', 'codex.exe'), 'per-user install');
  } else if (platform === 'darwin') {
    for (const app of ['/Applications/Codex.app', join(home, 'Applications', 'Codex.app')]) for (const rel of ['Contents/Resources/codex', 'Contents/MacOS/codex']) add(join(app, rel), 'macOS app bundle');
    for (const p of ['/opt/homebrew/bin/codex', '/usr/local/bin/codex']) add(p, 'Homebrew / npm global');
  } else {
    for (const p of ['/usr/local/bin/codex', '/usr/bin/codex', join(home, '.local', 'bin', 'codex'), join(home, '.npm-global', 'bin', 'codex')]) add(p, 'Linux install');
  }
  return out;
}
