// a2a-hook-env.mjs - how Node spawns OUR hook scripts: `bash -p` with an environment scrubbed of the variables that let a stale or foreign shell
// environment inject code before line 1 of a hook (see docs/a2a-hook-threat-model.md). The daemon is long-lived and inherits whatever
// environment the session that started it had; every inbound-triggered send runs through a hook it spawns.
//   HOOK_BASH_FLAGS  ['-p']: privileged mode makes bash ignore BASH_ENV/ENV, imported BASH_FUNC_* functions and SHELLOPTS/BASHOPTS/PS4
//                    (verified on bash 3.2 and 5.x, and Git Bash; effective when uid == euid, which is always the case here).
//   hookSpawnEnv(env, extra)  a copy of env without BASH_FUNC_*, BASH_ENV, ENV, SHELLOPTS, BASHOPTS, POSIXLY_CORRECT, CDPATH, GLOBIGNORE (names matched
//                    case-insensitively: Windows environments are case-insensitive), then `extra` applied on top.
// Not defended here (and not defendable from a script): PATH, NODE_OPTIONS. The hook environment stays trusted like the user's shell.
export const HOOK_BASH_FLAGS = Object.freeze(['-p']);
const DROP = new Set(['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'POSIXLY_CORRECT', 'CDPATH', 'GLOBIGNORE']);
export const isScrubbedName = (k) => { const u = String(k).toUpperCase(); return DROP.has(u) || u.startsWith('BASH_FUNC_'); };
export function hookSpawnEnv(env = process.env, extra = {}) {
  const out = {};
  for (const k of Object.keys(env)) if (!isScrubbedName(k)) out[k] = env[k];
  return { ...out, ...extra };
}
// argv for `bash`: the flags, then the script and its arguments.
export const hookBashArgs = (script, args = []) => [...HOOK_BASH_FLAGS, script, ...args];
