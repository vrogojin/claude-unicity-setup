// a2a-desktop-ledger.mjs — how the Desktop claim-receipt read sees the A2A ledger and the thread store (docs/a2a-codex-desktop.md).
//   find(id)                 the unique ledger record for a delivery-id prefix
//   parentState(...)         delivered | opaque | pending | missing for one causal parent of a message (only pending and missing hold the child) — the SAME lookup as the thread service (ledgerRecordFor/stateOutcome),
//                            plus the Desktop rules below
//   queueSync(...)           one bounded `a2a.thread.sync` request through the outbox
// Desktop rules on top of the shared outcome: a parent we authored is delivered; a skipped/denied (opaque) parent never blocks (the caller holds a child on pending/missing only); a parent still `dispatched` whose Desktop pointer
// has not been delivered by an authenticated claim is PENDING (a held or unread pointer is not delivery); anything we cannot read (state dir, record) is pending (fail closed).

import { readdirSync } from 'node:fs';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';
import { ThreadStore } from './a2a-thread-store.mjs';
import { ledgerRecordFor, stateOutcome, storedMessage } from './a2a-thread-service.mjs';
import { outboxIdFor } from './a2a-thread.mjs';
import { pubkeyOfProject } from './a2a-codex-lib.mjs';
import { scanRecords, isDelivered, IN_FLIGHT } from './a2a-desktop-state.mjs';

// Is a Desktop pointer for this delivery id queued/in flight/released without a delivered message? Fails closed: an unreadable directory or record counts as "yes".
export function unreadPointer(stateDir, id) {
  const s = scanRecords(stateDir); if (!s.ok) return true;
  return s.entries.some(({ rec }) => !rec || (rec.dref === id && (IN_FLIGHT.has(rec.state) || rec.state === 'released')));
}

export function defaultLedger(project) {
  const root = inboxRootFor(project); const ib = new Inbox(root, { create: false }); let ts = null; const store = () => (ts ||= new ThreadStore(root));
  let self = null; try { self = pubkeyOfProject(project); } catch { self = null; }
  return {
    find(id) {
      const hits = []; try { for (const n of readdirSync(ib.dirs.inbox)) if (n.endsWith('.json') && n.startsWith(id.toLowerCase())) hits.push(n.slice(0, -5)); } catch {}
      return hits.length === 1 ? ib.get(hits[0]) : null;
    },
    authorsOf(tid, author) { const out = new Set([author]); try { for (const m of store().listMessages(tid)) out.add(m.msg.author); } catch {} return [...out].filter(Boolean); },
    parentState(tid, mid, stateDir, authors = []) {
      if (isDelivered(stateDir, mid)) return 'delivered';
      let stored = null; try { stored = storedMessage(store(), tid, mid); } catch { return 'pending'; }
      if (self && stored && stored.author === self) return 'delivered';
      let rec = null; try { rec = ledgerRecordFor(ib, mid, authors, self); } catch { return 'pending'; }
      if (!rec) return stored ? 'pending' : 'missing';
      const o = stateOutcome(rec);
      if (o === 'delivered' && rec.state === 'dispatched' && unreadPointer(stateDir, rec.id)) return 'pending';
      return o;
    },
    queueSync(tid, to, want, rid) {
      return ib.outboxPut({ id: outboxIdFor(rid, to), kind: 'thread-ctl', to, convId: tid, msgId: rid, body: JSON.stringify({ a2a: 1, kind: 'a2a.thread.sync', rid, tid, heads: [], want }) });
    },
  };
}
