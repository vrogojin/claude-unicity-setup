# A2A live acceptance — PASSED

Generated 2026-11-30T10:05:57.829Z  ·  2.1.322 (Claude Code)  ·  codex-cli 0.163.0
Private relay, two throwaway identities, real harness turns (no stubs). 20 message(s) per direction; first message per direction reported separately as cold start.

## claude->codex

| metric (ms from publish attempt) | warm p50 | warm p95 | warm max | cold (1st) |
|---|---:|---:|---:|---:|
| publish_to_relay_accepted | 920 | 1057 | 1057 | 910 |
| publish_to_durable_intake | 915 | 1054 | 1054 | 921 |
| publish_to_queued | 1552 | 1742 | 1742 | 1571 |
| publish_to_harness_start | 1775 | 1994 | 1994 | 1854 |
| publish_to_turn_finished | 3489 | 4191 | 4191 | 4767 |
| publish_to_reply_relay_accepted | 4603 | 5188 | 5188 | 5708 |
| publish_to_reply_durable_at_sender | 4598 | 5183 | 5183 | 5704 |
| publish_to_sender_harness_start | 6511 | 6944 | 6944 | 7444 |
| full_round_trip | 9923 | 33549 | 33549 | 10379 |

## codex->claude

| metric (ms from publish attempt) | warm p50 | warm p95 | warm max | cold (1st) |
|---|---:|---:|---:|---:|
| publish_to_relay_accepted | 920 | 1273 | 1273 | 915 |
| publish_to_durable_intake | 915 | 1252 | 1252 | 911 |
| publish_to_queued | 1596 | 2173 | 2173 | 1583 |
| publish_to_harness_start | 2843 | 3841 | 3841 | 2780 |
| publish_to_turn_finished | 5829 | 7092 | 7092 | 5406 |
| publish_to_reply_relay_accepted | 6781 | 8091 | 8091 | 6347 |
| publish_to_reply_durable_at_sender | 6780 | 8085 | 8085 | 6342 |
| publish_to_sender_harness_start | 7686 | 8969 | 8969 | 7227 |
| full_round_trip | 9694 | 11078 | 11078 | 9381 |

## busy burst claude->codex (5 back-to-back messages)

all replied: true · all answers correct: true · processed FIFO: true

| metric (ms) | p50 | p95 | max |
|---|---:|---:|---:|
| publish → durable receipt (while receiver busy) | 898 | 923 | 923 |
| previous turn finished → next dispatch | 201 | 248 | 248 |

## busy burst codex->claude (5 back-to-back messages)

all replied: true · all answers correct: true · processed FIFO: true

| metric (ms) | p50 | p95 | max |
|---|---:|---:|---:|
| publish → durable receipt (while receiver busy) | 930 | 944 | 944 |
| previous turn finished → next dispatch | 171 | 179 | 179 |
