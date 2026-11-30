# A2A live acceptance — PASSED

Generated 2026-11-30T09:37:15.506Z  ·  2.1.322 (Claude Code)  ·  codex-cli 0.163.0
Private relay, two throwaway identities, real harness turns (no stubs). 20 message(s) per direction; first message per direction reported separately as cold start.

## claude->codex

| metric (ms from publish attempt) | warm p50 | warm p95 | warm max | cold (1st) |
|---|---:|---:|---:|---:|
| publish_to_relay_accepted | 912 | 1012 | 1012 | 906 |
| publish_to_durable_intake | 910 | 1003 | 1003 | 920 |
| publish_to_queued | 1549 | 1640 | 1640 | 1544 |
| publish_to_harness_start | 1757 | 1850 | 1850 | 1811 |
| publish_to_turn_finished | 3387 | 4996 | 4996 | 4477 |
| publish_to_reply_relay_accepted | 4542 | 5986 | 5986 | 5473 |
| publish_to_reply_durable_at_sender | 4540 | 5978 | 5978 | 5471 |
| publish_to_sender_harness_start | 6417 | 7752 | 7752 | 7313 |
| full_round_trip | 9809 | 12448 | 12448 | 10568 |

## codex->claude

| metric (ms from publish attempt) | warm p50 | warm p95 | warm max | cold (1st) |
|---|---:|---:|---:|---:|
| publish_to_relay_accepted | 921 | 994 | 994 | 924 |
| publish_to_durable_intake | 919 | 2707 | 2707 | 2993 |
| publish_to_queued | 1588 | 3380 | 3380 | 3661 |
| publish_to_harness_start | 2824 | 4637 | 4637 | 4767 |
| publish_to_turn_finished | 5543 | 7636 | 7636 | 7531 |
| publish_to_reply_relay_accepted | 6501 | 8591 | 8591 | 8502 |
| publish_to_reply_durable_at_sender | 6491 | 8579 | 8579 | 8516 |
| publish_to_sender_harness_start | 7385 | 9482 | 9482 | 9322 |
| full_round_trip | 9522 | 12095 | 12095 | 11317 |
