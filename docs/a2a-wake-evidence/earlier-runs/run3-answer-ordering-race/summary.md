# A2A live acceptance — NOT PASSED

Generated 2026-11-30T09:51:54.685Z  ·  2.1.322 (Claude Code)  ·  codex-cli 0.163.0
Private relay, two throwaway identities, real harness turns (no stubs). 20 message(s) per direction; first message per direction reported separately as cold start.

## claude->codex

| metric (ms from publish attempt) | warm p50 | warm p95 | warm max | cold (1st) |
|---|---:|---:|---:|---:|
| publish_to_relay_accepted | 922 | 1305 | 1305 | 904 |
| publish_to_durable_intake | 927 | 1316 | 1316 | 915 |
| publish_to_queued | 1570 | 2027 | 2027 | 1555 |
| publish_to_harness_start | 1786 | 2246 | 2246 | 1857 |
| publish_to_turn_finished | 3499 | 4123 | 4123 | 7472 |
| publish_to_reply_relay_accepted | 4646 | 5155 | 5155 | 8476 |
| publish_to_reply_durable_at_sender | 4644 | 5167 | 5167 | 8487 |
| publish_to_sender_harness_start | 6531 | 7071 | 7071 | 10218 |
| full_round_trip | 9847 | 14226 | 14226 | 14033 |

## codex->claude

| metric (ms from publish attempt) | warm p50 | warm p95 | warm max | cold (1st) |
|---|---:|---:|---:|---:|
| publish_to_relay_accepted | 910 | 1025 | 1025 | 1021 |
| publish_to_durable_intake | 905 | 1018 | 1018 | 1016 |
| publish_to_queued | 1585 | 1702 | 1702 | 1706 |
| publish_to_harness_start | 2830 | 3130 | 3130 | 2950 |
| publish_to_turn_finished | 5544 | 8342 | 8342 | 5511 |
| publish_to_reply_relay_accepted | 6554 | 9307 | 9307 | 6467 |
| publish_to_reply_durable_at_sender | 6546 | 9297 | 9297 | 6486 |
| publish_to_sender_harness_start | 7452 | 10163 | 10163 | 7337 |
| full_round_trip | 9539 | 12108 | 12108 | 9891 |

## busy burst claude->codex (5 back-to-back messages)

all replied: true · all answers correct: true · processed FIFO: true

| metric (ms) | p50 | p95 | max |
|---|---:|---:|---:|
| publish → durable receipt (while receiver busy) | 961 | 1057 | 1057 |
| previous turn finished → next dispatch | 191 | 208 | 208 |

## busy burst codex->claude (5 back-to-back messages)

all replied: true · all answers correct: true · processed FIFO: true

| metric (ms) | p50 | p95 | max |
|---|---:|---:|---:|
| publish → durable receipt (while receiver busy) | 898 | 948 | 948 |
| previous turn finished → next dispatch | 167 | 175 | 175 |
