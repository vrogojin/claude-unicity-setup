#!/bin/bash
# PreToolUse hook (Edit|Write): blocks writes to REPO CODE while the target
# file's OWN git worktree is on main/master — forcing a feature branch first.
#
# Worktree-aware: it resolves the branch of the worktree that actually contains
# the file being edited, NOT $CLAUDE_PROJECT_DIR (which is pinned to the shared
# main checkout). This fixes two false-blocks:
#   1. git-worktree agents correctly on a feature branch were blocked because
#      CLAUDE_PROJECT_DIR sat on main.
#   2. writes OUTSIDE any git repo (scratchpad, ~/.claude memory) were blocked.

INPUT=$(cat)
FILE=$(printf '%s' "$INPUT" | jq -r '.tool_input.file_path // .tool_input.path // empty' 2>/dev/null)

# On Windows (Git Bash) the path arrives backslash-spelled. `dirname` then returns "." and
# the worktree lookup below inspects the wrong repository, so the guard reads "allowed" for
# every file. Normalize once here (bash 3.2-safe pattern substitution).
# Only on Windows shells or for Windows-form paths (drive `C:\` / UNC `\\`): on POSIX a backslash is a
# legal filename character, so rewriting it would make the guard resolve a different path than the write.
case "${BRANCH_GUARD_UNAME:-$(uname -s 2>/dev/null)}" in
  MINGW*|MSYS*|CYGWIN*) FILE=${FILE//\\//} ;;
  *) case "$FILE" in
       [A-Za-z]:\\*|\\\\*) FILE=${FILE//\\//} ;;
     esac ;;
esac

# Branch of the worktree containing $1 (walk up to an existing dir first, since
# a Write target may not exist yet). Empty if the path is not inside a git repo.
branch_of() {
  local d="$1"
  while [ -n "$d" ] && [ ! -d "$d" ] && [ "$d" != "/" ]; do d=$(dirname "$d"); done
  [ -d "$d" ] || return 1
  git -C "$d" rev-parse --abbrev-ref HEAD 2>/dev/null
}

if [ -n "$FILE" ]; then
  BRANCH=$(branch_of "$(dirname "$FILE")")
  # Not inside any git repo (scratchpad, ~/.claude memory, /tmp) → always allow.
  [ -z "$BRANCH" ] && exit 0
else
  # No file path in the payload (unexpected for Edit|Write) → fall back to the
  # project dir's branch so the guard still fires on main.
  BRANCH=$(git -C "$CLAUDE_PROJECT_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null)
fi

if [ "$BRANCH" = "main" ] || [ "$BRANCH" = "master" ]; then
  jq -n --arg reason "You are on '$BRANCH'. Create a feature branch before writing code: git checkout -b <branch-name> main" '{
    "decision": "block",
    "reason": $reason
  }'
  exit 0
fi

exit 0
