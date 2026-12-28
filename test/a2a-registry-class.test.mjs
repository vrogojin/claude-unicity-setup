// Pure/portable part: failure classification, registryBash validation (native-platform absolute check), config-file handling. No bash needed.
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registryFailureClass, registryShell, registryUnavailableText } from '../lib/a2a-thread-runtime.mjs';

let fail = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}: ${m}`); if (!c) fail = 1; };
ok(registryFailureClass({ status: 3221225794 }) === 'helper-start-failed-0xC0000142', '3221225794 -> 0xC0000142 class');
ok(registryFailureClass({ status: '0xC0000142' }) === 'helper-start-failed-0xC0000142', 'hex string form');
ok(registryFailureClass({ status: -1073741502 }) === 'helper-start-failed-0xC0000142', 'signed form');
ok(registryFailureClass({ code: 'ETIMEDOUT' }) === 'timeout' && registryFailureClass({ killed: true }) === 'timeout', 'timeout');
ok(registryFailureClass({ code: 'ENOENT' }) === 'shell-not-found', 'ENOENT');
ok(registryFailureClass(new SyntaxError('x /secret/p')) === 'bad-output', 'parse error');
ok(registryFailureClass({ status: 7, message: 'SECRET' }) === 'exit-7', 'exit-n');
ok(registryFailureClass(new Error('SECRET /p')) === 'error' && registryFailureClass(null) === 'error', 'other -> error');
ok(/^registry unavailable \(fail-closed, nothing sent\): timeout$/.test(registryUnavailableText({ failure: 'timeout' })) && !/authorized/.test(registryUnavailableText({})), 'unavailable text never says authorized');

const dir = mkdtempSync(join(tmpdir(), 'thr-class-'));
const proj = (name, content) => { const p = join(dir, name); mkdirSync(join(p, '.claude', 'agent'), { recursive: true }); if (content !== undefined) writeFileSync(join(p, '.claude', 'agent', 'a2a-wake.json'), content); return p; };
const abs = process.execPath;
// explicit option
ok(registryShell(proj('none'), undefined).bash === 'bash', 'absent option + no config file => bare bash');
ok(registryShell(dir, abs).bash === abs, 'valid native absolute path accepted');
const bads = [null, '', 123, {}, [], 'bash', 'rel/bash', './bash', 'C:rel', `${abs}\0x`, ...(process.platform === 'win32' ? ['/posix/only'] : ['C:\\Git\\bin\\bash.exe', 'C:/bash', '\\\\server\\share\\bash'])];
for (const b of bads) ok(registryShell(dir, b).bad === true, `invalid registryBash ${JSON.stringify(b)} => bad-config (no fallback)`);
// config file
ok(registryShell(proj('c1', JSON.stringify({ thread: { registryBash: abs } })), undefined).bash === abs, 'config pin (valid absolute) is used');
ok(registryShell(proj('c2', JSON.stringify({ thread: { enabled: true } })), undefined).bash === 'bash', 'config without the key => bare bash');
ok(registryShell(proj('c3', JSON.stringify({ thread: { registryBash: null } })), undefined).bad === true, 'config null => bad-config');
ok(registryShell(proj('c4', JSON.stringify({ thread: { registryBash: 'bash' } })), undefined).bad === true, 'config relative => bad-config');
ok(registryShell(proj('c5', '{ not json'), undefined).bad === true, 'unparseable a2a-wake.json fails closed');
ok(registryShell(proj('c6', '[]'), undefined).bad === true, 'non-object a2a-wake.json fails closed');
{ const p = proj('c7'); mkdirSync(join(p, '.claude', 'agent', 'a2a-wake.json')); ok(registryShell(p, undefined).bad === true, 'unreadable a2a-wake.json (a directory) fails closed'); }
process.exit(fail);
