// exitFlush(code): process.exit(code) AFTER everything already written to stdout/stderr has been flushed.
// Why: on macOS a pipe write larger than the pipe buffer is asynchronous in Node, so a bare process.exit() right after a big
// console.log truncates the output the reader sees (CLI --json output cut at ~8 KB). Linux pipes are synchronous, which hid it.
// An empty write's callback runs only after every earlier write on that stream completed. The unref'd timer bounds the wait
// if the reader never drains (the pending write keeps the loop alive until then); EPIPE/closed streams still exit.
// Unlike process.exit it RETURNS: the promise never settles, so callers write `await exitFlush(n)` and nothing after it runs.
export function exitFlush(code = 0) {
  let pending = 2;
  const done = () => { if (--pending === 0) process.exit(code); };
  setTimeout(() => process.exit(code), 5000).unref();
  for (const s of [process.stdout, process.stderr]) { try { s.write('', done); } catch { done(); } }
  return new Promise(() => {});
}
