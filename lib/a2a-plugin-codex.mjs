// a2a-plugin-codex.mjs — the Codex plugin: the codex / codex-session / codex-desktop harnesses, their doctor findings, the bridge registrar for
// an interactive Codex thread and the Desktop caller type of the proactive send (a2a-plugins.mjs lists it).
import { CodexAdapter, validateConfig as vCodex } from './a2a-adapters/codex.mjs';
import { CodexSessionAdapter, validateConfig as vCodexSession } from './a2a-adapters/codex-session.mjs';
import { DesktopHarness, validateDesktopHarnessConfig, desktopDoctor, unattendedEntryFindings, sendEntryProblems } from './a2a-desktop-harness.mjs';
import { mcpSendBlock } from './a2a-desktop-cli.mjs';
import { CODEX, UNRESOLVED, listOwnDeliveries, ownerGate } from './a2a-codex-delivery.mjs';
import { bridgeRoot, BridgeStore, pubkeyOf } from './a2a-bridge-lib.mjs';

// a2a-codex-register.mjs imports a2a-worker.mjs, which imports the harness registry, which imports the plugin list (this file): load it lazily so no static cycle exists
// and the plugin list can be the entry module.
const registerMod = () => import('./a2a-codex-register.mjs');

const HEADLESS = Object.freeze({ wake_loaded: 'yes', wake_busy: 'no', wake_unloaded: 'yes', wake_app_closed: 'no' });
const SESSION = Object.freeze({ wake_loaded: 'yes', wake_busy: 'queue_only', wake_unloaded: 'no', wake_app_closed: 'no' });
const DESKTOP = Object.freeze({ wake_loaded: 'queue_only', wake_busy: 'queue_only', wake_unloaded: 'no', wake_app_closed: 'no' });   // blind queue: nothing about Desktop is inferred

const harnesses = Object.freeze([
  Object.freeze({
    order: 20, name: 'codex', cfgKey: 'codex', interactive: false, enableable: true, capabilities: HEADLESS,
    validate: (c) => vCodex(c.codex),
    create: (cfg) => new CodexAdapter(cfg.codex, cfg.workspace),
  }),
  // interactive Codex thread through the shared App Server queue; registered by the BRIDGE (`a2a-wake.sh enable --harness codex-session` hands over to `a2a-bridge.sh register --harness codex`)
  Object.freeze({
    order: 40, name: 'codex-session', cfgKey: 'codexSession', interactive: true, enableable: false, capabilities: SESSION,
    validate: (c) => vCodexSession(c.codexSession),
    create: (cfg, ctx) => new CodexSessionAdapter(cfg.codexSession, cfg.workspace, ctx),
  }),
  // EXPERIMENTAL, opt-in: one bound Codex DESKTOP thread (blind `codex queue` + MCP claim receipts, docs/codex-desktop-experimental.md); enabled only by its own `a2a-wake.sh enable --harness codex-desktop` branch
  Object.freeze({
    order: 50, name: 'codex-desktop', cfgKey: 'codexDesktop', interactive: true, enableable: false, capabilities: DESKTOP,
    validate: (c) => validateDesktopHarnessConfig(c.codexDesktop),
    create: (cfg, ctx) => new DesktopHarness(cfg.codexDesktop, ctx),
  }),
]);

// Read-only findings for the enabled Codex harnesses (the block that used to live in a2a-doctor.mjs; same findings, same order).
function doctorChecks({ project, lc, rep, notes, degraded, ageS }) {
  // ---- interactive Codex thread (harness codex-session): registration and unresolved pointers. Read-only (files only): daemon / version / thread readiness
  // and a refused state directory are in the worker's adapter status (adapter_not_ready) ----
  if (lc?.ok && lc.cfg.enabled && lc.cfg.harness === 'codex-session') {
    let reg = null; let items = []; let unreadable = 0;
    let pk = null; let bst = null; let listErr = null;
    try { pk = pubkeyOf(project); bst = new BridgeStore(bridgeRoot(), { readOnly: true }); reg = bst.entryFor(pk); } catch { /* no usable identity / bridge store: reported as not registered */ }
    if (pk && bst) { try { const own = listOwnDeliveries(bst, pk); unreadable = own.unreadable; items = own.recs.filter((r) => r.harness === CODEX && UNRESOLVED.includes(r.state)); } catch (e) { listErr = (e && e.code) || 'error'; } }
    const registered = !!(reg && reg.harness === CODEX); const waiting = items.filter((r) => !r.unknown); const unknown = items.filter((r) => r.unknown);
    const oldest = waiting.length ? Math.max(...waiting.map((r) => ageS(r.acceptedAt || r.intentAt || r.createdAt) || 0)) : 0;
    rep.codexSession = { registered, thread: registered ? String(reg.threadId).slice(0, 8) : null, socket: registered ? reg.socket || null : null, queuedNotStarted: waiting.length, oldestQueuedAgeS: oldest, outcomeUnknown: unknown.length, unreadableRecords: listErr ? null : unreadable };
    if (unreadable || listErr) degraded.push({ code: 'codex_delivery_records_unreadable', detail: listErr ? `the bridge deliveries directory cannot be listed (${listErr})` : `${unreadable} record(s)`, fix: 'a delivery record of this identity cannot be read or is not a valid record: the worker holds every dispatch (one of them may be an outstanding pointer). Inspect <bridge dir>/deliveries/*.<first 16 hex of the public key>.json; repair or move the damaged file aside' });
    if (!registered) degraded.push({ code: 'codex_session_not_registered', fix: 'run INSIDE the Codex session: bash .claude/hooks/a2a-bridge.sh register --harness codex (the thread must be loaded on the shared Codex App Server)' });
    else {
      if (waiting.length && oldest > 120) degraded.push({ code: 'codex_pointer_queued_not_started', detail: `${waiting.length} item(s), oldest ${oldest}s`, fix: 'the pointer is in the thread queue (or its add is unconfirmed) and no turn started: the thread is busy with a long turn, waiting on an approval (the worker never answers approvals), or the daemon lost it. Answer the approval in the Codex TUI; the worker takes back a pointer that never starts' });
      if (unknown.length) degraded.push({ code: 'codex_delivery_outcome_unknown', detail: `${unknown.length} delivery(ies): ${unknown.slice(0, 5).map((r) => `${String(r.msgId).slice(0, 10)} (${r.state}: ${String(r.unknown.why || '').slice(0, 40)})`).join(', ')}`, fix: 'whether the pointer ran is UNKNOWN and it is never re-sent (no command re-arms it: docs/a2a-codex-session.md "Operator limitation"). Look at the Codex thread; if the message was not handled, answer the peer manually. `a2a-worker.mjs requeue <id>` only makes the adapter look again' });
    }
  }

  // ---- EXPERIMENTAL Codex Desktop thread (harness codex-desktop): read-only findings from the adapter state dir (lib/a2a-desktop-harness.mjs) ----
  if (lc?.ok && lc.cfg.enabled && lc.cfg.harness === 'codex-desktop') { const d = desktopDoctor(lc.cfg.codexDesktop); rep.codexDesktop = d.report; notes.push(...d.notes); degraded.push(...d.degraded); }
}

export const plugin = Object.freeze({
  name: 'codex',
  harnesses,
  doctorChecks,
  doctorFindings: (project) => unattendedEntryFindings(project),
  registrars: Object.freeze({
    [CODEX]: Object.freeze({
      register: async (o, project, store, deps) => (await registerMod()).registerCodex(o, project, store, deps),
      retract: async (store, project, pk, was) => (await registerMod()).retractOnUnregister(store, project, pk, was),
      live: async (e) => (await registerMod()).codexLive(e),
      label: (e) => `codex:${String(e.threadId).slice(0, 8)}`,
      notRunningFix: 'start the Codex session on the shared daemon, then: a2a-bridge.sh register --harness codex',
    }),
  }),
  proactive: Object.freeze({ 'codex-desktop': Object.freeze({ ownerGate, mcpSendBlock, sendEntryProblems }) }),
});
