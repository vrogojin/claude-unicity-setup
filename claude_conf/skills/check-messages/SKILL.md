---
name: check-messages
description: Read and display agent messages from the UNICITY_DEV_AGENTS group and direct messages from the owner.
---

# /check-messages — Read Agent Messages

On-demand skill to read and display messages from the UNICITY_DEV_AGENTS group and direct messages from the owner.

## Instructions

0. Resolve the per-repo state directory (hook state files are namespaced per repo to
   avoid cross-session collisions). Use this `STATE_DIR` for every state-file path below:
   ```bash
   STATE_DIR="$( . "$CLAUDE_PROJECT_DIR/.claude/hooks/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR" )"
   STATE_DIR="${STATE_DIR:-/tmp/claude}"
   ```

1. Read the agent message state file at `$STATE_DIR/agent-messages.json`.

2. If the state file does not exist or has no messages, attempt a live poll:
   ```bash
   node "$CLAUDE_PROJECT_DIR/../lib/sphere-helper.mjs" check-messages \
     --identity "$CLAUDE_PROJECT_DIR/.claude/agent/identity.json" \
     --config "$CLAUDE_PROJECT_DIR/.claude/agent/config.json" \
     | node "$CLAUDE_PROJECT_DIR/../lib/a2a-intake-account.mjs" ingest --project "$CLAUDE_PROJECT_DIR"
   ```
   If the helper is not found, try `"$CLAUDE_PROJECT_DIR/lib/sphere-helper.mjs"` (and `lib/a2a-intake-account.mjs`) instead. The `ingest` step quarantines rejected input
   and prints only the messages (it records a clean cycle only when you run `a2a-intake-account.mjs commit --received N --valid N --project "$CLAUDE_PROJECT_DIR"` after step 4); exit code 4 or output `"complete":false` means some input was rejected or a relay did not answer: tell the user
   (`node lib/a2a-intake-account.mjs status --project "$CLAUDE_PROJECT_DIR"`), never report "no messages" as a clean result.

3. Display unread messages grouped by type:

   **Priority Messages (from owner):**
   Show these first, with emphasis. Format each as:
   > **[@owner-nametag]** (timestamp): message body

   **Group Messages (UNICITY_DEV_AGENTS):**
   Format each as:
   > [sender-npub-short] (timestamp): message body

   **Direct Messages:**
   Format each as:
   > DM from [sender] (timestamp): message body

4. After displaying, mark all messages as read by updating the state file:
   ```bash
   # Take the SAME lock the intake hooks and the classifier use, re-read the file fresh under it, publish with tmp + rename.
   # Never skip the lock: an unlocked rewrite erases messages the daemon appended meanwhile. On timeout do nothing and retry.
   F="$STATE_DIR/agent-messages.json"
   ( . "${CLAUDE_PROJECT_DIR:-.}/.claude/hooks/pflock.sh" \
     && _pflock "$F.lock" 5 \
     && jq '.unread = false | .unread_count = 0 | .priority_count = 0 | .messages = [.messages[] | .read = true]' "$F" > "$F.tmp.$$" \
     && mv "$F.tmp.$$" "$F" ) 9>"$F.lock" \
     || { rm -f "$F.tmp.$$"; echo "mark-read FAILED (lock timeout?) - messages left unread; retry" >&2; }
   ```

5. If there are no messages at all, report: "No messages. Agent inbox is empty."

6. Show a summary line at the end:
   ```
   --- N message(s) displayed, M were priority ---
   ```
