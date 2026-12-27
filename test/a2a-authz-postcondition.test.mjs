// Issue #140 postcondition: a hook that exits 0 is a success only if the classifier wrote a well-formed authorization decision for THAT record.
// Unit level: validAuthz (the shapes the classifier writes today are accepted, everything else is rejected) and authzProblem (state-file lookup by id).
import { mkdtempSync, writeFileSync, rmSync, realpathSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { validAuthz, authzProblem, hookStateDir, hookAuthzProblem, stateDirFor } from '../lib/sphere-daemon.mjs';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-authz-'))); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0;
const t = (name, fn) => { try { fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${e.message}`); } };
const ta = async (name, fn) => { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${e.message}`); } };

// every decision shape classify-inbound.sh / on-dm.sh write today
for (const [name, a] of [
  ['authorized agent', { role: 'agent', status: 'authorized', unicityName: 'x', capabilities: ['chat'], classified: true }],
  ['peer verb (consult.request)', { role: 'agent', status: 'authorized', peerVerb: 'consult.request', sifQuarantined: false, classified: true }],
  ['team verb', { role: 'agent', status: 'authorized', teamVerb: 'team.invite', classified: true }],
  ['denied', { role: 'agent', status: 'denied', classified: true }],
  ['pending', { role: 'agent', status: 'pending', unicityName: '', deferred: false, classified: true }],
  ['pending_cap', { role: 'agent', status: 'pending_cap', classified: true }],
  ['overflow stamp', { role: 'agent', status: 'overflow', classified: true, reason: 'state-file backlog cap' }],
  ['owner', { role: 'owner', status: 'authorized', classified: true }],
  ['self', { role: 'self', status: 'self', classified: true }],
  ['unattributable', { role: 'unattributable', status: 'denied', classified: true, note: 'x' }],
  ['ticket.redeem (no status)', { role: 'agent', ticketVerb: 'ticket.redeem', sifQuarantined: false, classified: true }],
  ['ticket.grant (no status)', { role: 'agent', ticketVerb: 'ticket.grant', sifQuarantined: true, classified: true }],
  ['ticket.deny (no status)', { role: 'agent', ticketVerb: 'ticket.deny', sifQuarantined: false, classified: true }],
]) t(`valid: ${name}`, () => assert.equal(validAuthz(a), true));

for (const [name, a] of [
  ['missing', undefined], ['null', null], ['empty object', {}], ['array', []], ['string', 'authorized'],
  ['indeterminate, classified:false', { role: 'agent', status: 'indeterminate', classified: false }],
  ['indeterminate status even when classified:true', { role: 'agent', status: 'indeterminate', classified: true }],
  ['classified is a string', { role: 'agent', status: 'authorized', classified: 'true' }],
  ['classified missing', { role: 'agent', status: 'authorized' }],
  ['role missing', { status: 'authorized', classified: true }], ['role wrong type', { role: 7, status: 'authorized', classified: true }], ['unknown role', { role: 'root', status: 'authorized', classified: true }],
  ['status wrong type', { role: 'agent', status: ['authorized'], classified: true }], ['unknown status', { role: 'agent', status: 'maybe', classified: true }],
  ['classifier failure marker (classify_failed)', { role: 'agent', status: 'classify_failed', classified: true }],
  ['no status and not a ticket verb', { role: 'agent', classified: true }], ['ticketVerb empty', { role: 'agent', ticketVerb: '', classified: true }],
  ['ticket verb on a non-agent role (a RECOGNISED verb: only the role restriction fails)', { role: 'owner', ticketVerb: 'ticket.redeem', classified: true }],
  ['recognised status + EMPTY ticketVerb', { role: 'agent', status: 'authorized', ticketVerb: '', classified: true }],
  ['recognised status + a valid ticketVerb (a ticket stamp has no status)', { role: 'agent', status: 'authorized', ticketVerb: 'ticket.redeem', classified: true }],
  ['ticketVerb null', { role: 'agent', ticketVerb: null, classified: true }], ['ticketVerb is not a ticket verb', { role: 'agent', ticketVerb: 'ticket.foo', classified: true }],
  ['classified:false with an otherwise complete decision', { role: 'agent', status: 'authorized', classified: false }],
  ['classified is 1 / null / undefined-like', { role: 'agent', status: 'authorized', classified: 1 }],
  ['ticketVerb true', { role: 'agent', ticketVerb: true, classified: true }], ['ticketVerb a number', { role: 'agent', ticketVerb: 1, classified: true }],
  ['ticketVerb an object', { role: 'agent', ticketVerb: { x: 1 }, classified: true }], ['ticketVerb an array', { role: 'agent', ticketVerb: ['ticket.redeem'], classified: true }],
]) t(`invalid: ${name}`, () => assert.equal(validAuthz(a), false));

const ID = 'a'.repeat(64); const OTHER = 'b'.repeat(64);
const state = (messages) => { writeFileSync(join(TMP, 'agent-messages.json'), JSON.stringify({ messages })); };
const GOOD = { role: 'agent', status: 'authorized', classified: true };
await ta('authzProblem: valid decision for exactly this id -> null', async () => { state([{ id: OTHER, authz: null }, { id: ID, authz: GOOD }]); assert.equal(await authzProblem(TMP, ID), null); });
await ta('authzProblem: another record has a decision, this one does not -> rejected', async () => { state([{ id: OTHER, authz: GOOD }, { id: ID, authz: null }]); assert.equal(await authzProblem(TMP, ID), 'no_valid_authz'); });
await ta('authzProblem: record absent from the state file -> rejected', async () => { state([{ id: OTHER, authz: GOOD }]); assert.equal(await authzProblem(TMP, ID), 'no_message'); });
await ta('authzProblem: authz {} -> rejected', async () => { state([{ id: ID, authz: {} }]); assert.equal(await authzProblem(TMP, ID), 'no_valid_authz'); });
await ta('authzProblem: indeterminate/classified:false -> rejected', async () => { state([{ id: ID, authz: { role: 'agent', status: 'indeterminate', classified: false } }]); assert.equal(await authzProblem(TMP, ID), 'no_valid_authz'); });
await ta('authzProblem: ids are compared in FULL (a record sharing a long prefix does not satisfy this one)', async () => {
  const A = 'a'.repeat(10) + 'b'.repeat(54); const B = 'a'.repeat(10) + 'c'.repeat(54);
  state([{ id: B, authz: GOOD }, { id: A, authz: null }]); assert.equal(await authzProblem(TMP, A), 'no_valid_authz');
  state([{ id: B, authz: GOOD }]); assert.equal(await authzProblem(TMP, A), 'no_message');
});
await ta('authzProblem: conflicting duplicate rows for the id: ALL must be valid', async () => {
  state([{ id: ID, authz: GOOD }, { id: ID, authz: {} }]); assert.equal(await authzProblem(TMP, ID), 'no_valid_authz');
  state([{ id: ID, authz: null }, { id: ID, authz: GOOD }]); assert.equal(await authzProblem(TMP, ID), 'no_valid_authz');
  state([{ id: ID, authz: GOOD }, { id: ID, authz: { ...GOOD, status: 'denied' } }]); assert.equal(await authzProblem(TMP, ID), null);
});
await ta('authzProblem: state file missing / garbage / wrong shape -> rejected', async () => {
  rmSync(join(TMP, 'agent-messages.json'), { force: true });
  assert.match(await authzProblem(TMP, ID), /^state_unreadable:ENOENT/);   // a missing state file fails closed (the win32 skip is one level up: hookAuthzProblem)
  writeFileSync(join(TMP, 'agent-messages.json'), '{not json'); assert.match(await authzProblem(TMP, ID), /^state_unreadable/);
  writeFileSync(join(TMP, 'agent-messages.json'), '{"messages":"x"}'); assert.equal(await authzProblem(TMP, ID), 'no_message');
});
// ONE authoritative state dir, derived exactly as the executor resolves the configured hook path (pure functions + fake paths: no symlink or filesystem needed)
t('hookStateDir: a relative hook keys on <project>', () => assert.equal(hookStateDir('/w/proj', '.claude/hooks/on-dm.sh'), stateDirFor('/w/proj')));
t('hookStateDir: a RELOCATED relative hook (resolved against the project by the executor) keys on its own root', () => {
  assert.equal(hookStateDir('/w/proj', '../shared/.claude/hooks/on-dm.sh'), stateDirFor('/w/shared'));
  assert.notEqual(hookStateDir('/w/proj', '../shared/.claude/hooks/on-dm.sh'), stateDirFor('/w/proj'));
});
t('hookStateDir: a relocated ABSOLUTE hook keys on its own root', () => assert.equal(hookStateDir('/w/proj', '/opt/agents/x/.claude/hooks/on-group-message.sh'), stateDirFor('/opt/agents/x')));
t('hookStateDir: a symlink SPELLING is kept lexically, exactly as `cd ...; pwd` in state-dir.sh prints it (no realpath: that would hash another spelling than the hook does)', () => {
  assert.equal(hookStateDir('/tmp/link-to-proj', '.claude/hooks/on-dm.sh'), stateDirFor('/tmp/link-to-proj'));
  assert.equal(hookStateDir('/tmp/link-to-proj', '/real/proj/.claude/hooks/on-dm.sh'), stateDirFor('/real/proj'));
  assert.notEqual(stateDirFor('/tmp/link-to-proj'), stateDirFor('/real/proj'));
});
t('hookStateDir: a WRAPPER hook outside a .claude/hooks layout (it delegates to the real hook elsewhere) -> NO known state dir (null; nothing is guessed)', () => {
  assert.equal(hookStateDir('/w/proj', '/repo/test/lib/slow-hook.sh'), null);
  assert.equal(hookStateDir('/w/proj', 'tools/run-hook.sh'), null);
  assert.equal(hookStateDir('/w/proj', '/opt/x/.claude/other/on-dm.sh'), null);
});
t('hookStateDir: no hook configured -> null', () => { assert.equal(hookStateDir('/w/proj', undefined), null); assert.equal(hookStateDir('/w/proj', ''), null); });
t('hookStateDir: `..` is collapsed lexically like the executor (resolve) and `cd -L` do', () => assert.equal(hookStateDir('/w/proj', 'a/../.claude/hooks/on-dm.sh'), stateDirFor('/w/proj')));
await ta('authzProblem looks ONLY in the given dir: a valid row for the id in ANOTHER dir never satisfies it', async () => {
  const dOld = join(TMP, 'old'); const dNew = join(TMP, 'new'); mkdirSync(dOld); mkdirSync(dNew);
  writeFileSync(join(dOld, 'agent-messages.json'), JSON.stringify({ messages: [{ id: ID, authz: GOOD }] }));      // stale, valid
  writeFileSync(join(dNew, 'agent-messages.json'), JSON.stringify({ messages: [{ id: ID, authz: {} }] }));       // the hook's current dir: invalid
  assert.equal(await authzProblem(dNew, ID), 'no_valid_authz');
  assert.equal(await authzProblem(dOld, ID), null);
});
// hookAuthzProblem: the entry point. A real state dir (unique fake project path, cleaned up) holds an INVALID decision for the record.
const FAKE = join(TMP, 'fake-project'); const FAKE_SD = stateDirFor(FAKE);
mkdirSync(FAKE_SD, { recursive: true }); process.on('exit', () => { try { rmSync(FAKE_SD, { recursive: true, force: true }); } catch {} });
writeFileSync(join(FAKE_SD, 'agent-messages.json'), JSON.stringify({ messages: [{ id: ID, authz: {} }] }));
const HOOK = '.claude/hooks/on-dm.sh';
await ta('hookAuthzProblem: a hook in the .claude/hooks layout with an invalid decision in ITS state dir -> rejected (posix)', async () => {
  assert.equal(await hookAuthzProblem(FAKE, HOOK, ID, { platform: 'linux' }), 'no_valid_authz');
  assert.equal(await hookAuthzProblem(FAKE, HOOK, ID, { platform: 'darwin' }), 'no_valid_authz');
});
await ta('hookAuthzProblem: a WRAPPER hook outside the layout is SKIPPED (null), even though the project dir holds an invalid decision: a dir not known to be the hook\'s own is never checked', async () => {
  assert.equal(await hookAuthzProblem(FAKE, '/repo/test/lib/slow-hook.sh', ID, { platform: 'linux' }), null);
  assert.equal(await hookAuthzProblem(FAKE, 'tools/run-hook.sh', ID, { platform: 'linux' }), null);
  assert.equal(await hookAuthzProblem(FAKE, undefined, ID, { platform: 'linux' }), null);
});
await ta('hookAuthzProblem: on win32 the lookup is SKIPPED entirely (Node and Git Bash hash different spellings), whatever the state dir holds', async () => {
  assert.equal(await hookAuthzProblem(FAKE, HOOK, ID, { platform: 'win32' }), null);
  assert.equal(await hookAuthzProblem('C:\\work\\app', HOOK, ID, { platform: 'win32' }), null);
});
console.log(failed ? `a2a-authz-postcondition: ${failed} failed` : 'a2a-authz-postcondition: all passed');
process.exit(failed ? 1 : 0);
