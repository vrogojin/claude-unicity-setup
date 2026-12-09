// fake-codex-queue.mjs — in-memory stand-in for the Codex App Server as seen through lib/a2a-codex-rpc.mjs (`connect` -> { call, close, closed, version }).
// HERMETIC TESTS ONLY. Properties the real 0.163.0 server has and the tests rely on:
//   * the queue does NOT deduplicate clientUserMessageId (two adds = two items = two turns)
//   * history (thread/read includeTurns) can lag the dequeue: `historyDelay` dequeues before the turn becomes visible
// Controls: `fail[method]` = 'not_sent' | 'rejected' | 'unknown_applied' | 'unknown_dropped' (one-shot, or a function returning one of them / null),
// `hold[method]` = true parks calls until `release(method)`, `connectFail` = an Error to throw from connect, `dequeueOnAdd` = the item runs before the add response returns, `version`, `loaded`, `deleteMode` ('false').
//   const q = fakeCodexQueue({ threadId: 'T1' }); adapter.connect = q.connect; q.dequeue(); q.showHistory(); q.calls; q.adds
export function fakeCodexQueue({ threadId = 'T1', version = '0.163.0', autoDequeue = false, historyDelay = false } = {}) {
  const st = { queue: [], turns: [], hidden: [], adds: 0, calls: [], fail: {}, hold: {}, held: [], conns: new Set(), connectFail: null, version, loaded: true, deleteMode: null, nextId: 1, onTurn: null };
  const ALLOWED = new Set(['initialize', 'thread/loaded/list', 'thread/read', 'thread/queue/add', 'thread/queue/list', 'thread/queue/delete']);
  const pick = (m) => { const f = st.fail[m]; if (!f) return null; if (typeof f === 'function') return f(); delete st.fail[m]; return f; };
  function apply(m, p) {
    if (m === 'thread/loaded/list') return { data: st.loaded ? [threadId] : [], nextCursor: null };
    if (p.threadId !== threadId) return { __error: 'thread not found' };
    if (m === 'thread/read') return { thread: { id: threadId, ephemeral: false, status: { type: 'idle' }, ...(p.includeTurns ? { turns: st.turns.map((t) => ({ id: t.id, items: [{ type: 'userMessage', clientId: t.cuid }] })) } : {}) } };
    if (m === 'thread/queue/add') { st.adds++; const q = { id: `q${st.nextId++}`, clientUserMessageId: p.clientUserMessageId, text: p.input?.[0]?.text || '', input: p.input }; st.queue.push(q); if (st.dequeueOnAdd) api.dequeue(); else if (autoDequeue) setTimeout(() => api.dequeue(), 0); return { queuedSubmission: { id: q.id } }; }
    if (m === 'thread/queue/list') return { data: st.queue.map((q) => ({ id: q.id, clientUserMessageId: q.clientUserMessageId })), nextCursor: null };
    if (m === 'thread/queue/delete') { if (st.deleteMode === 'false') return { deleted: false }; const i = st.queue.findIndex((q) => q.id === p.queuedSubmissionId); if (i >= 0) st.queue.splice(i, 1); return { deleted: i >= 0 }; }
    return { __error: 'unknown' };
  }
  function connect() {
    if (st.connectFail) return Promise.reject(st.connectFail);
    const c = { version: st.version, closed: false, close() { c.closed = true; st.conns.delete(c); },
      call(method, params = {}) {
        if (!ALLOWED.has(method)) { st.calls.push({ method, forbidden: true }); return Promise.resolve({ outcome: 'not_sent', error: `method_not_allowed:${method}` }); }
        if (c.closed) return Promise.resolve({ outcome: 'not_sent', error: 'connection_closed' });
        st.calls.push({ method, params });
        const run = () => {
          const f = pick(method);
          if (f === 'not_sent') return { outcome: 'not_sent', error: 'injected_not_sent' };
          if (f === 'rejected') return { outcome: 'rejected', error: 'injected_rejection (-32000)' };
          if (f === 'unknown_dropped') return { outcome: 'unknown', error: 'injected_lost_request' };
          const r = apply(method, params);
          if (r && r.__error) return { outcome: 'rejected', error: r.__error };
          if (f === 'unknown_applied') return { outcome: 'unknown', error: 'injected_lost_response' };
          return { outcome: 'accepted', result: r };
        };
        if (st.hold[method]) return new Promise((resolve) => st.held.push({ method, go: () => resolve(run()) }));
        return Promise.resolve(run());
      } };
    st.conns.add(c); return Promise.resolve(c);
  }
  const api = {
    connect, state: st, get adds() { return st.adds; }, get calls() { return st.calls; }, get queue() { return st.queue; }, get turns() { return st.turns; },
    // the session's turn loop takes the next item; with historyDelay the turn is not yet visible in thread/read
    dequeue() { const q = st.queue.shift(); if (!q) return null; const t = { id: `turn-${q.id}`, cuid: q.clientUserMessageId, text: q.text }; if (historyDelay) st.hidden.push(t); else st.turns.push(t); if (st.onTurn) st.onTurn(t); return t; },
    showHistory() { st.turns.push(...st.hidden); st.hidden.length = 0; },
    release(method) { const keep = []; for (const h of st.held) { if (!method || h.method === method) h.go(); else keep.push(h); } st.held = keep; },
    dropAll() { for (const c of [...st.conns]) c.closed = true; },
  };
  return api;
}
