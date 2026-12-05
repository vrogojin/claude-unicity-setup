// child process for the durableSubmit multi-process test: argv = stateFile counterFile delayMs
// The fake harness does NOT dedupe and appends one line to counterFile per submit() call; reconcile always answers `absent` (worst case).
import { appendFileSync } from 'node:fs';
import { durableSubmit, fileState } from '../../lib/a2a-adapter-contract.mjs';
const [stateFile, counter, delay] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const h = {
  async submit() { appendFileSync(counter, `${process.pid}\n`); await sleep(Number(delay)); return { accepted: true, native_turn_ref: 'turn-1' }; },
  async reconcile() { return { result: 'absent' }; }, async status() { return { status: 'started' }; }, capabilities() { return { wake_loaded: 'yes', wake_busy: 'no', wake_unloaded: 'no', wake_app_closed: 'no' }; },
};
const r = await durableSubmit(h, { identity: 'abcd1234', delivery_ref: 'a'.repeat(64), prompt_ref: '/tmp/p.txt' }, fileState(stateFile));
console.log(JSON.stringify({ outcome: r.outcome, submits: r.submits }));
