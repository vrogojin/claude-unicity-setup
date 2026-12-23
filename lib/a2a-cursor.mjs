// a2a-cursor.mjs - where the daemon keeps its state and how it reads its durable poll cursor. Shared by sphere-daemon.mjs and the read-only status
// interface (a2a-intake-account.mjs) so both resolve the SAME file and recover the SAME generation. Depends only on a2a-time.mjs (no import cycle).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { parseTime, isoOf } from './a2a-time.mjs';

export function driveLetterNormalize(resolvedPath, platform = process.platform) {
  if (platform === 'win32') return resolvedPath.replace(/^[A-Za-z]:/, (m) => m.toLowerCase());
  return resolvedPath;
}
export function stateDirFor(projectDir) {
  const root = driveLetterNormalize(resolve(projectDir), process.platform);
  const key = createHash('sha1').update(root).digest('hex').slice(0, 12);
  return `/tmp/claude/${key}`;
}

// -> { value, source: 'current'|'prev'|'none', corrupt }.  `parse` returns a value or throws. A current file that is ABSENT is not
// corrupt; one that is present but unparsable is (and falls back to the previous generation when there is one).
export function readGenerational(path, parse) {
  let corrupt = false;
  for (const [file, source] of [[path, 'current'], [`${path}.prev`, 'prev']]) {
    let text;
    try { text = readFileSync(file, 'utf-8'); } catch { continue; }
    try { const value = parse(text); if (value !== undefined) return { value, source, corrupt }; } catch {}
    corrupt = true;
  }
  return { value: undefined, source: 'none', corrupt };
}

export function cursorFileFor(projectDir) {
  return `${stateDirFor(projectDir)}/poll-cursor.json`;
}

export const parseCursor = (t) => { const o = JSON.parse(t); const r = parseTime(o && o.since, 'unix_s'); if (!r.ok) throw new Error(`bad cursor: ${r.reason}`); return o.since; };   // seconds only: a milliseconds value is out of range, never accepted as year 58947

export function loadCursorDetailed(projectDir) {
  const g = readGenerational(cursorFileFor(projectDir), parseCursor);
  return { since: g.value === undefined ? null : g.value, corrupt: g.value === undefined && g.corrupt, source: g.source };
}

// the cursor as the daemon would resume from it: { since, iso, source } or null (absent or unusable). Read-only.
export function readCursor(project) {
  const g = loadCursorDetailed(project);
  if (g.since === null) return null;
  return { since: g.since, iso: isoOf(parseTime(g.since, 'unix_s').ms), source: g.source };
}
