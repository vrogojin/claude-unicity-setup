// file-lock-child.mjs — child process for test/a2a-file-lock.test.mjs (real cross-process behaviour of lib/a2a-file-lock.mjs).
//   node file-lock-child.mjs hold  <lock> <staleMs>            acquire, print HELD, then print LOST (and THROWS) as soon as the lock is no longer held
//   node file-lock-child.mjs cycle <lock> <marker> <rounds>    `rounds` x (acquire, mark the critical section with an O_EXCL file, release); prints VIOLATION or DONE <n>
import { openSync, closeSync, unlinkSync, constants as FS } from 'node:fs';
import { acquireFileLock } from '../../lib/a2a-file-lock.mjs';

const [mode, lock, a, b] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (mode === 'hold') {
  const l = await acquireFileLock(lock, { waitMs: 5000, staleMs: Number(a) });
  if (!l.ok) { console.log(`FAILED ${l.error}`); process.exit(2); }
  console.log('HELD');
  for (;;) {
    if (!l.held()) { console.log('LOST'); try { l.assertHeld(); } catch (e) { console.log(`THROWS ${e.code}`); } process.exit(0); }
    await sleep(10);
  }
} else if (mode === 'cycle') {
  let done = 0; let violation = false;
  for (let i = 0; i < Number(b); i++) {
    const l = await acquireFileLock(lock, { waitMs: 60000, staleMs: 2000, ownerlessMs: 200 });   // generous: a heavily loaded CI process must not lose a healthy lease
    if (!l.ok) { console.log(`FAILED ${l.error}`); process.exit(2); }
    try { closeSync(openSync(a, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL)); } catch { violation = true; }   // another holder is inside
    await sleep(8);
    if (!l.held()) violation = true;   // lost the lock inside the critical section
    if (!violation) unlinkSync(a);
    l.release(); done++;
  }
  console.log(violation ? 'VIOLATION' : `DONE ${done}`);
}
process.exit(0);
