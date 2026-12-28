// Registry unavailable vs denied with real bash stubs: wording, sanitized class, no leaks, registryBash pin, named-peer lookup, send + proactive allow.
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { makeRegistry, makeCanSendTo, registryUnavailableText, resolvePeerEx, runThreadSend } from '../lib/a2a-thread-runtime.mjs';
import { runCli } from '../lib/a2a-proactive-cli.mjs';
import { hookSpawnEnv } from '../lib/a2a-hook-env.mjs';
import { proactiveWorld, tmpRoot, cleanup, PEER, SELF } from './lib/proactive-fixture.mjs';

let fail = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}: ${m}`); if (!c) fail = 1; };
const dir = mkdtempSync(join(tmpdir(), 'thr-unav-'));
const TMP = tmpRoot(); process.on('exit', () => cleanup(TMP));
const hex = (i) => i.toString(16).padStart(64, '0');
const SECRET = 'SECRET-TOKEN-xyz123 /very/secret/path';
const MARK = join(dir, 'planted-ran');
// failing stubs write the marker to BOTH stdout and stderr before failing; the good stub only to stderr (stdout must stay JSON)
const stub = (name, body, both = true) => { const h = join(dir, name); mkdirSync(h); writeFileSync(join(h, 'agent-registry.sh'), `#!/bin/bash\n${both ? `echo "${SECRET}"\n` : ''}echo "${SECRET}" >&2\n${body}\n`); return h; };
const good = `echo '[{"pubkey":"${hex(1)}","status":"authorized","capabilities":["chat"]}]'`;
const mk = (h, extra = {}) => { const logs = []; return { logs, reg: makeRegistry({ project: dir, hooksDir: h, ttlMs: 0, staleOnError: false, retryMs: 0, callTimeoutMs: 800, log: (m) => logs.push(m), ...extra }) }; };
const leaks = (...xs) => xs.flat(3).some((x) => /SECRET|very\/secret/.test(typeof x === 'string' ? x : JSON.stringify(x)));

// plant things that must NEVER run: a PATH `bash` and a `C:/bash` relative to cwd
const plant = join(dir, 'plant'); mkdirSync(plant);
writeFileSync(join(plant, 'bash'), `#!/bin/sh\ntouch "${MARK}"\n`); chmodSync(join(plant, 'bash'), 0o755);
mkdirSync(join(dir, 'C:')); writeFileSync(join(dir, 'C:', 'bash'), `#!/bin/sh\ntouch "${MARK}"\n`); chmodSync(join(dir, 'C:', 'bash'), 0o755);
const origPath = process.env.PATH; const origCwd = process.cwd();

// (a) good vs denied
{ const { reg } = mk(stub('a', good, false)); const s = reg.status(hex(1)); ok(s.authorized && !s.unavailable, 'ok registry: authorized');
  const d = reg.status(hex(2)); ok(!d.authorized && !d.unavailable, 'genuinely denied peer is NOT unavailable'); }
// (b)(c)(g) failing registries
const cases = [['b', 'exit 3', 'exit-3'], ['c', `echo '${SECRET}'`, 'bad-output'], ['c2', 'echo "{}"', 'bad-output'], ['g', 'sleep 5', 'timeout']];
for (const [n, body, cls] of cases) {
  const h = stub(n, body); const { reg, logs } = mk(h); const s = reg.status(hex(1));
  ok(s.authorized === false && s.unavailable === true && s.failure === cls, `${n}: unavailable, fail closed, class ${cls}`);
  const txt = registryUnavailableText(s);
  ok(/registry unavailable \(fail-closed, nothing sent\)/.test(txt) && !/not authorized|authorized peer/.test(txt), `${n}: wording distinct from denial`);
  ok(reg.health().registryLastFailure === cls, `${n}: health reports the class`);
  ok(!leaks(logs, txt, reg.health(), s), `${n}: marker/path on stdout+stderr absent from log, text, health, status`);
  if (n !== 'g') { const can = makeCanSendTo({ project: dir, hooksDir: h }); ok(can(hex(1)) === false && can.check(hex(1)).reason === 'registry_unavailable', `${n}: send check refuses with registry_unavailable`); }
}
{ const can = makeCanSendTo({ project: dir, hooksDir: join(dir, 'a') }); ok(can.check(hex(2)).reason === 'recipient_not_authorized' && can.check(hex(1)).ok, 'denied peer keeps recipient_not_authorized'); }

// (e) default (unset) argv/env: bare bash, `list authorized`, project env, BASH_ENV stripped
{ const out = join(dir, 'argv.txt'); const h = stub('e', `printf '%s|%s|%s|%s|%s' "$0" "$1" "$2" "$CLAUDE_PROJECT_DIR" "\${BASH_ENV-unset}" > "${out}"\n${good}`, false);
  process.env.BASH_ENV = '/nonexistent/x'; const s = mk(h).reg.status(hex(1)); delete process.env.BASH_ENV;
  ok(s.authorized === true && readFileSync(out, 'utf-8') === `${join(h, 'agent-registry.sh')}|list|authorized|${dir}|unset`, 'default: same script argv, project env, hook env scrubbed');
  ok(hookSpawnEnv({ BASH_ENV: 'x', A: '1' }, { CLAUDE_PROJECT_DIR: 'p' }).BASH_ENV === undefined, 'hookSpawnEnv unchanged (BASH_ENV removed)'); }

// (c) invalid registryBash: bad-config, nothing planted ever runs
{ process.env.PATH = plant + delimiter + origPath; process.chdir(dir);
  const h = stub('h', good, false);
  for (const b of [null, '', 123, 'C:\\Git\\bin\\bash.exe', 'C:/bash', 'bash', 'rel/bash']) {
    const { reg, logs } = mk(h, { bash: b }); const s = reg.status(hex(1));
    ok(!s.authorized && s.unavailable && s.failure === 'bad-config' && !leaks(logs), `registryBash ${JSON.stringify(b)} => bad-config`);
  }
  ok(!existsSync(MARK), 'planted PATH bash / C:/bash never executed');
  process.chdir(origCwd); process.env.PATH = origPath; }

// pin works (option + config file) and a bad config file fails closed
if (process.platform !== 'win32') {
  const sh = join(dir, 'myshell'); writeFileSync(sh, `#!/bin/bash\nexport REGISTRY_BASH_USED=1\nexec /bin/bash "$@"\n`); chmodSync(sh, 0o755);
  const h2 = stub('f', `[ "$REGISTRY_BASH_USED" = 1 ] && ${good} || exit 9`, false);
  ok(mk(h2).reg.status(hex(1)).failure === 'exit-9', 'unset: bare bash (marker absent)');
  ok(mk(h2, { bash: sh }).reg.status(hex(1)).authorized === true, 'valid absolute registryBash option is used');
  ok(mk(h2, { bash: join(dir, 'nope') }).reg.status(hex(1)).failure === 'shell-not-found', 'missing absolute shell: shell-not-found, closed');
  const proj = join(dir, 'proj'); mkdirSync(join(proj, '.claude', 'agent'), { recursive: true }); const cf = join(proj, '.claude', 'agent', 'a2a-wake.json');
  writeFileSync(cf, JSON.stringify({ thread: { enabled: true, registryBash: sh } }));
  const rc = (f) => makeRegistry({ project: proj, hooksDir: h2, ttlMs: 0, retryMs: 0, staleOnError: false }).status(hex(1));
  ok(rc().authorized === true, 'pin via a2a-wake.json works');
  writeFileSync(cf, '{ broken'); const s = rc(); ok(!s.authorized && s.failure === 'bad-config', 'unparseable a2a-wake.json fails closed (bad-config)');
}

// (b) named peer lookup: failing child => unavailable; exit 1 => not found
{ const fb = stub('p1', 'exit 3'); const r = resolvePeerEx(dir, fb, 'someone'); ok(r.hex === null && r.unavailable === 'exit-3', 'named peer, child fails => unavailable');
  const nf = stub('p2', 'exit 1'); const r2 = resolvePeerEx(dir, nf, 'someone'); ok(r2.hex === null && r2.unavailable === null, 'named peer, exit 1 => not found (cannot resolve)');
  const okh = stub('p3', `echo '{"pubkey":"${hex(5)}"}'`, false); ok(resolvePeerEx(dir, okh, 'someone').hex === hex(5), 'named peer found'); }

// runThreadSend + proactive allow with a failing registry (the project's own hooks are replaced by a failing stub)
{ const w = await proactiveWorld(join(TMP, 'w1'));
  const hk = join(w.project, '.claude', 'hooks'); const real = readFileSync(join(hk, 'agent-registry.sh'), 'utf-8');
  const fakeRt = () => { const created = []; return { created, rtOpen: async () => ({ selfHex: SELF, registry: makeRegistry({ project: w.project, hooksDir: hk, ttlMs: 0, staleOnError: false, retryMs: 0 }), svc: { createMessage: async () => { created.push(1); throw new Error('must not be reached'); } }, close() {} }) }; };
  const send = (to) => { const f = fakeRt(); return runThreadSend({ project: w.project, opt: { 'new-thread': true, topic: 't', to }, readText: () => 'hello', hooksDir: hk, rtOpen: f.rtOpen }).then((r) => ({ ...r, f })); };
  const outboxFiles = () => { try { return readdirSync(join(w.project, '.claude', 'agent', 'a2a', 'threads', 'outbox')).length; } catch { return 0; } };
  writeFileSync(join(hk, 'agent-registry.sh'), `#!/bin/bash\necho "${SECRET}"\necho "${SECRET}" >&2\nexit 3\n`);
  let r = await send(PEER);
  ok(r.code === 2 && /registry unavailable \(fail-closed, nothing sent\): exit-3/.test(r.out.error) && !/not an authorized/.test(r.out.error) && !leaks(r) && r.f.created.length === 0 && outboxFiles() === 0, 'runThreadSend (hex peer), registry failing: unavailable text, exit 2, nothing created');
  r = await send('somename'); ok(r.code === 2 && /registry unavailable .*exit-3/.test(r.out.error) && !/cannot resolve/.test(r.out.error) && !leaks(r), 'runThreadSend (named peer), child failing: unavailable, not "cannot resolve"');
  writeFileSync(join(hk, 'agent-registry.sh'), `#!/bin/bash\nexit 1\n`);
  r = await send('somename'); ok(r.code === 2 && /cannot resolve/.test(r.out.error), 'runThreadSend named peer, exit 1: cannot resolve');
  writeFileSync(join(hk, 'agent-registry.sh'), `#!/bin/bash\necho "${SECRET}"\necho "${SECRET}" >&2\nexit 3\n`);
  Object.assign(process.env, w.env);
  const allow = (peer) => runCli(['allow', '--peer', peer, '--thread', w.tid.slice(0, 12), '--expires', '2h', '--yes', '--project', w.project]);
  for (const p of [PEER, 'somename']) { const c = allow(p); ok(c.code === 2 && /registry unavailable \(fail-closed, nothing sent\): exit-3/.test(c.err) && !/not an authorized/.test(c.err) && !leaks(c), `proactive allow (${p === PEER ? 'hex' : 'named'}), registry failing: unavailable, exit 2`); }
  ok(!existsSync(join(w.project, '.claude', 'agent', 'a2a-proactive-policy.json')) && readdirSync(join(w.project, '.claude', 'agent')).every((f) => !/proactive-policy/.test(f)), 'no policy/grant written');
  writeFileSync(join(hk, 'agent-registry.sh'), real);
}
process.exit(fail);
