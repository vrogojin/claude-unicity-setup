// a2a-plugins.mjs — the ONE static list of harness plugins and the registry lookups the core uses to reach them.
// Core modules (harness registry, doctor, bridge, proactive CLI) never import a plugin file; they read this list.
// A plugin (a2a-plugin-<name>.mjs) is a plain object; every field is optional:
//   name            the plugin name
//   harnesses       [{ order, name, cfgKey, interactive, enableable, capabilities, validate, create }]  (a2a-harnesses.mjs registers them)
//   doctorChecks    (ctx) => void       adds to ctx.rep / ctx.notes / ctx.degraded (read-only findings)
//   doctorFindings  (project) => [..]   extra degraded findings appended after the proactive-send health
//   registrars      { <harness>: { register, retract, live, label, notRunningFix } }   bridge registration of an interactive thread
//   proactive       { <harness>: { ownerGate, mcpSendBlock, sendEntryProblems } }      caller types of the proactive send
// The list is static and in order: same behaviour as the direct imports it replaced. packages.manifest.json + tools/pkg-boundary.mjs enforce the direction.
import { plugin as claude } from './a2a-plugin-claude.mjs';
import { plugin as codex } from './a2a-plugin-codex.mjs';

export const PLUGINS = Object.freeze([claude, codex]);

const pick = (field, key) => { for (const p of PLUGINS) { const t = p[field]; if (t && Object.prototype.hasOwnProperty.call(t, key)) return t[key]; } return null; };
export const registrarFor = (harness) => (typeof harness === 'string' ? pick('registrars', harness) : null);
export const proactiveCaller = (harness) => (typeof harness === 'string' ? pick('proactive', harness) : null);
export const runDoctorChecks = (ctx) => { for (const p of PLUGINS) if (typeof p.doctorChecks === 'function') p.doctorChecks(ctx); };
export const doctorFindings = (project) => PLUGINS.flatMap((p) => (typeof p.doctorFindings === 'function' ? p.doctorFindings(project) : []));
