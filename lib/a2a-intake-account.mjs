// a2a-intake-account.mjs - intake accounting: a bounded private quarantine for input the daemon cannot admit, and a per-cycle counter status an operator can read.
// Spec: docs/a2a-time-and-accounting.md. Nothing here is ever an inbox record: a quarantined input never reaches a hook, the worker or a model.
//   <a2a>/intake/rejected/<sha256(type:id)[:32]>.json   create-once, 0600 in a 0700 directory, at most MAX_FILES, older than MAX_AGE_MS pruned
//   <a2a>/intake/status.json                            atomic replace after every poll/backfill cycle (counts of the last cycle + running totals)
// CLI: node lib/a2a-intake-account.mjs [status|rejected] [--project DIR]   (exit 0 ok/empty, 4 rejected or incomplete, 3 no cycle recorded)
import { mkdirSync, lstatSync, readdirSync, readFileSync, unlinkSync, openSync, writeSync, fsyncSync, closeSync, realpathSync, constants as FS } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { inboxRootFor, fsyncDir } from './a2a-inbox.mjs';
import { replaceJson } from './a2a-json-replace.mjs';

export const MAX_FILES = 200;
export const MAX_AGE_MS = 7 * 86400000;
export const EXCERPT_MAX = 80;
export const COUNT_FIELDS = Object.freeze(['received', 'valid', 'duplicate', 'rejected', 'delayed', 'incomplete']);
const dirOf = (project) => join(inboxRootFor(project), 'intake');
const token = (v, n) => String(v ?? '').replace(/[^A-Za-z0-9_.:-]/g, '?').slice(0, n);
// bounded, printable, single-line excerpt: control and bidi characters are replaced, never echoed
export const safeExcerpt = (v, n = EXCERPT_MAX) => String(v ?? '').slice(0, n * 2).replace(/[^\x20-\x7e]/g, '.').slice(0, n);

function privateDir(p) {
  try { mkdirSync(p, { recursive: true, mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const st = lstatSync(p);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`intake: ${p} is not a plain directory`);
  return p;
}

// quarantineInput(project, {id, type, reason, from?, body?}, {now}) -> { ok: true, isNew }; THROWS when the record could not be made durable (the caller must not advance its cursor)
export function quarantineInput(project, rec, { now = Date.now } = {}) {
  const dir = privateDir(join(privateDir(dirOf(project)), 'rejected'));
  const name = createHash('sha256').update(`${rec.type}:${rec.id}`).digest('hex').slice(0, 32);
  const body = JSON.stringify({ v: 1, at: new Date(now()).toISOString(), id: token(rec.id, 80), type: token(rec.type, 16), reason: token(rec.reason, 60), from: token(rec.from, 66), excerpt: safeExcerpt(rec.body) });
  let isNew = true;
  try {
    const fd = openSync(join(dir, `${name}.json`), FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
    try { writeSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
    fsyncDir(dir);
  } catch (e) { if (e.code !== 'EEXIST') throw e; isNew = false; }
  if (isNew) prune(dir, now());
  return { ok: true, isNew };
}
function prune(dir, t) {
  const ents = [];
  for (const f of readdirSync(dir)) { if (!f.endsWith('.json')) continue; try { ents.push({ f, m: lstatSync(join(dir, f)).mtimeMs }); } catch { /* raced away */ } }
  ents.sort((a, b) => a.m - b.m || (a.f < b.f ? -1 : 1));
  for (const [i, e] of ents.entries()) if (t - e.m > MAX_AGE_MS || ents.length - i > MAX_FILES) { try { unlinkSync(join(dir, e.f)); } catch { /* bounded again next time */ } }
}
export function listRejected(project) {
  const dir = join(dirOf(project), 'rejected'); const out = [];
  let names = []; try { names = readdirSync(dir); } catch { return out; }
  for (const f of names) { try { out.push(JSON.parse(readFileSync(join(dir, f), 'utf-8'))); } catch { out.push({ file: f, unreadable: true }); } }
  return out;
}

// recordCycle(project, counts, {complete, durable, kind}) -> the status written. `outcome` is `empty` ONLY for a complete, durable cycle in which nothing arrived and nothing was refused.
export function recordCycle(project, counts, { complete = true, durable = true, kind = 'poll', now = Date.now } = {}) {
  const c = {}; for (const k of COUNT_FIELDS) c[k] = Number.isSafeInteger(counts?.[k]) && counts[k] >= 0 ? counts[k] : 0;
  const outcome = !complete || !durable || c.incomplete > 0 ? 'incomplete' : c.rejected > 0 ? 'rejected' : c.received === 0 ? 'empty' : 'ok';
  const file = join(privateDir(dirOf(project)), 'status.json');
  const prev = readStatus(project);
  const totals = {}; for (const k of COUNT_FIELDS) totals[k] = Math.min(Number.MAX_SAFE_INTEGER, (prev?.totals?.[k] || 0) + c[k]);
  const st = { v: 1, at: new Date(now()).toISOString(), kind, outcome, complete: !!complete, durable: !!durable, last: c, totals, cycles: (prev?.cycles || 0) + 1 };
  replaceJson(file, st);
  return st;
}
export function readStatus(project) { try { const j = JSON.parse(readFileSync(join(dirOf(project), 'status.json'), 'utf-8')); return j && j.v === 1 ? j : null; } catch { return null; } }
export function formatStatus(st) {
  if (!st) return 'intake: no poll cycle recorded yet';
  const f = (o) => COUNT_FIELDS.map((k) => `${k}=${o[k]}`).join(' ');
  return `intake ${st.outcome} at ${st.at} (${st.kind}, complete=${st.complete} durable=${st.durable})\n  last:   ${f(st.last)}\n  totals: ${f(st.totals)} over ${st.cycles} cycle(s)`;
}

function isMain() { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } }
if (isMain()) {
  const a = process.argv.slice(2); const i = a.indexOf('--project'); const project = i >= 0 && a[i + 1] ? a[i + 1] : process.cwd();
  if (a[0] === 'rejected') { for (const r of listRejected(project)) console.log(JSON.stringify(r)); } else {
    const st = readStatus(project); console.log(formatStatus(st));
    process.exitCode = !st ? 3 : st.outcome === 'ok' || st.outcome === 'empty' ? 0 : 4;
  }
}
