// Test-only preload: right AFTER the reply CLI links its answer into session-answers, set the inbox record named by AFTER_LINK_INBOX to state AFTER_LINK_STATE
// (simulates the worker/operator moving the message between the CLI's link and its post-publication check).
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const orig = fs.linkSync;
fs.linkSync = function (a, b) {
  const r = orig.call(this, a, b);
  if (process.env.AFTER_LINK_INBOX && /session-answers\/[0-9a-f]{64}\.json$/.test(String(b))) { const j = JSON.parse(fs.readFileSync(process.env.AFTER_LINK_INBOX, 'utf-8')); j.state = process.env.AFTER_LINK_STATE; if (process.env.AFTER_LINK_ANSWER_SHA) j.events = [...(j.events || []), { stage: 'finished', answerSha: process.env.AFTER_LINK_ANSWER_SHA, cycle: (() => { try { const c = JSON.parse(fs.readFileSync(String(b), 'utf-8')).cycle; return c ? { inc: c.inc, gen: c.gen } : null; } catch { return null; } })() }]; fs.writeFileSync(process.env.AFTER_LINK_INBOX, JSON.stringify(j)); }
  return r;
};
syncBuiltinESMExports();
