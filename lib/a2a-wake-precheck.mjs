#!/usr/bin/env node
// a2a-wake-precheck.mjs - the ONE place that decides whether a direct-DM consult.request from an authorized peer wakes the session (issue #140).
// classify-inbound.sh calls it once; it reads the registry, the wake config, the identity and the guard verdict ONCE each, every one as a single
// strict JSON snapshot (exactly one object; empty / directory / dangling symlink / several documents / duplicate keys = INDETERMINATE), and answers by
// exit code (stdout carries a one-line JSON reason for logs):
//   0  record-only   (definitely no wake: wake disabled, off-list sender, group message, consult-only sender, self ...)
//   10 wake          (queue it for the worker; the classifier still records the consult for the coordinator)
//   11 quarantine    (the content guard flagged it)
//   12 retry         (something needed was unreadable / ambiguous: infrastructure-transient, never a success, never a verdict)
// Order matters: the guard verdict first (a flag quarantines whatever the wake state), then every DEFINITE no-wake answer from the cheapest sources,
// and only then the sources whose failure would otherwise abort a message that could not wake anyway (identity, guard availability).
// Peer text is never an input here (only the sender key, the message id and type, and the guard's own output).
import { readFileSync, lstatSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strictParse } from './a2a-thread.mjs';

export const EXIT = { RECORD_ONLY: 0, WAKE: 10, QUARANTINE: 11, RETRY: 12 };
const HEX64 = /^[0-9a-f]{64}$/;
const MAX = 32 * 1024 * 1024;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// -> { absent: true } | { value } ; throws on anything indeterminate
function snapshot(path) {
  let l; try { l = lstatSync(path); } catch (e) { if (e.code === 'ENOENT') return { absent: true }; throw e; }
  void l; const st = statSync(path);               // follows a symlink: a dangling one throws
  if (!st.isFile()) throw new Error('not a regular file');
  const p = strictParse(readFileSync(path, 'utf-8'), MAX);
  if (!p.ok || !isObj(p.value)) throw new Error('not exactly one JSON object');
  return { value: p.value };
}

export function precheck({ project, verb, from, msgid, type, guardPresent, guardRc, guardText, env = process.env }) {
  const done = (code, reason) => ({ code, reason });
  // 1. the guard verdict: exactly one strict object with a decision of pass (exit 0) or quarantine
  let guardOk = false;
  if (guardPresent) {
    const g = strictParse(String(guardText ?? ''), MAX);
    if (!g.ok || !isObj(g.value) || typeof g.value.decision !== 'string') return done(EXIT.RETRY, 'guard_verdict_unusable');
    const unavailable = Array.isArray(g.value.reasons) && g.value.reasons.includes('guard-config-unreadable');
    if (g.value.decision === 'quarantine') return unavailable ? done(EXIT.RETRY, 'guard_unavailable') : done(EXIT.QUARANTINE, 'guard_flagged');
    if (g.value.decision !== 'pass' || guardRc !== 0) return done(EXIT.RETRY, 'guard_verdict_unusable');
    guardOk = true;
  }
  // 2. definite no-wake from the inputs
  if (verb !== 'consult.request' || type !== 'dm' || !HEX64.test(String(msgid)) || !HEX64.test(String(from))) return done(EXIT.RECORD_ONLY, 'not_a_direct_consult');
  try {
    // 3. the sender: authorized, holding BOTH consult and chat (one registry snapshot, case-insensitive key)
    const regPath = env.AGENT_REGISTRY_FILE || join(project, '.claude/agent/agent-registry.json');
    const reg = snapshot(regPath);
    if (reg.absent) return done(EXIT.RECORD_ONLY, 'no_registry');
    if (!isObj(reg.value.agents)) return done(EXIT.RETRY, 'registry_unusable');
    const keys = Object.keys(reg.value.agents).filter((k) => k.toLowerCase() === from);
    if (keys.length !== 1) return done(keys.length ? EXIT.RETRY : EXIT.RECORD_ONLY, keys.length ? 'registry_ambiguous' : 'sender_not_in_registry');
    const e = reg.value.agents[keys[0]];
    const caps = isObj(e) && e.status === 'authorized' && Array.isArray(e.capabilities) ? e.capabilities : null;
    if (!caps || !caps.includes('chat') || !caps.includes('consult')) return done(EXIT.RECORD_ONLY, 'missing_capability');
    // 4. wake: configured, enabled (boolean true), sender allowed by a well-formed allowlist
    const cfg = snapshot(join(project, '.claude/agent/a2a-wake.json'));
    if (cfg.absent || cfg.value.enabled !== true) return done(EXIT.RECORD_ONLY, 'wake_disabled');
    const peers = cfg.value.peers;
    if (peers !== undefined) {
      if (!Array.isArray(peers) || !peers.every((k) => typeof k === 'string' && HEX64.test(k))) return done(EXIT.RECORD_ONLY, 'peers_malformed');
      if (peers.length > 0 && !peers.includes(from)) return done(EXIT.RECORD_ONLY, 'sender_not_allowed');
    }
    // 5. only now the sources whose failure matters just for a message that WOULD wake: our own key, the guard's availability
    const idn = snapshot(join(project, '.claude/agent/identity.json'));
    if (!idn.absent) {
      let k = typeof idn.value.public_key === 'string' ? idn.value.public_key.toLowerCase() : '';
      if (k.length === 66) k = k.slice(2);
      if (!HEX64.test(k)) return done(EXIT.RETRY, 'identity_unusable');
      if (k === from) return done(EXIT.RECORD_ONLY, 'self');
    }
    if (!guardOk) return done(EXIT.RETRY, 'guard_missing');
    return done(EXIT.WAKE, 'wake');
  } catch (err) {
    return done(EXIT.RETRY, `unreadable:${String(err && err.message).slice(0, 60)}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const a = process.argv.slice(2); const o = {};
  for (let i = 0; i < a.length; i += 2) o[a[i].replace(/^--/, '')] = a[i + 1];
  let r;
  try {
    let guardText = '';
    if (o['guard-present'] === '1') guardText = readFileSync(o['guard-file'], 'utf-8');
    r = precheck({ project: resolve(o.project || '.'), verb: o.verb, from: String(o.from || '').toLowerCase(), msgid: o.msgid, type: o.type, guardPresent: o['guard-present'] === '1', guardRc: Number(o['guard-rc']), guardText });
  } catch (e) { r = { code: EXIT.RETRY, reason: `error:${String(e && e.message).slice(0, 60)}` }; }
  process.stdout.write(`${JSON.stringify(r)}\n`);
  process.exit(r.code);
}
