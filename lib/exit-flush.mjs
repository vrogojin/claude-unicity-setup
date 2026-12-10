// exitFlush([code]): the ONE "exit after stdout/stderr are flushed" helper (lib/sphere-helper.mjs uses it too).
// Why: pipe output in Node is asynchronous whenever the pipe buffer is full (always on macOS, and on Linux for anything past ~64 KB),
// so a bare process.exit() right after a big console.log silently drops the tail of the output the reader sees (a --json document
// cut in the middle, exit status 0). An empty write's callback runs only after every earlier write on that stream completed.
// Semantics: `code` (when given) becomes process.exitCode first, and the process exits with process.exitCode ?? 0; so a caller that
// already set process.exitCode can call exitFlush() with no argument. A stream that is destroyed or already finished is skipped, one that was end()ed but has not finished is waited for ('finish'); an
// asynchronous stream 'error' (EPIPE, ERR_STREAM_WRITE_AFTER_END) counts as that stream being done (each stream is counted ONCE),
// never replaces the requested code, and is swallowed by a listener that stays attached. There is deliberately NO timeout: a slow
// reader gets all the output (ordinary Unix pipe semantics); a closed reader errors out immediately.
// It RETURNS: the promise never settles, so callers write `await exitFlush(n)` and nothing after it runs.
export function exitFlush(code) {
  if (code !== undefined) process.exitCode = code;
  const streams = [process.stdout, process.stderr].filter((s) => s && !s.destroyed && !s.writableFinished);   // writableEnded only means end() was CALLED: buffered data may still be pending
  let pending = streams.length;
  const finish = () => process.exit(process.exitCode ?? 0);
  if (pending === 0) finish();
  for (const s of streams) {
    let counted = false;
    const done = () => { if (counted) return; counted = true; if (--pending === 0) finish(); };
    s.on('error', done); s.once('close', done);        // 'error' listeners stay attached: a later async error must not become an uncaught exception
    if (s.writableEnded) { s.once('finish', done); continue; }   // ended but not yet finished: wait for it (a write now would be ERR_STREAM_WRITE_AFTER_END)
    try { s.write('', done); } catch { done(); }
  }
  return new Promise(() => {});
}
