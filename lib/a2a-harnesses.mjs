// a2a-harnesses.mjs — the ONE registry of wake harnesses: names, adapter classes, config validation, config key and
// contract capabilities. The worker (config validation, adapter construction, `check-harness`), a2a-wake.sh (`enable`)
// and the doctor/bridge naming all read it; add a harness to its plugin (lib/a2a-plugin-<name>.mjs) and nowhere else.
//
//   node a2a-harnesses.mjs list            one name per line (all harnesses)
//   node a2a-harnesses.mjs enableable      names `a2a-wake.sh enable` accepts, `|`-joined
//
// Behaviour is deliberately identical to the switch statements it replaced (config messages, which harness may be enabled
// by `a2a-wake.sh`, the interactive session needing no dedicated workspace).
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { validateCapabilities, validateAdapter, legacyShim } from './a2a-adapter-contract.mjs';
import { markerFor } from './a2a-adapters/prompt.mjs';
import { PLUGINS } from './a2a-plugins.mjs';

// The registry is filled from the static plugin list (a2a-plugins.mjs; the claude and codex plugins own their harness definitions: adapter classes,
// config validation, capabilities). `order` keeps the historic listing order. This module imports no adapter and no plugin file.
const REG = {}; let sealed = false;
export function registerHarness(def) {
  if (sealed) throw new Error('registerHarness: the registry is sealed after the static plugin list is loaded');
  if (!def || typeof def.name !== 'string' || !def.name) throw new Error('registerHarness: a harness needs a name');
  if (Object.prototype.hasOwnProperty.call(REG, def.name)) throw new Error(`registerHarness: duplicate harness ${def.name}`);
  for (const f of ['validate', 'create']) if (typeof def[f] !== 'function') throw new Error(`registerHarness: ${def.name}.${f} must be a function`);
  REG[def.name] = Object.freeze({ ...def });
}
for (const p of PLUGINS) for (const d of (p.harnesses || [])) registerHarness(d);
sealed = true;
export const HARNESSES = Object.freeze(Object.fromEntries(Object.values(REG).sort((x, y) => (x.order ?? 1000) - (y.order ?? 1000)).map((d) => [d.name, d])));

export const harnessNames = () => Object.keys(HARNESSES);
export const enableableNames = () => harnessNames().filter((n) => HARNESSES[n].enableable);
export const isHarness = (n) => typeof n === 'string' && Object.prototype.hasOwnProperty.call(HARNESSES, n);
export const harnessOf = (n) => (isHarness(n) ? HARNESSES[n] : null);
export const harnessNameError = () => { const q = harnessNames().map((n) => `"${n}"`); return `harness must be ${q.slice(0, -1).join(', ')} or ${q[q.length - 1]}`; };
// wake-config validation for the harness's own section ([] for an unknown name: the name error is reported by the caller)
export const validateHarnessConfig = (c) => (isHarness(c.harness) ? HARNESSES[c.harness].validate(c) : []);
export const createAdapter = (cfg, ctx) => HARNESSES[cfg.harness].create(cfg, ctx);
// The one informational a2a-doctor note for an ENABLED wake config (`lc` = loadWakeConfig result) whose harness is headless (claude/codex): that worker answers, not an interactive session of the project. null otherwise (never an alarm).
export const headlessHarnessNote = (lc) => (lc?.ok && lc.cfg.enabled && harnessOf(lc.cfg.harness)?.interactive === false
  ? { code: 'headless_harness', detail: `messages are handled by headless harness ${lc.cfg.harness}: an interactive session in this project is NOT woken (run a2a-bridge.sh register inside it to wake that session instead)` } : null);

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
