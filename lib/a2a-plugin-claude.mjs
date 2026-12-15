// a2a-plugin-claude.mjs — the Claude plugin: the headless `claude` harness and the interactive `session` harness (a2a-plugins.mjs lists it).
import { ClaudeAdapter, validateConfig as vClaude } from './a2a-adapters/claude.mjs';
import { SessionAdapter, validateConfig as vSession } from './a2a-adapters/session.mjs';

const HEADLESS = Object.freeze({ wake_loaded: 'yes', wake_busy: 'no', wake_unloaded: 'yes', wake_app_closed: 'no' });
const SESSION = Object.freeze({ wake_loaded: 'yes', wake_busy: 'queue_only', wake_unloaded: 'no', wake_app_closed: 'no' });

export const plugin = Object.freeze({
  name: 'claude',
  harnesses: Object.freeze([
    Object.freeze({
      order: 10, name: 'claude', cfgKey: 'claude', interactive: false, enableable: true, capabilities: HEADLESS,
      validate: (c) => vClaude(c.claude),
      create: (cfg) => new ClaudeAdapter(cfg.claude, cfg.workspace),
    }),
    Object.freeze({
      order: 30, name: 'session', cfgKey: 'bridge', interactive: true, enableable: false, capabilities: SESSION,
      validate: (c) => vSession(c.bridge),
      create: (cfg, ctx) => new SessionAdapter(cfg.bridge, cfg.workspace, ctx),
    }),
  ]),
});
