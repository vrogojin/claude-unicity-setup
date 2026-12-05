// Test-only preload (node --import): makes the bridge lock directory look unwritable (as a Claude Code sandbox makes ~/.local/state; running as root defeats chmod).
// It patches BridgeStore.prototype.withBoth in THIS process only - production code carries no environment switch for it.
import { BridgeStore } from '../../lib/a2a-bridge-lib.mjs';
BridgeStore.prototype.withBoth = function () { throw Object.assign(new Error('EACCES: simulated unwritable bridge lock directory'), { code: 'EACCES', lockUnavailable: true }); };
