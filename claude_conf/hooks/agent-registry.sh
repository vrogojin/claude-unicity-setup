#!/bin/bash
# agent-registry.sh — authorized-agents registry: single source of truth for
# WHO a remote Claude agent is (cryptographic pubkey) and WHAT it may ask us to do
# (explicit capability grants). DEFAULT-DENY throughout.
#
# Dual-use:
#   • Sourced by hooks (classify-inbound.sh, check-diagnostics.sh) for lookups.
#   • Run as a CLI by the owner-facing skills (/authorize-agent, /deny-agent,
#     /list-agents, /dm-agent) to mutate the registry.
#
# IDENTITY MODEL — the registry is keyed by the sender's **pubkey** (the hex string
# the daemon writes as `.from` on each message), because the pubkey is the only
# thing a remote cannot spoof. `unicityName` is a *claimed* label (from the intro
# text, or owner-assigned) and is NEVER the security boundary. A lookup query may be
# a pubkey hex, an npub, a unicityName, or a short hex prefix — but authorization is
# always recorded against the pubkey key.
#
# SECURITY POSTURE: absent key ⇒ unknown ⇒ pending ⇒ NEVER acted upon. Only an entry
# with status=="authorized" AND the specific capability in `capabilities` clears the
# gate — and destructive/outward capabilities still honor normal owner-confirmation.
#
# The registry file is runtime state, kept OUT of git (lives under the gitignored
# .claude/ tree, override with AGENT_REGISTRY_FILE). It self-initializes empty
# (default-deny) on first access, so the whole system is INERT-safe: an empty
# registry queues everything for owner authorization and does nothing else.
set -uo pipefail

# --- Portable advisory file lock (bug: macOS/BSD ships no flock(1)) ---------------
# Prefer the real flock(1) when present → byte-identical behavior on Linux. When it
# is absent (notably macOS), fall back to an exclusive-create lock FILE made with bash's
# own noclobber redirection (open O_EXCL: no external binary; NOT mkdir, which uutils
# coreutils does not make exclusive). The lock file auto-releases
# when the calling (sub)shell exits, mirroring flock's fd-close semantics — so callers
# keep the existing `( _pflock "$lock" [timeout]; … ) 9>"$lock"` subshell form
# unchanged. `PFLOCK_FORCE_MKDIR=1` forces the fallback path (used by tests on Linux).
if ! declare -f _pflock >/dev/null 2>&1; then
# Exclusive create WITHOUT any external tool: bash's noclobber redirection is open(O_CREAT|O_EXCL), atomic on every platform. Do NOT use `mkdir`
# for mutual exclusion: uutils coreutils (the default on Ubuntu 25.10+) lets several concurrent `mkdir` of the same path ALL succeed.
_pflock_create() { ( set -C; : > "$1" ) 2>/dev/null; }
_pflock() {  # _pflock <lockfile> [timeout_s]  — call inside a `( … ) 9>"$lockfile"` subshell
  local lf="${1:-}" to="${2:-5}"
  if [ -z "${PFLOCK_FORCE_MKDIR:-}" ] && command -v flock >/dev/null 2>&1; then
    flock -w "$to" 9            # real flock on the inherited fd 9
    return
  fi
  local d="${lf}.lk" g="${lf}.lk.steal" hp hp2 ino ino2 deadline now own0="" own_ino="" gd0="" stale nap=0.05
  # Use a sub-second nap where the platform's sleep supports it (BSD/GNU do — and this path only runs where flock is absent, i.e. macOS/BSD);
  # fall back to 1s on a strict POSIX sleep. Coarse 1s naps would throttle throughput to ~1 acquire/sec and make contended waiters time out.
  sleep 0.05 2>/dev/null || nap=1
  deadline=$(( $(date +%s) + to ))
  while ! _pflock_create "$d"; do
    now=$(date +%s); stale=0; hp=""; ino=""
    [ -e "$g" ] || gd0=""
    [ -f "$d" ] && hp="$(cat "$d" 2>/dev/null || true)"
    if [ -n "$hp" ]; then
      own0=""; own_ino=""
      kill -0 "$hp" 2>/dev/null || stale=1                       # recorded holder is gone (crashed)
    elif [ -e "$d" ]; then
      # No pid yet. A live holder writes it within milliseconds; a holder that died between create and the pid write leaves an empty lock file.
      # Treat it as stale only after the SAME file (inode) has been seen empty for 3 s, so a quick succession of fresh holders is not mistaken for it.
      ino="$(ls -i "$d" 2>/dev/null | awk '{print $1}')"
      if [ -n "$ino" ] && [ "$ino" = "$own_ino" ]; then [ $(( now - own0 )) -ge 3 ] && stale=1; else own0=$now; own_ino=$ino; fi
    fi
    if [ "$stale" = 1 ]; then
      # Only ONE contender at a time may remove a lock (steal guard), and it re-verifies under the guard that the file is still the very same
      # stale one. A holder removes its own lock (EXIT trap) before its pid disappears, and a third process may re-acquire in between; without
      # the guard + re-check, a contender holding an old verdict would delete that live lock (two holders at once).
      if _pflock_create "$g"; then
        hp2=""; [ -f "$d" ] && hp2="$(cat "$d" 2>/dev/null || true)"
        ino2="$(ls -i "$d" 2>/dev/null | awk '{print $1}')"
        if [ "$hp2" = "$hp" ]; then
          if [ -n "$hp" ]; then kill -0 "$hp" 2>/dev/null || rm -f "$d" 2>/dev/null || true          # still the same dead holder
          elif [ -n "$ino2" ] && [ "$ino2" = "$own_ino" ]; then rm -f "$d" 2>/dev/null || true; fi    # still the same empty lock file
        fi
        own0=""; own_ino=""
        rm -f "$g" 2>/dev/null || true
        continue
      fi
      # the guard exists: its owner is stealing right now, or died doing so (stuck guard recovered after 3 s of continuous sight)
      [ -n "$gd0" ] || gd0=$now
      if [ $(( now - gd0 )) -ge 3 ]; then rm -f "$g" 2>/dev/null || true; gd0=""; fi
    fi
    [ "$(date +%s)" -ge "$deadline" ] && return 1
    sleep "$nap"
  done
  # record the REAL holder: inside a ( … ) subshell $$ is the PARENT shell's pid (still alive if only the subshell dies), which would make the lock
  # un-stealable; `sh -c 'echo $PPID'` yields the subshell's own pid on bash 3.2 (no $BASHPID) and BSD alike.
  sh -c 'echo $PPID' >| "$d" 2>/dev/null || true
  trap 'rm -f "'"$d"'" 2>/dev/null || true' EXIT   # auto-release on subshell exit
  return 0
}
fi

# --- Canonical capability enum ---------------------------------------------------
# Extend here (and in docs/agent-coordination.md). Each capability is a single
# lowercase token. Destructive/outward capabilities are additionally listed in
# AGENT_CAPS_DESTRUCTIVE so enforcement layers can require owner-confirmation.
#
# team-coordinate / task-bid / knowledge-share power the self-organizing team protocol
# (Contract-Net over A2A — see docs/team-coordination.md). They are NON-destructive: they
# let an authorized peer PARTICIPATE (invite/cfp/award/progress/snapshot/lease → coordinate;
# bid/result → task-bid; kb.publish → knowledge-share). The actual work a team task drives
# still passes through the normal capability-scoped processor + owner-confirmation, so a
# team award can never itself trigger a rebuild/merge unattended.
#
# self-directed / consult / claim-area power the REMOTE-AGENT coordination protocol
# (autonomous peers coordinating with our coordinator — see
# docs/team-coordination-remote-agents.md). Also NON-destructive: announce initiatives →
# self-directed; consult threads + conflict reconciliation (request/advise/ack/
# commit_done, conflict.open/resolve) → consult; the awareness/claim/negotiate fabric
# (work.intent/status who's-on-this broadcasts, ADVISORY area claims/acks/heartbeats,
# split.propose/agree partitions) → claim-area. Claims are soft — they never forbid
# parallel work — and a consult can ASK us to apply matching changes on our side, but
# applying them still runs the normal local workflow with admin confirmation.
AGENT_CAPABILITIES="read-status chat dev-advice rebuild-reload-service review-merge-pr team-coordinate task-bid knowledge-share self-directed consult claim-area deck"
AGENT_CAPS_DESTRUCTIVE="rebuild-reload-service review-merge-pr"

# --- Registry path resolution ----------------------------------------------------
# Precedence: explicit override → CLAUDE_PROJECT_DIR → derive from this script's dir.
# Daemon-invoked hooks lack CLAUDE_PROJECT_DIR, so fall back to <hooks>/../agent/.
_ar_registry_path() {
  if [ -n "${AGENT_REGISTRY_FILE:-}" ]; then
    printf '%s' "$AGENT_REGISTRY_FILE"; return 0
  fi
  if [ -n "${CLAUDE_PROJECT_DIR:-}" ]; then
    printf '%s' "$CLAUDE_PROJECT_DIR/.claude/agent/agent-registry.json"; return 0
  fi
  local self_dir
  self_dir="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
  if [ -n "$self_dir" ]; then
    printf '%s' "$self_dir/../agent/agent-registry.json"; return 0
  fi
  printf '%s' "./.claude/agent/agent-registry.json"
}

AGENT_REGISTRY_FILE="$(_ar_registry_path)"

# Project root used for the config / inbox paths. CLAUDE_PROJECT_DIR when set; otherwise DERIVED FROM THE REGISTRY FILE LOCATION
# (<project>/.claude/agent/agent-registry.json -> <project>), the same fallback _ar_registry_path uses, so a terminal run
# (no CLAUDE_PROJECT_DIR) reads the same project it writes. Only if the registry sits elsewhere (override) does it fall back to $PWD.
_ar_project_root() {
  if [ -n "${CLAUDE_PROJECT_DIR:-}" ]; then printf '%s' "$CLAUDE_PROJECT_DIR"; return 0; fi
  local d p
  d="$(CDPATH= cd "$(dirname "$AGENT_REGISTRY_FILE")" 2>/dev/null && pwd || true)"   # LOGICAL path (no -P): a symlinked .claude/agent must not move the root to the link target
  if [ -n "$d" ] && [ "$(basename "$d")" = agent ]; then
    p="$(dirname "$d")"
    if [ "$(basename "$p")" = .claude ]; then dirname "$p"; return 0; fi
  fi
  printf '%s' "$PWD"
}

# --- Atomic, locked read-modify-write --------------------------------------------
_ar_now() { date -u +"%Y-%m-%dT%H:%M:%SZ"; }

# Init-if-missing, WITHOUT ever overwriting: callers that mutate run it INSIDE the write lock (so a concurrent first write can never be erased);
# publication is a complete temp file + atomic no-replace link/rename. Readers never call it (a missing registry reads as empty).
_AR_EMPTY='{"version":1,"updated_at":"","agents":{}}'
_ar_init_locked() {
  local f="$AGENT_REGISTRY_FILE" t
  [ -f "$f" ] && return 0
  t="$f.init.$$"
  printf '%s\n' "{\"version\":1,\"updated_at\":\"$(_ar_now)\",\"agents\":{}}" > "$t" 2>/dev/null || { rm -f "$t" 2>/dev/null; return 1; }
  chmod 600 "$t" 2>/dev/null || true
  if [ "${A2A_FORCE_NO_LINK:-}" = 1 ] || ! ln "$t" "$f" 2>/dev/null; then
    # no hard links (vboxsf/FUSE) or A2A_FORCE_NO_LINK=1: exclusive create of the final name (noclobber); never replaces an existing file
    [ -f "$f" ] || ( set -C; cat "$t" > "$f" ) 2>/dev/null
  fi
  rm -f "$t" 2>/dev/null || true
  [ -f "$f" ]
}

# Explicit initializer (the `ensure` command): takes the write lock, then creates the file if (and only if) it is still missing.
_ar_ensure() {
  local f="$AGENT_REGISTRY_FILE" lock
  mkdir -p "$(dirname "$f")" 2>/dev/null || true
  [ -f "$f" ] && return 0
  lock="$f.lock"
  ( _pflock "$lock" 5 2>/dev/null || { echo "agent-registry: lock timeout initializing $f" >&2; exit 75; }
    _ar_init_locked ) 9>"$lock"
}

# _ar_write <jq-filter> [jq-args...] : apply filter to the registry atomically UNDER the write lock.
# Returns 75 on lock timeout (never runs the critical section unlocked), 3 when the filter raised DENIED_STICKY, 1 otherwise.
_ar_write() {
  mkdir -p "$(dirname "$AGENT_REGISTRY_FILE")" 2>/dev/null || true
  local f="$AGENT_REGISTRY_FILE" filter="$1"; shift
  local lock="$f.lock" tmp="$f.tmp.$$"
  (
    _pflock "$lock" "${AR_LOCK_TIMEOUT:-5}" 2>/dev/null || { echo "agent-registry: lock timeout on $f — NOT written" >&2; exit 75; }
    _ar_init_locked || { echo "agent-registry: cannot initialize $f" >&2; exit 74; }
    if jq "$@" "$filter" "$f" > "$tmp" 2>"$tmp.err"; then
      # counts-only eviction notices emitted by a filter via debug("AR_EVICT ...") (never any key, name or message text)
      grep -o 'AR_EVICT reserve=[0-9]* total=[0-9]*' "$tmp.err" 2>/dev/null | head -1 | sed 's/^AR_EVICT/agent-registry: pending cap evicted from the reserved slice:/' >&2 || true
      rm -f "$tmp.err" 2>/dev/null || true
      mv "$tmp" "$f" || { rm -f "$tmp" 2>/dev/null || true; exit 74; }
    else
      local rc=1
      grep -q 'DENIED_STICKY' "$tmp.err" 2>/dev/null && rc=3
      grep -q 'PENDING_CAP_FULL' "$tmp.err" 2>/dev/null && rc=6
      rm -f "$tmp" "$tmp.err" 2>/dev/null || true
      exit "$rc"
    fi
  ) 9>"$lock"
}

# _ar_snapshot: read the registry ONCE into $_AR_SNAP and validate that SAME copy (so a read error can never be diagnosed by a LATER,
# different read). Returns 0 = usable (a missing file is an empty registry), 5 = read error (unreadable, directory, broken symlink,
# empty file, invalid JSON or wrong shape). Callers then set _AR_USE_SNAP=1 so _ar_read/_ar_resolve_key query the snapshot.
_ar_snapshot() {
  _AR_SNAP=""
  local f="$AGENT_REGISTRY_FILE"
  if [ -e "$f" ] || [ -L "$f" ]; then
    [ -f "$f" ] && [ -r "$f" ] || return 5
    _AR_SNAP="$(cat "$f" 2>/dev/null)" || return 5
    [ -n "$_AR_SNAP" ] || return 5
    printf '%s' "$_AR_SNAP" | jq -s -e 'length == 1 and (.[0] | type == "object") and ((.[0].agents // null) | type == "object")' >/dev/null 2>&1 || return 5   # exactly ONE document
  else
    _AR_SNAP="$_AR_EMPTY"
  fi
  return 0
}

_ar_read() {  # _ar_read [jq-opts...] <jq-filter>  — filter is the LAST argument; a missing registry reads as empty (no unlocked init)
  local args=( "$@" ) n
  n=${#args[@]}
  [ "$n" -ge 1 ] || return 1
  local filter="${args[$((n-1))]}"
  unset 'args[$((n-1))]'
  if [ "${_AR_USE_SNAP:-0}" = 1 ]; then
    printf '%s' "$_AR_SNAP" | jq ${args[@]+"${args[@]}"} "$filter" 2>/dev/null
  elif [ -f "$AGENT_REGISTRY_FILE" ]; then
    jq ${args[@]+"${args[@]}"} "$filter" "$AGENT_REGISTRY_FILE" 2>/dev/null
  else
    printf '%s' "$_AR_EMPTY" | jq ${args[@]+"${args[@]}"} "$filter" 2>/dev/null
  fi
}

# --- Identity = the transport pubkey ONLY ----------------------------------------------
# Every string a PEER chooses (claimed name, envelope `from`, claimed npub) is untrusted
# display text. Resolution of an owner command therefore goes: exact full key (64 hex, never
# by name) > unique key PREFIX for hex-looking queries (>=8 hex) > canonical LABEL (a label shared
# by MORE THAN ONE entry is always AMBIGUOUS: no verified-wins preference, the owner must use
# the public key) > short key prefix. Stored npub text is never consulted.
#
# Shared jq helpers. `norm`: lowercase, control characters -> removed (tab/newline/CR become a
# space first), whitespace collapsed + trimmed. `lbl`: the ONE canonical display label of an
# entry = normalised unicityName, else the label derived from a "teammate: <name>" note (what
# onboard-teammate.sh writes) — used by resolution, find-name, impersonation detection, list.
_AR_JQ_DEFS='
def norm: (. // "") | tostring | ascii_downcase | explode
  | map(if . == 9 or . == 10 or . == 13 then 32 else . end)
  | map(select(. > 31 and . != 127)) | implode
  | gsub("\\s+"; " ") | gsub("^ | $"; "");
def dlbl: ((.unicityName // "") | tostring) as $u
  | if $u != "" then $u
    else ((.note // "") | tostring | if startswith("teammate: ") then (ltrimstr("teammate: ") | split(" — ")[0]) else "" end) end;
def lbl: dlbl | norm;
def hexlike: test("^[0-9a-fA-F]{8,}$");
# vmap: ONE pass label -> first VERIFIED (non-pending) key. impm: impersonation lookup for an
# entry against that map (O(1) per entry; never rescans the registry).
def vmap($a): reduce ($a | to_entries[]) as $x ({};
  if ($x.value.status // "pending") != "pending"
  then (($x.value | lbl) as $l | if $l != "" and (.[$l] == null) then .[$l] = $x.key else . end)
  else . end);
def impm($m; $e): if ($e.status // "pending") != "pending" then ""
  else (($e | lbl) as $l | if $l == "" then "" else ($m[$l] // "") end) end;
'

# Prints the resolved pubkey KEY, or the sentinel "__AMBIGUOUS__" when a prefix/NAME matches
# more than one distinct key. Nothing (exit 1) when there is no match.
_ar_resolve_key() {
  local q="$1"
  [ -n "$q" ] || return 1
  # An npub query is resolved by the KEY it decodes to — NEVER by the stored npub text,
  # which a peer controls. A non-decodable npub matches nothing.
  case "$q" in
    npub1*) q="$(_ar_npub_to_hex "$q" 2>/dev/null || true)"; [ -n "$q" ] || return 1;;
  esac
  local _rk _rkrc
  _rk="$({ if [ "${_AR_USE_SNAP:-0}" = 1 ]; then printf '%s' "$_AR_SNAP"; elif [ -f "$AGENT_REGISTRY_FILE" ]; then cat "$AGENT_REGISTRY_FILE"; else printf '%s' "$_AR_EMPTY"; fi; } 2>/dev/null | jq -r --arg q "$q" "$_AR_JQ_DEFS"'
    .agents as $a
    | ($q | ascii_downcase) as $ql
    | ($q | norm) as $qn
    | def one($l): if ($l | length) == 1 then $l[0] elif ($l | length) > 1 then "__AMBIGUOUS__" else empty end;
      def byname:
        one([ $a | to_entries[] | select(($qn != "") and (.value | lbl) == $qn) | .key ] | unique);
      def byprefix: one([ $a | keys[] | select(ascii_downcase | startswith($ql)) ] | unique);
    if ($ql | test("^[0-9a-f]{64}$")) then
      ( [ $a | keys[] | select(ascii_downcase == $ql) ] | first // empty )
    elif ($q | hexlike) then
      ( [ $a | keys[] | select(ascii_downcase | startswith($ql)) ] | unique ) as $pre
      | if ($pre | length) > 0 then one($pre) else byname end
    else
      ( byname // byprefix )
    end
  ' 2>/dev/null)"; _rkrc=$?
  # jq's own status is kept (a jq failure => 5, distinct from "no match" => empty, 0) for callers that must tell them apart.
  [ "$_rkrc" = 0 ] || return 5
  printf '%s\n' "$_rk" | head -1
}

# _ar_ambig_msg <query> : stderr explanation for an ambiguous query, listing each candidate's
# FULL public key + status so the owner can copy the one they mean.
_ar_ambig_msg() {
  local q="$1"
  echo "ERR: '$q' is ambiguous (more than one registry entry matches — possible impersonation). Use the PUBLIC KEY (64 hex) or npub, not the name. Candidates:" >&2
  { if [ -f "$AGENT_REGISTRY_FILE" ]; then cat "$AGENT_REGISTRY_FILE"; else printf '%s' "$_AR_EMPTY"; fi; } 2>/dev/null | jq -r --arg q "$q" "$_AR_JQ_DEFS"'
    ($q | norm) as $qn | ($q | ascii_downcase) as $ql
    | .agents | to_entries[]
    | select((($qn != "") and (.value | lbl) == $qn) or ($ql != "" and (.key | ascii_downcase | startswith($ql))))
    | "  " + .key + "  (" + (.value.status // "pending") + ")"' 2>/dev/null | head -20 >&2
  return 0
}

# _ar_derive_npubs : stdin = JSON (array of entries, or one entry object, each with a
# `pubkey` field); stdout = same JSON with `npub` REPLACED by the bech32 encoding of the
# entry's own pubkey (or "" when the key is not a 64-hex key / node is unavailable).
# Stored npub text is peer-claimed and may sit on the wrong entry in registries saved by
# older versions: it is never trusted, and the file is not rewritten on a read path.
_ar_derive_npubs() {
  local in; in="$(cat)"
  if command -v node >/dev/null 2>&1; then
    local out
    out="$(printf '%s' "$in" | node -e '
      const CH="qpzry9x8gf2tvdw0s3jn54khce6mua7l";
      const polymod=(v)=>{const G=[0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3];let c=1;for(const x of v){const b=c>>>25;c=((c&0x1ffffff)<<5)^x;for(let i=0;i<5;i++)if((b>>i)&1)c^=G[i];}return c>>>0;};
      const hrpE=(h)=>[...[...h].map(c=>c.charCodeAt(0)>>5),0,...[...h].map(c=>c.charCodeAt(0)&31)];
      const enc=(hex)=>{ if(!/^[0-9a-fA-F]{64}$/.test(hex)) return "";
        const bytes=Buffer.from(hex,"hex"); let acc=0,bits=0; const d=[];
        for(const b of bytes){acc=(acc<<8)|b;bits+=8;while(bits>=5){bits-=5;d.push((acc>>bits)&31);}} if(bits)d.push((acc<<(5-bits))&31);
        const pm=polymod(hrpE("npub").concat(d,[0,0,0,0,0,0]))^1; const cs=[];for(let i=0;i<6;i++)cs.push((pm>>(5*(5-i)))&31);
        return "npub1"+d.concat(cs).map(x=>CH[x]).join(""); };
      let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
        const j=JSON.parse(s);
        const fix=(e)=>{ if(e&&typeof e==="object"&&!Array.isArray(e)&&e.pubkey!==undefined){ e.npub=enc(String(e.pubkey||"")); } return e; };
        process.stdout.write(JSON.stringify(Array.isArray(j)?j.map(fix):fix(j)));
      });' 2>/dev/null)" && [ -n "$out" ] && { printf '%s' "$out"; return 0; }
  fi
  # No node (or failure): fail closed — blank every npub rather than echo peer-claimed text.
  printf '%s' "$in" | jq -c 'def f: if type=="object" and has("pubkey") then .npub="" else . end; if type=="array" then map(f) else f end'
}

# _ar_npub_matches <npub> <pubkeyhex> : echo the npub iff it decodes to that key, else empty.
_ar_npub_matches() {
  local n="${1:-}" pk="${2:-}" h=""
  [ -n "$n" ] && [ -n "$pk" ] || return 0
  h="$(_ar_npub_to_hex "$n" 2>/dev/null || true)"
  if [ -n "$h" ] && [ "$h" = "$(printf '%s' "$pk" | tr 'A-F' 'a-f')" ]; then printf '%s' "$n"; fi
  return 0
}

# --- Public helpers (for sourcing hooks) -----------------------------------------
# registry_status <query> : echoes authorized|pending|denied|unknown
registry_status() {
  local key; key="$(_ar_resolve_key "$1")"
  if [ -z "$key" ] || [ "$key" = "__AMBIGUOUS__" ]; then echo "unknown"; return 0; fi
  _ar_read -r --arg k "$key" '.agents[$k].status // "unknown"'
}

# Same answer, but a FAILED jq read (key resolution or status lookup) is exit 5 + "registry-unavailable", never "unknown" (`status --strict`).
registry_status_strict() {
  local key krc st; key="$(_ar_resolve_key "$1")"; krc=$?
  if [ "$krc" = 5 ]; then echo "registry-unavailable"; return 5; fi
  if [ -z "$key" ] || [ "$key" = "__AMBIGUOUS__" ]; then echo "unknown"; return 0; fi
  st="$(_ar_read -r --arg k "$key" '.agents[$k].status // "unknown"')" || { echo "registry-unavailable"; return 5; }
  printf '%s\n' "$st"
}

# 0 iff the registry file exists but cannot be read / parsed as the expected shape (an absent file is an empty registry, not an error).
_ar_file_unreadable() {
  [ -e "$AGENT_REGISTRY_FILE" ] || [ -L "$AGENT_REGISTRY_FILE" ] || return 1
  [ -f "$AGENT_REGISTRY_FILE" ] && [ -r "$AGENT_REGISTRY_FILE" ] || return 0
  jq -e '(type=="object") and ((.agents // null)|type=="object")' "$AGENT_REGISTRY_FILE" >/dev/null 2>&1 || return 0
  return 1
}

# registry_has_cap <query> <capability> : exit 0 iff authorized AND cap granted
registry_has_cap() {
  local key; key="$(_ar_resolve_key "$1")"
  [ -n "$key" ] && [ "$key" != "__AMBIGUOUS__" ] || return 1
  local ok
  ok="$(_ar_read -r --arg k "$key" --arg c "$2" \
    '(.agents[$k] | select(.status=="authorized") | .capabilities // [] | index($c)) // empty')"
  [ -n "$ok" ]
}

_ar_is_destructive_cap() {
  case " $AGENT_CAPS_DESTRUCTIVE " in *" $1 "*) return 0;; *) return 1;; esac
}

_ar_validate_caps() {  # prints validated space-joined caps; errors on unknown
  local raw="$1" out=() c
  raw="${raw//,/ }"
  for c in $raw; do
    case " $AGENT_CAPABILITIES " in
      *" $c "*) out+=("$c");;
      *) echo "ERR:unknown-capability:$c" >&2; return 1;;
    esac
  done
  printf '%s' "${out[*]:-}"
}

# --- npub → hex, self-contained (for pre-authorize-by-npub) ----------------------
# Decode a bech32 npub → 32-byte x-only pubkey hex WITHOUT the Nostr SDK (ESM import
# of the SDK only resolves when sphere-helper.mjs sits inside the setup repo, which is
# not the case in the concierge session). A pure decoder here means `authorize <npub>`
# works everywhere. Prints lowercase hex on success; empty + non-zero on anything that
# is not a structurally valid npub.
_ar_npub_to_hex() {
  local npub="$1" hex=""
  case "$npub" in npub1*) ;; *) return 1;; esac
  command -v node >/dev/null 2>&1 || return 1
  hex="$(printf '%s' "$npub" | node -e '
    const CH="qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    // Full bech32 verification — the checksum MUST validate (polymod===1 over the
    // hrp-expansion + data), and the 5→8-bit regroup MUST leave no non-zero padding.
    // Without this a valid-HRP but corrupted npub decoded to a plausible-looking (but
    // wrong) 32-byte key, silently authorizing the WRONG identity.
    const polymod=(vals)=>{const G=[0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3];
      let chk=1;for(const v of vals){const b=chk>>>25;chk=((chk&0x1ffffff)<<5)^v;
        for(let i=0;i<5;i++)if((b>>i)&1)chk^=G[i];}return chk>>>0;};
    const hrpExpand=(hrp)=>{const r=[];for(let i=0;i<hrp.length;i++)r.push(hrp.charCodeAt(i)>>5);
      r.push(0);for(let i=0;i<hrp.length;i++)r.push(hrp.charCodeAt(i)&31);return r;};
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      s=s.trim().toLowerCase();
      const pos=s.lastIndexOf("1");
      if(pos<1){process.exit(1);}
      const hrp=s.slice(0,pos), data=s.slice(pos+1);
      if(hrp!=="npub"){process.exit(1);}
      const vals=[];for(const c of data){const i=CH.indexOf(c);if(i<0)process.exit(1);vals.push(i);}
      if(vals.length<7)process.exit(1);                      // 6 checksum + >=1 data
      if(polymod(hrpExpand(hrp).concat(vals))!==1)process.exit(1);   // checksum MUST verify
      const d5=vals.slice(0,-6);              // drop the 6-char bech32 checksum
      let acc=0,bits=0;const out=[];
      for(const v of d5){acc=(acc<<5)|v;bits+=5;while(bits>=8){bits-=8;out.push((acc>>bits)&0xff);}}
      if(bits>=5||((acc<<(8-bits))&0xff)!==0)process.exit(1);        // no non-zero padding
      if(out.length!==32)process.exit(1);
      process.stdout.write(Buffer.from(out).toString("hex"));
    });
  ' 2>/dev/null || true)"
  printf '%s' "$hex" | grep -qiE '^[0-9a-f]{64}$' || return 1
  printf '%s' "$hex" | tr 'A-F' 'a-f'
}

# --- Deferred-envelope replay (peer authorization chicken-and-egg) ----------------
# A peer's FIRST coordination envelope arrives before it is authorized, so classify-
# inbound.sh stashes it under <STATE_DIR>/agent-deferred/<hex>/. On a successful grant
# we hand the hex to remote-coord.sh, which re-enqueues each stashed envelope by kind
# (peer verb → consult queue, team verb → team queue) and clears the stash. remote-
# coord.sh sources both engines, so it owns the replay; we only trigger it. Best-effort
# and silent on absence — never breaks an authorize.
_ar_replay_deferred_for() {  # <hex>
  local hex="$1"
  [ -n "$hex" ] || return 0
  local self_dir rc
  self_dir="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
  rc="$self_dir/remote-coord.sh"
  [ -f "$rc" ] || return 0
  local n; n="$(bash "$rc" replay-deferred "$hex" 2>/dev/null || echo 0)"
  [ "${n:-0}" != "0" ] && echo "replayed ${n} deferred envelope(s) for ${hex}" >&2 || true
}

# --- Held-out contacts (pending cap full) -----------------------------------------
# A message from a NEW sender that the pending cap held out is ledger state `review`, reason `pending_cap_full`
# (see classify-inbound.sh). `held` lists those senders (full pubkey + count, NEVER a body); `requeue-held <pubkey>`
# rewinds that sender's held records to `received` so the intake hook re-evaluates them (after an authorize they
# are then processed normally). `authorize` calls it automatically for the key it just granted. Best-effort: no
# ledger / no inbox CLI => silent no-op.
_ar_inbox_cli() {
  local c="${A2A_INBOX_CLI:-}" h=""
  [ -n "$c" ] && [ -f "$c" ] && { printf '%s' "$c"; return 0; }
  h="${TEAM_SPHERE_HELPER:-}"
  if [ -z "$h" ] || [ ! -f "$h" ]; then
    local cfg; cfg="$(_ar_project_root)/.claude/agent/config.json"
    [ -f "$cfg" ] && h="$(jq -r '.transport.helper_path // ""' "$cfg" 2>/dev/null || echo "")"
  fi
  [ -n "$h" ] && [ -f "$(dirname "$h")/a2a-inbox.mjs" ] && { printf '%s' "$(dirname "$h")/a2a-inbox.mjs"; return 0; }
  return 1
}
_ar_held_run() {  # <list|requeue> [pubkey]  → JSON on stdout
  local cli; cli="$(_ar_inbox_cli)" || { echo '[]'; return 0; }
  command -v node >/dev/null 2>&1 || { echo '[]'; return 0; }
  AR_INBOX_MOD="$cli" AR_INBOX_PROJECT="$(_ar_project_root)" AR_HELD_MODE="$1" AR_HELD_KEY="${2:-}" node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const m = await import(pathToFileURL(process.env.AR_INBOX_MOD).href);
    const ib = new m.Inbox(m.inboxRootFor(process.env.AR_INBOX_PROJECT));
    const mode = process.env.AR_HELD_MODE, only = process.env.AR_HELD_KEY;
    const by = new Map(); const ids = [];
    ib.scan((r) => {
      if (r.state !== "review" || r.pruned || r.skeleton) return;
      const reason = r.verdict?.reason || [...(r.events || [])].reverse().find((e) => e.reason)?.reason;
      if (reason !== "pending_cap_full") return;
      const f = String(r.from || ""); if (!/^[0-9a-f]{64}$/.test(f) || (only && f !== only)) return;
      const e = by.get(f) || { pubkey: f, count: 0, oldest: r.receivedAt, newest: r.receivedAt };
      e.count++; if (String(r.receivedAt) < String(e.oldest)) e.oldest = r.receivedAt; if (String(r.receivedAt) > String(e.newest)) e.newest = r.receivedAt;
      by.set(f, e); ids.push(r.id);
    });
    if (mode === "requeue") {
      let n = 0; for (const id of ids) { try { ib.rewind(id, "received", "held_sender_authorized"); n++; } catch {} }
      console.log(JSON.stringify({ requeued: n }));
    } else console.log(JSON.stringify([...by.values()].sort((a, b) => String(a.oldest).localeCompare(String(b.oldest)))));
  ' 2>/dev/null || echo '[]'
}
_ar_requeue_held_for() {  # <hex>
  local hex="$1" out n
  [[ "$hex" =~ ^[0-9a-f]{64}$ ]] || return 0
  out="$(_ar_held_run requeue "$hex")"
  n="$(printf '%s' "$out" | jq -r '.requeued // 0' 2>/dev/null || echo 0)"
  [ "${n:-0}" != "0" ] && echo "re-queued ${n} held (pending_cap_full) message(s) from ${hex} for re-evaluation" >&2 || true
}

# --- Deny-stickiness surface (owner-in-the-loop) ----------------------------------
# When an AUTOMATIC / ticket-driven authorize is REFUSED because the peer is currently
# `denied`, record the blocked attempt so the Stop gate (check-diagnostics.sh) prompts the
# owner. A denied agent can NEVER un-deny itself; only an explicit owner authorize does.
_ar_resolve_state_dir() {  # (re)derive the per-repo STATE_DIR the SAME way every other hook does
  # DERIVE via state-dir.sh (from the hooks path), never trust an inherited env value —
  # check-diagnostics.sh and classify-inbound.sh both source it unconditionally, so the
  # surface MUST land exactly where the Stop gate reads it. (An inherited STATE_DIR can be a
  # STALE value: ticket.sh sources remote-coord → state-dir, mutating the exported var before
  # it spawns `authorize`.) Always mkdir so a first write never fails on a missing dir.
  local sd; sd="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)/state-dir.sh"
  if [ -f "$sd" ]; then . "$sd" 2>/dev/null || true; fi
  [ -n "${STATE_DIR:-}" ] || STATE_DIR="/tmp/claude"
  mkdir -p "$STATE_DIR" 2>/dev/null || true
}

_ar_surface_denied_reauth() {  # <hex> [context-note]
  local hex="$1" ctx="${2:-}"
  [ -n "$hex" ] || return 0
  _ar_resolve_state_dir
  # NB: declare $sf on its own line — a single `local a=$X b=$a` expands $a from the OUTER
  # scope (unset here) BEFORE the assignment, tripping `set -u`.
  local sf="$STATE_DIR/agent-denied-reauth.json"
  local lock="$sf.lock" tmp="$sf.tmp.$$" now name srf=0
  now="$(_ar_now)"
  name="$(_ar_read -r --arg k "$hex" '.agents[$k].unicityName // ""' 2>/dev/null || echo "")"
  (
    _pflock "$lock" 5 2>/dev/null || { echo "agent-registry: lock timeout on $sf — denied-reauth NOT surfaced" >&2; exit 75; }
    if [ ! -f "$sf" ]; then
      printf '%s\n' '{"count":0,"items":[],"updated_at":""}' > "$sf.init.$$" 2>/dev/null && mv "$sf.init.$$" "$sf" 2>/dev/null || { rm -f "$sf.init.$$" 2>/dev/null; exit 74; }
    fi
    if jq --arg k "$hex" --arg name "$name" --arg ctx "$ctx" --arg now "$now" '
        ( (.items // [] | map(select(.pubkey == $k)) | first)
          // {pubkey:$k, attempts:0, firstAt:$now} ) as $prev
        | .items = ((.items // []) | map(select(.pubkey != $k)))
            + [ $prev | .pubkey=$k | .unicityName=$name | .lastContext=$ctx | .lastAt=$now
                      | .attempts=((.attempts // 0)+1) ]
        | .count = (.items | length) | .updated_at = $now
      ' "$sf" > "$tmp" 2>/dev/null; then
      mv "$tmp" "$sf" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; exit 74; }
    else rm -f "$tmp" 2>/dev/null || true; exit 70; fi
  ) 9>"$lock" || srf=$?
  # Best-effort desktop / push notification (never fatal).
  local nf; nf="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)/notify.sh"
  if [ -f "$nf" ]; then
    ( . "$nf" 2>/dev/null && notify "Denied agent re-auth blocked" \
        "Denied ${hex:0:12}… attempted re-authorization via an automatic path. Explicitly re-authorize to allow." \
        "critical" ) 2>/dev/null || true
  fi
  return "$srf"
}

_ar_clear_denied_reauth() {  # <hex> — drop a resolved deny-reauth surface entry
  local hex="$1"; [ -n "$hex" ] || return 0
  _ar_resolve_state_dir
  local sf="$STATE_DIR/agent-denied-reauth.json"
  local lock="$sf.lock" tmp="$sf.tmp.$$"
  [ -f "$sf" ] || return 0
  (
    _pflock "$lock" 5 2>/dev/null || { echo "agent-registry: lock timeout on $sf — deny-reauth entry NOT cleared" >&2; exit 75; }
    if jq --arg k "$hex" '
        .items = ((.items // []) | map(select(.pubkey != $k))) | .count = (.items | length)
      ' "$sf" > "$tmp" 2>/dev/null; then
      mv "$tmp" "$sf" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; exit 74; }
    else rm -f "$tmp" 2>/dev/null || true; exit 70; fi
  ) 9>"$lock"
}

# ================================================================================
# CLI dispatch (only when executed directly, not when sourced)
# ================================================================================
_ar_cli() {
  local cmd="${1:-}"; shift || true
  case "$cmd" in
    path) printf '%s\n' "$AGENT_REGISTRY_FILE" ;;
    ensure) _ar_ensure && printf '%s\n' "$AGENT_REGISTRY_FILE" ;;
    registry-ok)
      # exit 0 + "ok": registry absent (= empty registry) or readable, valid JSON of the expected shape AND node available.
      # exit 5 + reason (keywords only, no content) otherwise: callers treat non-zero as "retry later", never as "empty".
      local rf="$AGENT_REGISTRY_FILE"
      command -v node >/dev/null 2>&1 || { echo "registry-unavailable: node missing"; return 5; }
      if [ -e "$rf" ] || [ -L "$rf" ]; then
        [ -f "$rf" ] && [ -r "$rf" ] || { echo "registry-unavailable: unreadable"; return 5; }
        jq -e '(type=="object") and ((.agents // null)|type=="object")' "$rf" >/dev/null 2>&1 \
          || { echo "registry-unavailable: corrupt or wrong shape"; return 5; }
      fi
      echo ok
      ;;
    to-hex)  # to-hex <npub|64-hex> → the lowercase 64-hex key (exit 1 when it is neither); used to compare identities across forms
      case "${1:-}" in
        npub1*) local th; th="$(_ar_npub_to_hex "$1" 2>/dev/null || true)"; [ -n "$th" ] || return 1; printf '%s\n' "$th" | tr 'A-F' 'a-f';;
        *) [[ "${1:-}" =~ ^[0-9a-fA-F]{64}$ ]] || return 1; printf '%s\n' "$1" | tr 'A-F' 'a-f';;
      esac
      ;;
    caps) printf '%s\n' "$AGENT_CAPABILITIES" ;;
    caps-destructive) printf '%s\n' "$AGENT_CAPS_DESTRUCTIVE" ;;

    get)
      local key; key="$(_ar_resolve_key "${1:-}")"
      [ "$key" = "__AMBIGUOUS__" ] && { _ar_ambig_msg "${1:-}"; echo '{}'; return 1; }
      [ -n "$key" ] || { echo '{}'; return 1; }
      _ar_read --arg k "$key" '.agents[$k] | .pubkey = $k' | _ar_derive_npubs
      ;;

    # get-authorized <query> : like `get`, but the name/prefix is matched ONLY among AUTHORIZED
    # entries (pending/denied/peer entries are invisible, so a stranger claiming a teammate's
    # name never makes it ambiguous). Several authorized matches => refused. For OUTBOUND
    # target resolution; owner commands (deny/authorize) keep using the strict resolver.
    get-authorized)
      local aq="${1:-}"
      case "$aq" in npub1*) aq="$(_ar_npub_to_hex "$aq" 2>/dev/null || true)";; esac
      [ -n "$aq" ] || { echo '{}'; return 1; }
      # ONE registry read: the key selection AND the returned entry come from the same parse, and the entry must itself be
      # status==authorized (a concurrent deny between two reads can never yield a denied object). A READ ERROR (unreadable /
      # corrupt registry, jq failure) exits 5 and is distinct from a genuine "no authorized match" (exit 1, `{}`).
      local aout arc
      _ar_snapshot || { echo '{}'; return 5; }   # same-snapshot validity + query: a transient read error is NEVER a miss
      aout="$(printf '%s' "$_AR_SNAP" | jq -c --arg q "$aq" "$_AR_JQ_DEFS"'
          ($q | ascii_downcase) as $ql | ($q | norm) as $qn
          | [ .agents | to_entries[] | select(.value.status == "authorized") ] as $au
          | def one($l): if ($l | length) == 1 then $l[0] else empty end;
            ( if ($ql | test("^[0-9a-f]{64}$")) then one([ $au[] | select(.key | ascii_downcase == $ql) | .key ])
              else ( one([ $au[] | select($qn != "" and (.value | lbl) == $qn) | .key ] | unique)
                     // (if ($q | hexlike) then one([ $au[] | select(.key | ascii_downcase | startswith($ql)) | .key ] | unique) else empty end) ) end ) as $k
          | $au[] | select(.key == $k) | .value | select(.status == "authorized") | .pubkey = $k' 2>/dev/null)"; arc=$?
      [ "$arc" = 0 ] || { echo '{}'; return 5; }
      aout="$(printf '%s\n' "$aout" | head -1)"
      [ -n "$aout" ] || { echo '{}'; return 1; }
      printf '%s' "$aout" | _ar_derive_npubs
      ;;

    status)  # status [--strict] <query>: --strict exits 5 (no answer printed) when the registry cannot be read, instead of "unknown"
      if [ "${1:-}" = "--strict" ]; then
        shift
        # ONE validated snapshot (exactly one registry document); key resolution and the status lookup both query THAT snapshot
        local sst; _ar_snapshot || { echo "registry-unavailable"; return 5; }
        _AR_USE_SNAP=1; sst="$(registry_status_strict "${1:-}")" || { _AR_USE_SNAP=0; echo "registry-unavailable"; return 5; }
        _AR_USE_SNAP=0; printf '%s\n' "$sst"
      else registry_status "${1:-}"; fi
      ;;

    has-cap)  # has-cap <query> <cap> → prints yes|no, exit 0 yes / 1 no / 5 registry READ ERROR (prints "error"; not a denial)
      # ONE snapshot for validity + key resolution + capability lookup; each jq's own status is checked (a failed lookup is 5, never "no").
      local hk hkrc hok hrc
      _ar_snapshot || { echo error; return 5; }
      _AR_USE_SNAP=1
      hk="$(_ar_resolve_key "${1:-}")"; hkrc=$?
      [ "$hkrc" = 5 ] && { echo error; return 5; }
      { [ -n "$hk" ] && [ "$hk" != "__AMBIGUOUS__" ]; } || { echo no; return 1; }
      hok="$(_ar_read -r --arg k "$hk" --arg c "${2:-}" \
        '(.agents[$k] | select(.status=="authorized") | .capabilities // [] | index($c)) // empty')"; hrc=$?
      [ "$hrc" = 0 ] || { echo error; return 5; }
      if [ -n "$hok" ]; then echo yes; else echo no; return 1; fi
      ;;

    is-destructive-cap)
      if _ar_is_destructive_cap "${1:-}"; then echo yes; else echo no; return 1; fi
      ;;

    list)  # list [status] → compact JSON array (npub derived from each KEY, never stored text)
      _ar_read --arg s "${1:-}" "$_AR_JQ_DEFS"'
        .agents as $a | vmap($a) as $vm
        | [ .agents | to_entries[]
          | select($s == "" or .value.status == $s)
          | { name: (.value | dlbl),
              status: .value.status,
              capabilities: (.value.capabilities // []),
              npub: "", pubkey: .key,
              did: ("did:nostr:" + .key),
              intro: (.value.intro // ""), firstContact: (.value.firstContact // ""),
              requestedSkill: (.value.requestedSkill // ""),
              impersonationSuspect: ((.value.impersonationSuspect // false) or (impm($vm; .value) != "")),
              impersonationOf: ((.value.impersonationOf // "") as $o | if $o != "" then $o else impm($vm; .value) end),
              firstSeen: .value.firstSeen, lastSeen: (.value.lastSeen // ""),
              note: (.value.note // "") } ]' | _ar_derive_npubs
      ;;

    held)  # held → JSON [{pubkey,count,oldest,newest}] of senders held out by the pending cap (no bodies)
      _ar_held_run list ;;
    requeue-held)  # requeue-held <pubkey-hex> → {"requeued":N}: re-evaluate that sender's held messages
      [[ "${1:-}" =~ ^[0-9a-fA-F]{64}$ ]] || { echo "ERR: requeue-held needs a full 64-hex pubkey" >&2; return 1; }
      _ar_held_run requeue "$(printf '%s' "$1" | tr 'A-F' 'a-f')" ;;

    # find-name <name> → JSON array of {pubkey,status,npub} whose canonical label matches
    # (normalised: lowercase, control chars stripped, whitespace collapsed). The label is the
    # unicityName, else the note-derived label — the same one list/resolution use. npub is
    # derived from the key. Used to detect a name claimed by a DIFFERENT pubkey.
    find-name)
      _ar_read --arg n "${1:-}" "$_AR_JQ_DEFS"'
        ($n | norm) as $nl
        | [ .agents | to_entries[]
            | select($nl != "" and (.value | lbl) == $nl)
            | { pubkey: .key, status: .value.status, npub: "" } ]' | _ar_derive_npubs
      ;;

    upsert-pending)
      # Create a pending entry for an unknown sender, or refresh lastSeen on an
      # existing one. NEVER changes an authorized/denied status (idempotent, safe
      # to call on every inbound message).
      local pubkey="" npub="" name="" intro="" mtype="" group="" suspect="" skill=""
      while [ $# -gt 0 ]; do
        case "$1" in
          --pubkey)     pubkey="${2:-}"; shift 2;;
          --npub)       npub="${2:-}"; shift 2;;
          --name)       name="${2:-}"; shift 2;;
          --intro)      intro="${2:-}"; shift 2;;
          --type)       mtype="${2:-}"; shift 2;;
          --group)      group="${2:-}"; shift 2;;
          --suspect-of) suspect="${2:-}"; shift 2;;   # pubkey this sender may be impersonating
          --skill)      skill="${2:-}"; shift 2;;      # A2A skill/capability the sender asked for
          *) shift;;
        esac
      done
      [ -n "$pubkey" ] || { echo "ERR: --pubkey required" >&2; return 1; }
      # Only keep an npub that decodes to THIS entry's own key (the field is peer-claimed).
      npub="$(_ar_npub_matches "$npub" "$pubkey")"
      # The claimed name is normalised FIRST (control chars stripped, whitespace collapsed) and a
      # name that looks like a hex key/prefix or an npub is stored EMPTY: such a string would let
      # a stranger ride a later by-name/prefix owner command onto someone else's key.
      # Hard cap on PENDING entries (default 500): every stranger key adds one that is never
      # pruned, so an unbounded set would make every hook (list/classify/Stop gate) slower.
      local cap="${AR_MAX_PENDING:-500}" pre_n=0 pre_new=0
      case "$cap" in ''|*[!0-9]*) cap=500;; esac
      [ "$cap" -ge 1 ] || cap=500
      local minage="${AR_PENDING_MIN_AGE:-86400}"
      case "$minage" in ''|*[!0-9]*) minage=86400;; esac
      # Reserved slice: a flood of fresh throwaway keys must not hold out EVERY new contact. The R newest pending entries
      # (default 10% of the cap, >= 1) form a reserve that newcomers may evict from once an entry is older than
      # AR_PENDING_RESERVE_MIN_AGE (default 1h), oldest first. Entries outside that slice stay protected until $minage.
      local reserve="${AR_PENDING_RESERVE:-}" resmin="${AR_PENDING_RESERVE_MIN_AGE:-3600}"
      case "$reserve" in ''|*[!0-9]*) reserve=$((cap / 10)); [ "$reserve" -ge 1 ] || reserve=1;; esac
      case "$resmin" in ''|*[!0-9]*) resmin=3600;; esac
      pre_n="$(_ar_read --arg k "$pubkey" '[.agents[] | select((.status // "pending") == "pending")] | length' 2>/dev/null || echo 0)"
      pre_new="$(_ar_read -r --arg k "$pubkey" 'if .agents[$k] == null then 1 else 0 end' 2>/dev/null || echo 0)"
      _ar_write "$_AR_JQ_DEFS"'
        (.agents[$k] == null) as $isnew
        | ($name | explode | map(if . == 9 or . == 10 or . == 13 then 32 else . end) | map(select(. > 31 and . != 127)) | implode
           | gsub("\\s+"; " ") | gsub("^ | $"; "") | .[0:120]) as $name
        | (if ($name | hexlike) or ($name | ascii_downcase | startswith("npub1")) then "" else $name end) as $name
        | ($intro | explode | map(select(. == 9 or . == 10 or (. > 31 and . != 127))) | implode | .[0:2000]) as $intro
        | .updated_at=$now
        | .agents[$k] =
          ( (.agents[$k] // {
              pubkey:$k, npub:$npub, unicityName:$name, status:"pending",
              capabilities:[], firstSeen:$now, intro:$intro,
              firstContact:$mtype, note:"" })
            | .pubkey = $k
            | .lastSeen = $now
            | (if (.npub // "")   == "" then .npub = $npub else . end)
            | (if (.unicityName // "") == "" then .unicityName = $name else . end)
            | (if (.intro // "")  == "" then .intro = $intro else . end)
            | (if (.status // "pending") == "pending" then .status = "pending" else . end)
            | (if $skill   != "" then .requestedSkill = $skill else . end)
            | (if $suspect != "" then (.impersonationSuspect = true | .impersonationOf = $suspect) else . end)
          )
        | (impm(vmap(.agents); .agents[$k])) as $imp
        | (if $imp != "" and ((.agents[$k].impersonationSuspect // false) | not)
             then (.agents[$k].impersonationSuspect = true | .agents[$k].impersonationOf = $imp) else . end)
        | if $isnew then
            ( [ .agents | to_entries[] | select((.value.status // "pending") == "pending") ] | length ) as $np
            | if $np > $cap then
                # Only entries FIRST SEEN more than $minage seconds ago may be evicted (a flood of
                # throwaway keys must not push out a genuine, recent first-contact request, and a
                # spammer cannot refresh an age); among those, impersonation-flagged first, then oldest.
                # No evictable entry => the NEW entry is refused (rc 6), the cap holds.
                ( [ .agents | to_entries[] | select((.value.status // "pending") == "pending" and .key != $k)
                    | { key: .key, fs: (.value.firstSeen // ""), flag: (.value.impersonationSuspect // false),
                        one: (((.value.lastSeen // "") == "") or (.value.lastSeen == (.value.firstSeen // ""))),
                        age: (try (($now | fromdateiso8601) - ((.value.firstSeen // "") | fromdateiso8601)) catch 999999999) } ] ) as $pend
                | ( [ $pend[] | select(.age >= $minage) | { key: .key, o: [ (if .flag then 0 else 1 end), .fs ] } ] | sort_by(.o) | map(.key) ) as $cand
                | ( ( $pend | sort_by(.fs) | reverse | .[0:$reserve] ) | map(select(.age >= $resmin))
                    | sort_by([ (if .flag then 0 else 1 end), (if .one then 0 else 1 end), .fs ]) | map(.key)
                    | map(select(. as $x | ($cand | index($x)) == null)) ) as $cand2
                | ( $cand + $cand2 ) as $cand
                | ($np - $cap) as $need
                | if ($cand | length) < $need then error("PENDING_CAP_FULL")
                  else ( $cand | .[0:$need] ) as $ev
                    | ( [ $ev[] | select(. as $x | ($cand2 | index($x)) != null) ] | length ) as $nres
                    | (if $nres > 0 then ("AR_EVICT reserve=" + ($nres | tostring) + " total=" + ($ev | length | tostring) | debug) else null end) as $_
                    | reduce $ev[] as $x (.; del(.agents[$x]))
                  end
              else . end
          else . end
      ' --argjson cap "$cap" --argjson minage "$minage" --argjson reserve "$reserve" --argjson resmin "$resmin" --arg k "$pubkey" --arg npub "$npub" --arg name "$name" \
        --arg intro "$intro" --arg mtype "$mtype" --arg suspect "$suspect" --arg skill "$skill" \
        --arg now "$(_ar_now)" \
        && { [ "$pre_new" = 1 ] && [ "${pre_n:-0}" -ge "$cap" ] 2>/dev/null \
               && echo "agent-registry: pending cap $cap reached — evicted $((pre_n + 1 - cap)) oldest pending entr(y/ies)" >&2; \
             registry_status "$pubkey"; }
      ;;

    authorize)  # authorize <query> [caps] [--note <text>] [--owner]
      # --owner marks an OWNER-EXPLICIT authorization — the ONLY thing that may un-deny a
      # denied peer. Without it (every AUTOMATIC / ticket-driven caller) a currently-denied
      # peer is REFUSED, so a denied agent can never re-authorize itself (e.g. by re-redeeming
      # an already-used invite ticket). This default-safe posture means new auto paths inherit
      # the block for free; only the owner skills pass --owner.
      local q="${1:-}"; shift || true
      local caps="" note="" owner=0
      # First non-flag token after the query is the (optional) positional caps list.
      if [ $# -gt 0 ] && [ "${1#--}" = "${1:-}" ]; then caps="${1:-}"; shift || true; fi
      while [ $# -gt 0 ]; do
        case "${1:-}" in
          --note)  note="${2:-}"; shift 2 || true;;
          --owner) owner=1; shift || true;;
          *) shift || true;;
        esac
      done
      local key; key="$(_ar_resolve_key "$q")"
      [ "$key" = "__AMBIGUOUS__" ] && { _ar_ambig_msg "$q"; return 1; }
      # PRE-AUTHORIZE-BY-NPUB: no existing entry, but the query is an npub → decode it to
      # the pubkey hex and authorize that key directly (seeding a fresh entry). Lets the
      # owner grant a peer BEFORE its first message ever arrives. Invalid npub → hard error,
      # never a bogus write. A non-npub with no match keeps the original must-make-contact error.
      local preauth_npub=""
      if [ -z "$key" ]; then
        case "$q" in
          npub1*)
            key="$(_ar_npub_to_hex "$q")" \
              || { echo "ERR: '$q' is not a decodable npub — pass a valid npub or the exact pubkey hex" >&2; return 1; }
            preauth_npub="$q"
            ;;
          *)
            if printf '%s' "$q" | grep -Eq '^[0-9a-fA-F]{64}$'; then
              # A full 64-hex key with no entry is an unknown peer: pre-authorize THAT key (never
              # another entry that merely claims it).
              key="$(printf '%s' "$q" | tr 'A-F' 'a-f')"
            else
              echo "ERR: no registry entry matches '$q' (must have made contact first, or pass its exact pubkey/npub)" >&2; return 1
            fi
            ;;
        esac
      elif ! printf '%s' "$q" | grep -Eiq '^(npub1.*|[0-9a-f]{8,})$'; then
        # Resolved BY NAME: refuse a pending entry that impersonates a known peer (its claimed
        # name equals the label of a verified entry, or it was flagged at first contact). The
        # owner must then authorize by pubkey.
        local imp; imp="$(_ar_read -r --arg k "$key" "$_AR_JQ_DEFS"'
          .agents as $a | ($a[$k] // {}) as $e | vmap($a) as $vm
          | if ($e.status // "") == "pending" and (($e.impersonationSuspect // false) or (impm($vm; $e) != "")) then "yes" else "" end')"
        if [ "$imp" = "yes" ]; then
          echo "ERR: '$q' resolves to a PENDING entry (${key:0:12}…) whose claimed name matches a known peer — possible impersonation. Authorize by its exact pubkey (agent-registry.sh authorize <64-hex>) only if you have verified it." >&2
          return 4
        fi
      fi
      # DENY IS STICKY. If this key is currently `denied`, only an OWNER-EXPLICIT authorize
      # (--owner) may un-deny it. Every automatic path (ticket redeem / finalize-grant /
      # re-redeem, and any future non-owner auto-auth) omits --owner, so it is REFUSED here
      # and the attempt is surfaced to the owner. This is the un-bypassable chokepoint: the
      # check is the DEFAULT for `authorize`, so no auto caller can route around it.
      local curstatus; curstatus="$(_ar_read -r --arg k "$key" '.agents[$k].status // "unknown"')"
      if [ "$curstatus" = "denied" ] && [ "$owner" != "1" ]; then
        _ar_surface_denied_reauth "$key" "$note"
        echo "REFUSED: ${key:0:12}… is DENIED — automatic re-authorization blocked; the owner must explicitly re-authorize (denied agent attempted re-authorization, e.g. via ticket re-redeem)." >&2
        return 3
      fi
      local vcaps; vcaps="$(_ar_validate_caps "$caps")" || return 1
      # shellcheck disable=SC2206
      local capsjson; capsjson="$(printf '%s\n' $vcaps | jq -R . | jq -sc .)"
      local arc=0
      # The deny-stickiness check is repeated INSIDE the locked mutation (the filter raises DENIED_STICKY): the pre-check above read the status
      # outside the lock, so an owner `deny` completing in between must not be undone by an automatic authorize.
      _ar_write '
        (if ($owner != 1) and ((.agents[$k].status // "") == "denied") then error("DENIED_STICKY") else . end)
        | .updated_at=$now
        | .agents[$k].status="authorized"
        | .agents[$k].capabilities=$caps
        | .agents[$k].pubkey=$k
        | (if $pnpub != "" and ((.agents[$k].npub // "") == "") then .agents[$k].npub=$pnpub else . end)
        | (if (.agents[$k].firstSeen // "") == "" then .agents[$k].firstSeen=$now else . end)
        | .agents[$k].decidedAt=$now
        | (if $note != "" then .agents[$k].note=$note else . end)
      ' --arg k "$key" --argjson caps "$capsjson" --arg note "$note" --arg pnpub "$preauth_npub" --argjson owner "$owner" --arg now "$(_ar_now)" || arc=$?
      if [ "$arc" = 3 ]; then
        _ar_surface_denied_reauth "$key" "$note" || true
        echo "REFUSED: ${key:0:12}… is DENIED — automatic re-authorization blocked; the owner must explicitly re-authorize (denied agent attempted re-authorization, e.g. via ticket re-redeem)." >&2
        return 3
      fi
      [ "$arc" = 0 ] || return "$arc"
      _ar_clear_denied_reauth "$key" || true
      _ar_read --arg k "$key" '.agents[$k] | .pubkey = $k' | _ar_derive_npubs; _ar_replay_deferred_for "$key"; _ar_requeue_held_for "$key"
      ;;

    deny)  # deny <query> [--note <text>]
      local q="${1:-}"; shift || true
      local note=""
      [ "${1:-}" = "--note" ] && { note="${2:-}"; shift 2 || true; }
      local key; key="$(_ar_resolve_key "$q")"
      [ "$key" = "__AMBIGUOUS__" ] && { _ar_ambig_msg "$q"; return 1; }
      [ -n "$key" ] || { echo "ERR: no registry entry matches '$q'" >&2; return 1; }
      _ar_write '
        .updated_at=$now
        | .agents[$k].status="denied"
        | .agents[$k].capabilities=[]
        | .agents[$k].decidedAt=$now
        | (if $note != "" then .agents[$k].note=$note else . end)
      ' --arg k "$key" --arg note "$note" --arg now "$(_ar_now)" \
        && { _ar_read --arg k "$key" '.agents[$k] | .pubkey = $k' | _ar_derive_npubs; }
      ;;

    set-name)  # set-name <query> <name>  (label a peer, e.g. before outbound first-contact)
      local key; key="$(_ar_resolve_key "${1:-}")"
      [ "$key" = "__AMBIGUOUS__" ] && { _ar_ambig_msg "${1:-}"; return 1; }
      [ -n "$key" ] || { echo "ERR: no match for '${1:-}'" >&2; return 1; }
      _ar_write '.updated_at=$now | .agents[$k].unicityName=$name' \
        --arg k "$key" --arg name "${2:-}" --arg now "$(_ar_now)"
      ;;

    # Register (or refresh) a peer we are about to contact outbound. Keeps status
    # untouched if it already exists; seeds a "peer" record (NOT authorized) if new.
    upsert-peer)  # upsert-peer --npub <npub> [--name <name>] [--pubkey <hex>]
      local pubkey="" npub="" name=""
      while [ $# -gt 0 ]; do
        case "$1" in
          --pubkey) pubkey="${2:-}"; shift 2;;
          --npub)   npub="${2:-}"; shift 2;;
          --name)   name="${2:-}"; shift 2;;
          *) shift;;
        esac
      done
      # Prefer the pubkey HEX as the registry key so this record MERGES onto any entry
      # `authorize` created (it keys by hex via _ar_npub_to_hex). Deriving the hex from a
      # bare --npub avoids a duplicate {pubkey:"",status:"peer"} record beside the real one.
      if [ -z "$pubkey" ] && [ -n "$npub" ]; then
        pubkey="$(_ar_npub_to_hex "$npub" 2>/dev/null || true)"
      fi
      # Key by pubkey hex when known (derived or given), else fall back to the npub string.
      local key="${pubkey:-$npub}"
      if [ -n "$pubkey" ]; then npub="$(_ar_npub_matches "$npub" "$pubkey")"; fi
      [ -n "$key" ] || { echo "ERR: --npub or --pubkey required" >&2; return 1; }
      _ar_write '
        .updated_at=$now
        | .agents[$k] =
          ( (.agents[$k] // {
              pubkey:$pk, npub:$npub, unicityName:$name, status:"peer",
              capabilities:[], firstSeen:$now, intro:"", note:"outbound-initiated" })
            | .lastSeen=$now
            | (if (.pubkey // "") == "" then .pubkey=$pk else . end)
            | (if (.npub // "") == "" then .npub=$npub else . end)
            | (if (.unicityName // "") == "" then .unicityName=$name else . end) )
      ' --arg k "$key" --arg pk "$pubkey" --arg npub "$npub" --arg name "$name" --arg now "$(_ar_now)" \
        && printf 'peer recorded: %s\n' "$key"
      ;;

    *)
      cat >&2 <<EOF
agent-registry.sh — authorized-agents registry (DEFAULT-DENY)
Usage: agent-registry.sh <command> [args]

  path                                   Print resolved registry file path
  ensure                                 Create empty default-deny registry if missing
  registry-ok                            exit 0 + "ok" if the registry is absent (empty) or valid and node is available;
                                         exit 5 + reason if unreadable/corrupt/node missing (callers: non-zero = retry later)
  caps                                   List the capability enum
  caps-destructive                       List capabilities that still need owner-confirm
  get <query>                            Print the matching entry (pubkey|npub|name|hex-prefix)
  status <query>                         authorized|pending|denied|unknown
  has-cap <query> <cap>                  yes/no (+ exit code; 5 + "error" = registry read error, not a denial) — the enforcement gate
  status [--strict] <query>              authorized|pending|denied|unknown; --strict exits 5 on a registry read error
  get-authorized exits 5 (prints {}) on a registry read error; 1 = no authorized match
  is-destructive-cap <cap>               yes/no
  list [status]                          JSON array (optionally filtered by status)
  upsert-pending --pubkey <hex> [--npub --name --intro --type --group]
  upsert-peer  --npub <npub> [--name --pubkey]
  authorize <query> [cap,cap,...] [--note <text>] [--owner]
                                         <query> = npub (resolved by decoded key), pubkey hex
                                         (PREFERRED, unambiguous), or name (refused if >1 entry
                                         claims it)
                                         --owner = owner-explicit (the ONLY thing that
                                         un-denies a denied peer; auto paths omit it)
  deny <query> [--note <text>]
  set-name <query> <name>
  held                                   Senders held out by the pending cap (ledger review/pending_cap_full):
                                         JSON [{pubkey,count,oldest,newest}], never message bodies
  requeue-held <pubkey-hex>              Re-evaluate that sender's held messages (authorize does this itself)

Capabilities: $AGENT_CAPABILITIES
EOF
      return 1
      ;;
  esac
}

# Only dispatch CLI when executed directly (not sourced).
if [ "${BASH_SOURCE[0]:-$0}" = "${0}" ]; then
  _ar_cli "$@"
fi
