#!/bin/bash
# state-overflow.sh — shared by on-dm.sh, on-group-message.sh and agent-comms-check.sh (SOURCED, defines things only).
#
# The shared message state file holds at most CLASSIFY_MAX_UNCLASSIFIED (default 500) unclassified messages: past that the OLDEST
# unclassified ones are stamped `overflow` so a flood cannot make every classifier run unboundedly expensive. The stamp is a
# terminal "not processed" verdict, so WHO may be stamped matters: a message that is priority, from the owner, or from an AUTHORIZED
# registry sender is EXEMPT and is never a victim (if the exempt messages alone exceed the cap the cap is simply not enforced for
# them). The exempt set is computed inside the single jq pass that stamps (registry via --slurpfile, owner identity via --arg), never
# per message.
#
# Everything here works on files/--slurpfile, never on argv values that scale with the data.

# jq definitions; prepend to a program:  jq "$OVF_DEFS"' <main expression>'
OVF_DEFS='
def exempt($reg; $owner; $oname):
  ((.from // "") | tostring) as $f
  | (.priority == true)
    or ($owner != "" and $f == $owner)
    or ($oname != "" and ((.from_name // "") | tostring) == $oname)
    or ((($reg.agents // {})[$f].status // "") == "authorized");
# stamp up to $over of the OLDEST unclassified NON-exempt messages; input is the state object; output {messages, n}
def apply_overflow($over; $reg; $owner; $oname):
  reduce range(0; (.messages | length)) as $i ({n: 0, m: .messages};
    if (.n < $over) and (.m[$i].authz == null) and ((.m[$i] | exempt($reg; $owner; $oname)) | not)
    then .n += 1 | .m[$i].authz = {role: "agent", status: "overflow", classified: true, reason: "state-file backlog cap"}
    else . end)
  | {messages: .m, n: .n};
# retention: input is the messages array; evicts the oldest CLASSIFIED ones (an unclassified message is never dropped, so an exempt
# unclassified message can never be lost here); output {out, ovf} where ovf counts evicted overflow victims
def trim_state($cap):
  if length <= $cap then {out: ., ovf: 0} else
    (length - $cap) as $drop
    | reduce .[] as $m ({out: [], dropped: 0, ovf: 0};
        if (.dropped < $drop) and ($m.authz != null)
        then .dropped += 1 | .ovf += (if $m.authz.status == "overflow" then 1 else 0 end)
        else .out += [$m] end)
  end;
'

# ovf_prepare <hook-dir> <config-file> <tmpbase>
#   Sets OVF_REG_FILE (the registry JSON, or a file holding {}), OVF_OWNER, OVF_ONAME. Files it creates are <tmpbase>.reg and are the
#   caller's to remove. rc 70 = the registry exists but is not valid JSON (fail closed: the caller exits non-zero and the daemon retries).
OVF_REG_FILE=""; OVF_OWNER=""; OVF_ONAME=""
ovf_prepare() {
  local hd="$1" cfg="$2" base="$3" rp=""
  OVF_REG_FILE="$base.reg"; OVF_OWNER=""; OVF_ONAME=""
  if [ -f "$cfg" ]; then
    OVF_OWNER="$(jq -r '.owner_npub // ""' "$cfg" 2>/dev/null)" || OVF_OWNER=""
    OVF_ONAME="$(jq -r '.owner_nametag // ""' "$cfg" 2>/dev/null)" || OVF_ONAME=""
  fi
  rp="$(bash "$hd/agent-registry.sh" path 2>/dev/null)" || rp=""
  if [ -n "$rp" ] && [ -f "$rp" ]; then
    jq -e 'type == "object"' "$rp" >/dev/null 2>&1 || { echo "state-overflow: registry $rp is not valid JSON — cannot compute the exempt set" >&2; return 70; }
    cp "$rp" "$OVF_REG_FILE" 2>/dev/null || return 74
  else
    printf '{}' > "$OVF_REG_FILE" || return 74
  fi
  return 0
}
