import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// a2a-attention.mjs - the ONE parser of the attention threshold (visibility slice). Used by the doctor and `a2a-session pending`; the SessionStart hook runs the `count` entry point below
// (claude_conf/hooks/a2a-session-arm.sh): a positive decimal integer of at most 9 digits, anything else (unset, 0, negative, fractional, hex, Infinity, text) = the default.
export const DEFAULT_ATTENTION_AFTER_S = 3600;
export function attentionThresholdS(env = process.env) {
  const v = env && env.A2A_ATTENTION_ERROR_AFTER_SEC;
  return typeof v === 'string' && /^[1-9][0-9]{0,8}$/.test(v) ? Number(v) : DEFAULT_ATTENTION_AFTER_S;
}

// A ledger timestamp is a STRICT ISO-8601 UTC string the ledger itself writes (`2026-12-21T15:28:10.515Z`) within a sane range (2000-01-01 .. now + 1 day). Anything else ("9999", "0",
// "2020", objects, numbers) is not a timestamp: the next candidate is used.
const TS_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$/;
const Y2000 = Date.parse('2000-01-01T00:00:00Z');
// round-trip: an impossible calendar date (2026-02-31) normalises to another day when parsed, so the re-rendered seconds-precision stamp differs from the input and it is rejected
export function validTimestamp(x, nowMs = Date.now()) { if (typeof x !== 'string' || !TS_RE.test(x)) return false; const t = Date.parse(x); return Number.isFinite(t) && t >= Y2000 && t <= nowMs + 86400000 && new Date(t).toISOString().slice(0, 19) === x.slice(0, 19); }
// The canonical record identity: a 64-hex id that equals the spool file name (`<id>.json`).
export const canonicalRecord = (rec, fileName) => !!rec && typeof rec === 'object' && typeof rec.id === 'string' && /^[0-9a-f]{64}$/.test(rec.id) && fileName === `${rec.id}.json`;
// The age basis of a recorded message: the first of stages[state], stages.dispatched, receivedAt that is a VALID timestamp; null if none (never an object, never throws).
// Shared by the doctor and `a2a-session pending` so they can never disagree about which records are aged.
export function attentionSince(rec, nowMs = Date.now()) {
  const st = rec && rec.stages && typeof rec.stages === 'object' && !Array.isArray(rec.stages) ? rec.stages : {};
  return [st[rec && rec.state], st.dispatched, rec && rec.receivedAt].find((x) => validTimestamp(x, nowMs)) || null;
}
export function attentionAgeS(rec, nowMs = Date.now()) { const t = attentionSince(rec, nowMs); return t ? Math.max(0, Math.floor((nowMs - Date.parse(t)) / 1000)) : 0; }

// ---- ONE definition of "unresolved recorded message", used by `pending`, the doctor and the SessionStart reminder ----
// A candidate is a canonical (64-hex id == file name), non-skeleton record that is `ambiguous`, `dispatched` or `started`; peer replies (ack only) are excluded unless asked for.
export function isUnresolvedCandidate(rec, fileName, { replies = false } = {}) {
  if (!canonicalRecord(rec, fileName) || typeof rec.state !== 'string' || rec.skeleton) return false;
  if (!['ambiguous', 'dispatched', 'started'].includes(rec.state)) return false;
  const v = rec.verdict; if (!replies && v && typeof v === 'object' && (v.noReply === true || v.kind === 'a2a.reply')) return false;
  return true;
}
export const isAged = (rec, thr, nowMs = Date.now()) => attentionAgeS(rec, nowMs) > thr;
// The reminder's count: aged unresolved candidates of one project, read one file at a time (no argument lists, no shell). -> integer; throws on an unreadable directory other than ENOENT.
export function countAged(project, thr = attentionThresholdS(process.env), nowMs = Date.now()) {
  let names; try { names = readdirSync(join(project, '.claude', 'agent', 'a2a', 'inbox')); } catch (e) { if (e && e.code === 'ENOENT') return 0; throw e; }
  let n = 0;
  for (const f of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(f)) continue;
    let text; try { text = readFileSync(join(project, '.claude', 'agent', 'a2a', 'inbox', f), 'utf-8'); } catch (e) { if (e && e.code === 'ENOENT') continue; throw e; }   // a file that vanished is benign; ANY other read error (EIO, EISDIR, EACCES) fails the WHOLE count closed (never a partial count)
    let rec; try { rec = JSON.parse(text); } catch { continue; }   // content that is not JSON is not a record (same as pending)
    if (isUnresolvedCandidate(rec, f) && isAged(rec, thr, nowMs)) n++;
  }
  return n;
}
// CLI (used by claude_conf/hooks/a2a-session-arm.sh):  node a2a-attention.mjs count --project DIR   ->  "<count> <thresholdS>"   (anything else on stdout = the caller stays silent)
// realpath BOTH sides (as lib/a2a-inbox.mjs does): a symlinked invocation must still run, not exit 0 silently
const isMain = () => { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain() && process.argv[2] === 'count') {
  const i = process.argv.indexOf('--project'); const project = i > 0 ? process.argv[i + 1] : '';
  if (!project) process.exit(2);
  try { const thr = attentionThresholdS(process.env); process.stdout.write(`${countAged(resolve(project), thr)} ${thr}\n`); } catch { process.exit(1); }
}
