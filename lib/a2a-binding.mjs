// a2a-binding.mjs — the ONE reader/validator of an identity profile's `binding.json` (design: docs/a2a-identity-model.md).
// Dependency-free on purpose (a2a-identity.mjs and a2a-bridge-lib.mjs both import it, and they import each other's neighbours).
//
// Every consumer (worker, daemon, bridge, session adapter, `a2a-session`, answer quarantine) gets its answer from `bindingOf` and nothing else, so a
// document that one of them accepts can never be one another calls corrupt. A binding is VALID only if it is a plain object with a 64-hex id, a known
// state, an integer epoch >= 1 and a usable native_ref. Anything else that exists on disk is `{corrupt: true, state: 'revoked'}`: it fails CLOSED for
// every gate, is held (never delivered, never acted on) and is NEVER a reason to move an answer aside (quarantine needs a verified, active binding).
import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

export const HEX64 = /^[0-9a-f]{64}$/;
export const STATES = ['active', 'released', 'revoked'];
export const NATIVE_REF = /^[A-Za-z0-9._:@-]{1,200}$/;
export const bindingFileOf = (root) => join(root, '.claude', 'agent', 'binding.json');

// -> null when `b` is a complete binding, else a short reason it is not.
export function bindingProblem(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'not an object';
  if (typeof b.id !== 'string' || !HEX64.test(b.id)) return 'id is not 64 hex characters';
  if (!STATES.includes(b.state)) return 'unknown state';
  if (!Number.isInteger(b.epoch) || b.epoch < 1) return 'epoch is not a positive integer';
  if (typeof b.native_ref !== 'string' || !NATIVE_REF.test(b.native_ref)) return 'native_ref is missing or unusable';
  return null;
}
export const CORRUPT = () => ({ corrupt: true, state: 'revoked' });

// No binding.json (a legacy project root) -> null; valid -> the binding; unreadable / invalid / incomplete -> { corrupt: true, state: 'revoked' }.
// Round 29 (item 3): "no binding.json" means lstat() fails with ENOENT and NOTHING else. Any other lstat result - a dangling symlink, EACCES, EIO, ELOOP,
// ENOTDIR - is a PRESENT-but-unreadable binding: corrupt (fails closed, held), never the legacy "unrestricted" answer (existsSync() answered false for those).
export function bindingOf(stateRoot) {
  const f = bindingFileOf(stateRoot);
  try { lstatSync(f); } catch (e) { return e && e.code === 'ENOENT' ? null : CORRUPT(); }
  let b; try { b = JSON.parse(readFileSync(f, 'utf-8')); } catch { return CORRUPT(); }
  return bindingProblem(b) ? CORRUPT() : b;
}
// Is this a profile root (binding.json present in ANY form, readable or not)? The ONE existence check every caller uses (never existsSync on binding.json).
export const hasBinding = (stateRoot) => bindingOf(stateRoot) !== null;
