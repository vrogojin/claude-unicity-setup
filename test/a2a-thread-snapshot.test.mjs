// Registry snapshot resilience: oversize output, stale-while-error, fail-closed when never good, recovery, revocation.
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRegistry } from '../lib/a2a-thread-runtime.mjs';

let fail = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}: ${m}`); if (!c) fail = 1; };
const dir = mkdtempSync(join(tmpdir(), 'thr-snap-'));
const hooks = join(dir, 'hooks'); const data = join(dir, 'data.json'); const mode = join(dir, 'fail');
mkdirSync(hooks);
writeFileSync(join(hooks, 'agent-registry.sh'), `#!/bin/bash\n[ -e "${mode}" ] && exit 3\ncat "${data}"\n`);
const hex = (i) => i.toString(16).padStart(64, '0');
const mk = (n, intro) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ pubkey: hex(i + 1), status: 'authorized', capabilities: ['chat'], intro })));
let t = 1000; const logs = [];
const reg = makeRegistry({ project: dir, hooksDir: hooks, now: () => t, ttlMs: 10000, staleMaxMs: 600000, retryMs: 2000, log: (m) => logs.push(m) });

writeFileSync(mode, '');
ok(reg.status(hex(1)).authorized === false, 'never-good failure is closed');
rmSync(mode);

const big = mk(200, '😀'.repeat(2000));
writeFileSync(data, big);
ok(Buffer.byteLength(big) > 1.3e6, `fixture is oversize (${Buffer.byteLength(big)} bytes)`);
t += 2500;
ok(reg.status(hex(200)).authorized === true && reg.authorizedKeys().size === 200, 'oversize registry output yields the full map');

writeFileSync(data, mk(3, '')); writeFileSync(mode, '');
t += 11000;
ok(reg.status(hex(200)).authorized === true, 'failing refresh keeps the stale map');
t += 3000; reg.status(hex(1));
ok(logs.length === 2 && reg.health().registryRefreshFailures >= 3, 'warning logged once per streak (counts only)');
ok(reg.health().registrySnapshotAgeMs > 10000, 'snapshot age reported');

t += 700000;
ok(reg.status(hex(1)).authorized === false, 'stale snapshot older than the cap fails closed');

rmSync(mode); t += 2500;
ok(reg.status(hex(1)).authorized === true && reg.status(hex(200)).authorized === false, 'recovery after the registry returns (retry sooner than a TTL); revoked peer dropped');
writeFileSync(data, mk(1, '')); t += 10001;
ok(reg.status(hex(2)).authorized === false && reg.status(hex(1)).authorized === true, 'revocation honoured within the TTL on success');

rmSync(dir, { recursive: true, force: true });
process.exit(fail);
