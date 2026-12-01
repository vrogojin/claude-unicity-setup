// a2a-outbound-guard.mjs — the ONE outbound content-guard (sif) check every A2A sender uses.
//
// SHARED CONTRACT (every sender implements the same rule): a send is allowed ONLY IF the guard script, when it exists, exits 0 AND its
// whole stdout is exactly ONE line of JSON whose `.decision` is the string "pass". Anything else (non-zero exit, empty / multi-line /
// unparseable output, decision != pass, crash, timeout) blocks. If the guard script is MISSING the send is allowed only when sif is not
// both enabled and required (sif.enabled / sif.required in .claude/agent/config.json, overridden by SIF_ENABLED / SIF_REQUIRED, read the
// same way sif-guard.sh reads them). The body travels on STDIN, never argv.
//
// Text-carrying outbox kinds are screened; control kinds (thread-ctl: a2a.thread.sync|batch, receipts) carry ids and stage names only.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const GUARD_HELD_REASON = 'content_guard_quarantine';
export const GUARDED_OUTBOX_KINDS = new Set(['reply', 'reply_cc', 'thread-msg']);
const TRUE = /^(1|true|yes)$/i;

export function sifConfig(project) {
  let c = {}; try { c = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'config.json'), 'utf-8')).sif || {}; } catch { /* no config: sif off */ }
  const flag = (env, v) => (env !== undefined && env !== '' ? TRUE.test(env) : (v === true || TRUE.test(String(v ?? ''))));
  return { enabled: flag(process.env.SIF_ENABLED, c.enabled), required: flag(process.env.SIF_REQUIRED, c.required) };
}

// The peer-visible text of an outbox record (message text + thread topic). '' when it carries none.
export function outboundTextOf(o) {
  try { const e = JSON.parse(o.body); return [e?.thread?.topic, e?.text].filter((x) => typeof x === 'string' && x).join('\n'); } catch { return ''; }
}
export const isGuardedOutbox = (o) => GUARDED_OUTBOX_KINDS.has(o && o.kind);

// -> { allow: boolean, reason: string }. Synchronous (bounded by timeoutMs).
export function outboundGuardCheck({ project, hooksDir, to, text, timeoutMs = 15000 }) {
  hooksDir = hooksDir || join(project, '.claude', 'hooks');
  const g = join(hooksDir, 'sif-guard.sh');
  if (!existsSync(g)) {
    const c = sifConfig(project);
    return c.enabled && c.required ? { allow: false, reason: 'guard_missing_required' } : { allow: true, reason: 'guard_absent' };
  }
  const r = spawnSync('bash', [g, 'check', '--direction', 'outbound', '--principal', String(to), '--source', 'agent-comms'],
    { input: String(text ?? ''), encoding: 'utf-8', timeout: timeoutMs, maxBuffer: 1024 * 1024, env: { ...process.env, CLAUDE_PROJECT_DIR: project } });
  if (r.error) return { allow: false, reason: 'guard_error' };
  if (r.status !== 0) return { allow: false, reason: r.status === 10 ? 'quarantine' : 'guard_failed' };
  const out = String(r.stdout ?? '').replace(/\r?\n$/, '');
  if (!out || /[\r\n]/.test(out)) return { allow: false, reason: 'guard_output_not_one_line' };
  let j; try { j = JSON.parse(out); } catch { return { allow: false, reason: 'guard_output_unparseable' }; }
  return j && j.decision === 'pass' ? { allow: true, reason: 'pass' } : { allow: false, reason: 'quarantine' };
}

// Convenience for an outbox record: allowed unless it carries text that the guard blocks.
export function guardOutboxRecord({ project, hooksDir, o }) {
  if (!isGuardedOutbox(o)) return { allow: true, reason: 'not_text_kind' };
  const text = outboundTextOf(o);
  if (!text) return { allow: true, reason: 'no_text' };
  return outboundGuardCheck({ project, hooksDir, to: o.to, text });
}
