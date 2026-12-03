// Shared fixture for the thread service tests: real Inbox + ThreadStore + ThreadService, injected clock, fake registry.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Inbox } from '../../lib/a2a-inbox.mjs';
import { ThreadStore } from '../../lib/a2a-thread-store.mjs';
import { ThreadService } from '../../lib/a2a-thread-service.mjs';
import { sha256hex, pubkeyXOnly } from '../../lib/a2a-thread-crypto.mjs';

export function mkAgent(name, clk, opts = {}) {
  const root = opts.root || mkdtempSync(join(tmpdir(), opts.prefix || 'a2a-tsvc-'));
  const priv = sha256hex(`priv-${name}`); const hex = pubkeyXOnly(priv);
  const inbox = new Inbox(root); const store = new ThreadStore(root, { now: () => clk.t });
  const reg = { set: new Set(opts.authorized || []), caps: new Map(), status(h) { return { authorized: this.set.has(h), caps: this.caps.get(h) || ['chat'] }; } };
  const logs = [];
  const svc = new ThreadService({ a2aRoot: root, inbox, store, selfHex: hex, privHex: opts.noKey ? null : priv, cfg: opts.cfg || {}, registry: reg, now: () => clk.t, log: (m) => logs.push(m), ...(opts.guard ? { outboundGuard: opts.guard } : {}) });
  return { name, root, priv, hex, inbox, store, reg, svc, logs, clk, actions: [] };
}
export const mkPeer = (name) => { const priv = sha256hex(`priv-${name}`); return { name, priv, hex: pubkeyXOnly(priv) }; };
