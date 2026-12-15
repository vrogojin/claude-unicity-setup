// a2a-plugins.mjs — the ONE static list of harness plugins and the registry lookups the core uses to reach them.
// Core modules (harness registry, doctor, bridge, proactive CLI) never import a plugin file; they read this list.
// A plugin (a2a-plugin-<name>.mjs) is a plain object; every field is optional:
//   name            the plugin name
//   harnesses       [{ order, name, cfgKey, interactive, enableable, capabilities, validate, create }]  (a2a-harnesses.mjs registers them)
//   doctorChecks    (ctx) => void       adds to ctx.rep / ctx.notes / ctx.degraded (read-only findings)
//   doctorFindings  (project) => [..]   extra degraded findings appended after the proactive-send health
//   registrars      { <harness>: { register, retract, live, label, notRunningFix } }   bridge registration of an interactive thread
//   proactive       { <harness>: { ownerGate, mcpSendBlock, sendEntryProblems } }      caller types of the proactive send
// The list is static and in order: same behaviour as the direct imports it replaced. pkg-boundary.json + tools/pkg-boundary.mjs enforce the direction.
import { plugin as claude } from './a2a-plugin-claude.mjs';
import { plugin as codex } from './a2a-plugin-codex.mjs';

// A malformed plugin must throw HERE (at load), not silently drop its harnesses, doctor findings or bridge retraction later.
export function validatePlugin(p) {
  const bad = (m) => { throw new Error(`a2a-plugins: plugin ${p && p.name}: ${m}`); };
  if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name) bad('needs a name');
  const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (p.harnesses !== undefined) { if (!Array.isArray(p.harnesses)) bad('harnesses must be an array'); for (const h of p.harnesses) if (!h || typeof h.name !== 'string' || typeof h.validate !== 'function' || typeof h.create !== 'function' || typeof h.cfgKey !== 'string' || !Number.isFinite(h.order)) bad('every harness needs name, cfgKey, order, validate() and create()'); }
  for (const f of ['doctorChecks', 'doctorFindings']) if (p[f] !== undefined && typeof p[f] !== 'function') bad(`${f} must be a function`);
  if (p.registrars !== undefined) { if (!obj(p.registrars)) bad('registrars must be an object'); for (const [k, r] of Object.entries(p.registrars)) if (!obj(r) || ['register', 'retract', 'live', 'label'].some((m) => typeof r[m] !== 'function') || typeof r.notRunningFix !== 'string') bad(`registrar ${k} needs register/retract/live/label functions and notRunningFix`); }
  if (p.proactive !== undefined) { if (!obj(p.proactive)) bad('proactive must be an object'); for (const [k, c] of Object.entries(p.proactive)) if (!obj(c) || ['ownerGate', 'mcpSendBlock', 'sendEntryProblems'].some((m) => typeof c[m] !== 'function')) bad(`proactive caller ${k} needs ownerGate/mcpSendBlock/sendEntryProblems functions`); }
  return p;
}

export const PLUGINS = Object.freeze([claude, codex].map(validatePlugin));

const pick = (field, key) => { for (const p of PLUGINS) { const t = p[field]; if (t && Object.prototype.hasOwnProperty.call(t, key)) return t[key]; } return null; };
export const registrarFor = (harness) => (typeof harness === 'string' ? pick('registrars', harness) : null);
export const proactiveCaller = (harness) => (typeof harness === 'string' ? pick('proactive', harness) : null);
export const runDoctorChecks = (ctx) => { for (const p of PLUGINS) if (typeof p.doctorChecks === 'function') p.doctorChecks(ctx); };
export const doctorFindings = (project) => PLUGINS.flatMap((p) => (typeof p.doctorFindings === 'function' ? p.doctorFindings(project) : []));
