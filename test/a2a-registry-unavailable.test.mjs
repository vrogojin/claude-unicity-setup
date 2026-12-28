// Registry unavailable vs denied: distinct wording, bounded sanitized failure class, optional explicit registryBash (fail closed).
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRegistry, makeCanSendTo, registryFailureClass, registryUnavailableText } from '../lib/a2a-thread-runtime.mjs';

let fail = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}: ${m}`); if (!c) fail = 1; };
const dir = mkdtempSync(join(tmpdir(), 'thr-unav-'));
const hex = (i) => i.toString(16).padStart(64, '0');
const SECRET = 'SECRET-TOKEN-xyz123 /very/secret/path';
const stub = (name, body) => { const h = join(dir, name); mkdirSync(h); writeFileSync(join(h, 'agent-registry.sh'), `#!/bin/bash\necho "${SECRET}" >&2\n${body}\n`); return h; };
const good = `echo '[{"pubkey":"${hex(1)}","status":"authorized","capabilities":["chat"]}]'`;
const mk = (h, extra = {}) => { const logs = []; return { logs, reg: makeRegistry({ project: dir, hooksDir: h, ttlMs: 0, staleOnError: false, retryMs: 0, callTimeoutMs: 800, log: (m) => logs.push(m), ...extra }) }; };
const leaks = (...xs) => xs.flat().some((x) => /SECRET|very\/secret/.test(JSON.stringify(x)));

// class mapping (pure)
ok(registryFailureClass({ status: 3221225794 }) === 'helper-start-failed-0xC0000142', '3221225794 -> 0xC0000142 class');
ok(registryFailureClass({ status: '0xC0000142' }) === 'helper-start-failed-0xC0000142', 'hex string form');
ok(registryFailureClass({ status: -1073741502 }) === 'helper-start-failed-0xC0000142', 'signed form');
ok(registryFailureClass({ code: 'ETIMEDOUT' }) === 'timeout' && registryFailureClass({ killed: true }) === 'timeout', 'timeout');
ok(registryFailureClass({ code: 'ENOENT' }) === 'shell-not-found', 'ENOENT');
ok(registryFailureClass(new SyntaxError('x /secret/p')) === 'bad-output', 'parse error');
ok(registryFailureClass({ status: 7, message: SECRET }) === 'exit-7', 'exit-n');
ok(registryFailureClass(new Error(SECRET)) === 'error' && registryFailureClass(null) === 'error', 'other -> error');

// (a) good
{ const { reg } = mk(stub('a', good)); const s = reg.status(hex(1)); ok(s.authorized && !s.unavailable, 'ok registry: authorized');
  const d = reg.status(hex(2)); ok(!d.authorized && !d.unavailable, 'genuinely denied peer is NOT unavailable'); }
// (b) non-zero, (c) garbage, (d) timeout
const cases = [['b', 'exit 3', 'exit-3'], ['c', 'echo garbage', 'bad-output'], ['c2', 'echo "{}"', 'bad-output'], ['d', 'sleep 5', 'timeout']];
for (const [n, body, cls] of cases) {
  const h = stub(n, body); const { reg, logs } = mk(h); const s = reg.status(hex(1));
  ok(s.authorized === false && s.unavailable === true && s.failure === cls, `${n}: unavailable, fail closed, class ${cls}`);
  const txt = registryUnavailableText(s);
  ok(/registry unavailable \(fail-closed, nothing sent\)/.test(txt) && !/not authorized|authorized peer/.test(txt), `${n}: wording is distinct from denial`);
  ok(reg.health().registryLastFailure === cls, `${n}: health reports the class`);
  ok(!leaks(logs, txt, reg.health(), s), `${n}: no stderr/path leak`);
  const can = makeCanSendTo({ project: dir, hooksDir: h });
  ok(can(hex(1)) === false && can.check(hex(1)).reason === 'registry_unavailable', `${n}: send check refuses with registry_unavailable`);
}
// denied peer keeps original reason
{ const can = makeCanSendTo({ project: dir, hooksDir: join(dir, 'a') }); ok(can.check(hex(2)).reason === 'recipient_not_authorized' && can.check(hex(1)).ok, 'denied peer keeps recipient_not_authorized'); }

// registryBash
{ const h = stub('e', good);
  const bad = [ 'bash', '', 'rel/bash', 5, 'C:rel', '/abs/with\0nul' ];
  for (const b of bad) { const { reg, logs } = mk(h, { bash: b }); const s = reg.status(hex(1)); ok(!s.authorized && s.unavailable && s.failure === 'bad-config' && !leaks(logs), `invalid registryBash ${JSON.stringify(b)} fails closed (bad-config), no PATH fallback`); }
  if (process.platform !== 'win32') {
    const sh = join(dir, 'myshell'); writeFileSync(sh, `#!/bin/bash\nexport REGISTRY_BASH_USED=1\nexec /bin/bash "$@"\n`); chmodSync(sh, 0o755);
    const h2 = stub('f', `[ "$REGISTRY_BASH_USED" = 1 ] && ${good} || exit 9`);
    ok(mk(h2).reg.status(hex(1)).failure === 'exit-9', 'unset: bare bash (marker absent) — default path unchanged');
    ok(mk(h2, { bash: sh }).reg.status(hex(1)).authorized === true, 'valid absolute registryBash is used');
    ok(mk(h2, { bash: join(dir, 'nope') }).reg.status(hex(1)).failure === 'shell-not-found', 'absolute but missing shell: shell-not-found, closed');
  }
}
// config-driven: thread.registryBash in a2a-wake.json (present but invalid => bad-config)
{ const proj = join(dir, 'proj'); mkdirSync(join(proj, '.claude', 'agent'), { recursive: true });
  writeFileSync(join(proj, '.claude', 'agent', 'a2a-wake.json'), JSON.stringify({ thread: { enabled: true, registryBash: 'bash' } }));
  const s = makeRegistry({ project: proj, hooksDir: join(dir, 'a'), ttlMs: 0, retryMs: 0 }).status(hex(1));
  ok(s.unavailable === true && s.failure === 'bad-config', 'config registryBash (relative) => bad-config, closed'); }
process.exit(fail);
