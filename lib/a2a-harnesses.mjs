// a2a-harnesses.mjs — the ONE registry of wake harnesses: names, adapter classes, config validation, config key and
// contract capabilities. The worker (config validation, adapter construction, `check-harness`), a2a-wake.sh (`enable`)
// and the doctor/bridge naming all read it; add a harness here and nowhere else.
//
//   node a2a-harnesses.mjs list            one name per line (all harnesses)
//   node a2a-harnesses.mjs enableable      names `a2a-wake.sh enable` accepts, `|`-joined
//
// Behaviour is deliberately identical to the switch statements it replaced (config messages, which harness may be enabled
// by `a2a-wake.sh`, the interactive session needing no dedicated workspace).
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { ClaudeAdapter, validateConfig as vClaude } from './a2a-adapters/claude.mjs';
import { CodexAdapter, validateConfig as vCodex } from './a2a-adapters/codex.mjs';
import { SessionAdapter, validateConfig as vSession } from './a2a-adapters/session.mjs';
import { AcpAdapter, validateConfig as vAcp, preflight as pfAcp } from './a2a-adapters/acp.mjs';
import { CommandAdapter, validateConfig as vCommand, preflight as pfCommand } from './a2a-adapters/command.mjs';
import { OpencodeSessionAdapter, validateConfig as vOpencodeSession } from './a2a-adapters/opencode-session.mjs';
import { validateCapabilities, validateAdapter, legacyShim } from './a2a-adapter-contract.mjs';
import { markerFor } from './a2a-adapters/prompt.mjs';

// capabilities: what the harness does when a message arrives (contract section 4; values yes|queue_only|no).
const HEADLESS = Object.freeze({ wake_loaded: 'yes', wake_busy: 'no', wake_unloaded: 'yes', wake_app_closed: 'no' });
// ACP / command harnesses: headless like claude/codex (a fresh process per turn), class B (no interactive session to wake).
const SESSION = Object.freeze({ wake_loaded: 'yes', wake_busy: 'queue_only', wake_unloaded: 'no', wake_app_closed: 'no' });

export const HARNESSES = Object.freeze({
  claude: Object.freeze({
    name: 'claude', cfgKey: 'claude', interactive: false, enableable: true, capabilities: HEADLESS,
    validate: (c) => vClaude(c.claude),
    create: (cfg) => new ClaudeAdapter(cfg.claude, cfg.workspace),
  }),
  codex: Object.freeze({
    name: 'codex', cfgKey: 'codex', interactive: false, enableable: true, capabilities: HEADLESS,
    validate: (c) => vCodex(c.codex),
    create: (cfg) => new CodexAdapter(cfg.codex, cfg.workspace),
  }),
  session: Object.freeze({
    name: 'session', cfgKey: 'bridge', interactive: true, enableable: false, capabilities: SESSION,
    validate: (c) => vSession(c.bridge),
    create: (cfg, ctx) => new SessionAdapter(cfg.bridge, cfg.workspace, ctx),
  }),
  acp: Object.freeze({
    name: 'acp', cfgKey: 'acp', interactive: false, enableable: true, capabilities: HEADLESS,
    validate: (c) => vAcp(c.acp),
    preflight: (sub, ws) => pfAcp(sub, ws),   // host-side: executable resolves outside the workspace, no launcher behind a symlink, no approve-all env
    create: (cfg) => new AcpAdapter(cfg.acp, cfg.workspace),
  }),
  command: Object.freeze({
    name: 'command', cfgKey: 'command', interactive: false, enableable: true, capabilities: HEADLESS,
    validate: (c) => vCommand(c.command),
    preflight: (sub, ws) => pfCommand(sub, ws),
    create: (cfg) => new CommandAdapter(cfg.command, cfg.workspace),
  }),
  // interactive OpenCode session (class A: idle-gated pointer over prompt_async); registered by the BRIDGE (`a2a-wake.sh enable --harness opencode-session` hands over to `a2a-bridge.sh register --harness opencode`), so not enable-able here
  'opencode-session': Object.freeze({
    name: 'opencode-session', cfgKey: 'opencodeSession', interactive: true, enableable: false, capabilities: SESSION,
    validate: (c) => vOpencodeSession(c.opencodeSession),
    create: (cfg, ctx) => new OpencodeSessionAdapter(cfg.opencodeSession, cfg.workspace, ctx),
  }),
});

export const harnessNames = () => Object.keys(HARNESSES);
export const enableableNames = () => harnessNames().filter((n) => HARNESSES[n].enableable);
export const isHarness = (n) => typeof n === 'string' && Object.prototype.hasOwnProperty.call(HARNESSES, n);
export const harnessOf = (n) => (isHarness(n) ? HARNESSES[n] : null);
export const harnessNameError = () => { const q = harnessNames().map((n) => `"${n}"`); return `harness must be ${q.slice(0, -1).join(', ')} or ${q[q.length - 1]}`; };
// wake-config validation for the harness's own section ([] for an unknown name: the name error is reported by the caller)
export const validateHarnessConfig = (c) => (isHarness(c.harness) ? HARNESSES[c.harness].validate(c) : []);
// ONE harness's own sub-config on its own (a2a-wake.sh enable --harness-config, via the worker's check-harness verb); [] when valid
export const validateHarnessSub = (name, sub) => (isHarness(name) ? HARNESSES[name].validate({ [HARNESSES[name].cfgKey]: sub }) : ['unknown harness']);
// host-side preflight of a sub-config against a workspace; '' when none applies or it passes
export const preflightHarness = (name, sub, ws) => (isHarness(name) && HARNESSES[name].preflight ? (HARNESSES[name].preflight(sub, ws) || '') : '');
export const createAdapter = (cfg, ctx) => HARNESSES[cfg.harness].create(cfg, ctx);

// The adapter-contract view of a constructed legacy adapter (submit/status/reconcile/capabilities through `legacyShim`).
// The worker reports `capabilities` and `problems` (static conformance) in its status; dispatch still uses the adapter's own
// runTurn/reconcile because the ledger needs the answer text and the recovery rules the shim does not carry.
export function contractView(name, adapter, shimOpts = {}) {
  const h = harnessOf(name);
  const caps = h ? h.capabilities : null;
  let shim = null;
  const build = () => (shim ||= legacyShim(adapter, { markerFor, caps, ...shimOpts }));
  let problems = caps ? validateCapabilities(caps) : [`unknown harness ${String(name).slice(0, 40)}`];
  if (!problems.length) { try { problems = validateAdapter(build()); } catch (e) { problems = [`contract shim: ${String(e.message).slice(0, 120)}`]; } }
  return { capabilities: caps, problems, shim: build };
}

let main = false; try { main = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { /* not the entry module */ }
if (main) {
  const cmd = process.argv[2];
  if (cmd === 'list') { console.log(harnessNames().join('\n')); process.exit(0); }
  if (cmd === 'enableable') { console.log(enableableNames().join('|')); process.exit(0); }
  console.error('usage: a2a-harnesses.mjs list|enableable'); process.exit(64);
}
