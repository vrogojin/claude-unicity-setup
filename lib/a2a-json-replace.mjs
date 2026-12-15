// a2a-json-replace.mjs — atomic, DURABLE replace of a small JSON config, shared by the bridge and the Codex registration (was in a2a-codex-register.mjs).
import { unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { writeFileDurable, fsyncDir } from './a2a-inbox.mjs';
import { renameRetry } from './a2a-platform.mjs';

// atomic, DURABLE replace of a small JSON config (0600): exclusive fsynced temporary, rename, directory fsync (the canonical primitives of lib/a2a-inbox.mjs).
// Throws only BEFORE the rename (nothing changed). Once renamed the new content is in place: a failing directory fsync is a durability warning
// ({ durable: false, warning }), never a thrown "write failed" for a write that happened. -> { durable, warning? }
export function replaceJson(file, obj, syncDir = fsyncDir) {
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileDurable(tmp, JSON.stringify(obj, null, 2), 0o600);
  try { renameRetry(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch { /* left for the operator */ } throw e; }
  try { syncDir(dirname(file)); } catch (e) { return { durable: false, warning: `directory fsync failed after the configuration was replaced (${e.code || e.message})` }; }
  return { durable: true };
}
