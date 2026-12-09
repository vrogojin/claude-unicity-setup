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
import { validateCapabilities, validateAdapter, legacyShim } from './a2a-adapter-contract.mjs';
import { markerFor } from './a2a-adapters/prompt.mjs';

// capabilities: what the harness does when a message arrives (contract section 4; values yes|queue_only|no).
const HEADLESS = Object.freeze({ wake_loaded: 'yes', wake_busy: 'no', wake_unloaded: 'yes', wake_app_closed: 'no' });
const SESSION = Object.freeze({ wake_loaded: 'yes', wake_busy: 'queue_only', wake_unloaded: 'no', wake_app_closed: 'no' });

// The registry itself: per-harness name, config key, interactive/enableable flags, wake capabilities, config validator and adapter factory.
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
});

// Names of every registered harness.
export const harnessNames = () => Object.keys(HARNESSES);
// Names of the harnesses that `a2a-wake.sh enable` may turn on (the interactive session harness is excluded).
export const enableableNames = () => harnessNames().filter((n) => HARNESSES[n].enableable);
// True only for a registered harness name (own-property check, so inherited keys never match).
export const isHarness = (n) => typeof n === 'string' && Object.prototype.hasOwnProperty.call(HARNESSES, n);
// The registry entry for a harness name, or null when unknown.
export const harnessOf = (n) => (isHarness(n) ? HARNESSES[n] : null);
// The user-facing error text listing the valid harness names, built from the registry.
export const harnessNameError = () => { const q = harnessNames().map((n) => `"${n}"`); return `harness must be ${q.slice(0, -1).join(', ')} or ${q[q.length - 1]}`; };
// wake-config validation for the harness's own section ([] for an unknown name: the name error is reported by the caller)
export const validateHarnessConfig = (c) => (isHarness(c.harness) ? HARNESSES[c.harness].validate(c) : []);
// Construct the adapter instance for cfg.harness from the wake config (and optional context) via the registry.
export const createAdapter = (cfg, ctx) => HARNESSES[cfg.harness].create(cfg, ctx);

// The adapter-contract view of a constructed legacy adapter (submit/status/reconcile/capabilities through `legacyShim`).
// The worker reports `capabilities` and `problems` (static conformance) in its status; dispatch still uses the adapter's own
// runTurn/reconcile because the ledger needs the answer text and the recovery rules the shim does not carry.
/** Builds the adapter-contract view (submit/status/reconcile/capabilities) of a legacy adapter via the shim, used for status and conformance while dispatch keeps using runTurn. */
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
