// a2a-binding.mjs — the ONE reader/validator of an identity profile's `binding.json` (design: docs/a2a-identity-model.md).
// Dependency-free on purpose (a2a-identity.mjs and a2a-bridge-lib.mjs both import it, and they import each other's neighbours).
//
// Every consumer (worker, daemon, bridge, session adapter, `a2a-session`, answer quarantine) gets its answer from `bindingOf` and nothing else, so a
// document that one of them accepts can never be one another calls corrupt. A binding is VALID only if it is a plain object with a 64-hex id, a known
// state, an integer epoch >= 1 and a usable native_ref. Anything else that exists on disk is `{corrupt: true, state: 'revoked'}`: it fails CLOSED for
// every gate, is held (never delivered, never acted on) and is NEVER a reason to move an answer aside (quarantine needs a verified, active binding).
import { readFileSync, lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Pattern for a 64-character lowercase hex string (a binding id).
export const HEX64 = /^[0-9a-f]{64}$/;
// The only valid binding lifecycle states; any other value makes a binding invalid.
export const STATES = ['active', 'released', 'revoked'];
// Pattern a binding native_ref (the harness session reference) must match: 1-200 safe characters.
export const NATIVE_REF = /^[A-Za-z0-9._:@-]{1,200}$/;
// Path of the binding.json of a state root (<root>/.claude/agent/binding.json).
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
// The fail-closed answer for an unreadable or invalid binding: revoked, so every gate holds instead of treating it as legacy/unrestricted.
export const CORRUPT = () => ({ corrupt: true, state: 'revoked' });

// No binding.json (a legacy project root) -> null; valid -> the binding; unreadable / invalid / incomplete -> { corrupt: true, state: 'revoked' }.
// Round 29 (item 3): "no binding.json" means lstat() fails with ENOENT and NOTHING else. Any other lstat result - a dangling symlink, EACCES, EIO, ELOOP,
// ENOTDIR - is a PRESENT-but-unreadable binding: corrupt (fails closed, held), never the legacy "unrestricted" answer (existsSync() answered false for those).
/** Reads a state root binding: null for a legacy root without binding.json, the binding when valid, and a corrupt/revoked marker for anything unreadable so it fails closed. */
export function bindingOf(stateRoot) {
  const f = bindingFileOf(stateRoot);
  try { lstatSync(f); } catch (e) { return e && e.code === 'ENOENT' ? null : CORRUPT(); }
  let b; try { b = JSON.parse(readFileSync(f, 'utf-8')); } catch { return CORRUPT(); }
  return bindingProblem(b) ? CORRUPT() : b;
}
// Is this a profile root (binding.json present in ANY form, readable or not)? The ONE existence check every caller uses (never existsSync on binding.json).
export const hasBinding = (stateRoot) => bindingOf(stateRoot) !== null;

// Round 30: WHY is this binding corrupt? -> null (absent or valid) | { path (absolute), cause }. cause: a node error code (EACCES / EIO / ELOOP / ENOTDIR / EISDIR ...),
// 'dangling_symlink' (binding.json is a symlink whose target does not exist), 'malformed' (not JSON) or 'invalid: <what is missing>'. Used only for messages
// (refusals, doctor): the decision itself is always bindingOf(). A dangling symlink ANYWHERE ELSE on the path (a symlinked parent) surfaces as its lstat code.
/** Explains why a state root binding.json is corrupt (errno code, dangling symlink, malformed or invalid) as { path, cause } for refusals and doctor output; decisions still use bindingOf. */
export function bindingDiagnosis(stateRoot) {
  const f = bindingFileOf(stateRoot); let st;
  try { st = lstatSync(f); } catch (e) { return e && e.code === 'ENOENT' ? null : { path: f, cause: (e && e.code) || 'EIO' }; }
  if (st.isSymbolicLink()) { try { statSync(f); } catch (e) { return { path: f, cause: e && e.code === 'ENOENT' ? 'dangling_symlink' : (e && e.code) || 'EIO' }; } }
  let b; try { b = JSON.parse(readFileSync(f, 'utf-8')); } catch (e) { return { path: f, cause: e instanceof SyntaxError ? 'malformed' : (e && e.code) || 'EIO' }; }
  const pr = bindingProblem(b); return pr ? { path: f, cause: `invalid: ${pr}` } : null;
}
// The operator-facing text for a `binding_corrupt` refusal (path relative to `project` when inside it).
export function bindingCorruptHint(project, stateRoot = project) {
  const d = bindingDiagnosis(stateRoot); if (!d) return null;
  const rel = d.path.startsWith(project + '/') ? d.path.slice(project.length + 1) : d.path;
  return `binding file ${rel} is unusable (cause: ${d.cause}). Repair or remove binding.json; if it is a dotfile-managed symlink make sure its target exists and is readable. (--operator does not repair a corrupt binding.)`;
}
