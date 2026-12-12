import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateStateProblems } from '../lib/a2a-private-state.mjs';
import { makePrivateWin } from './lib/win-private-dir.mjs';
const d = mkdtempSync(join(tmpdir(), 'diag-')); makePrivateWin(d); writeFileSync(join(d, 'c.json'), '{}'); mkdirSync(join(d, 'sub')); writeFileSync(join(d, 'sub', 'x'), '1');
for (let i = 0; i < 3; i++) { const t0 = Date.now(); const r = privateStateProblems([{ path: d, recurse: true }, { path: join(d, 'c.json') }]); console.log(`gate#${i}: ${Date.now() - t0}ms ${JSON.stringify(r)}`); }
const bad = mkdtempSync(join(tmpdir(), 'diag2-')); writeFileSync(join(bad, 'c.json'), '{}');
console.log('unprivate tmp subdir: ' + JSON.stringify(privateStateProblems([{ path: bad, recurse: true }])).slice(0, 600));
