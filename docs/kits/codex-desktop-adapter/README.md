# Codex Desktop adapter: verification kit

This kit checks whether `lib/a2a-adapters/codex-desktop.mjs` can put an A2A pointer into a thread that you opened in **Codex Desktop**, and whether that
pointer runs as a turn in the **original Desktop thread**. It runs the repository's real adapter code. Background, sources and the support matrix are in
[`docs/a2a-codex-desktop.md`](../../a2a-codex-desktop.md).

* **Who runs it:** the Codex side. It also runs on macOS and Linux.
* **What it runs:** one Node script, `desktop-adapter-kit.mjs`, started with `node`. It uses only Node built-ins and this repository. It uses **no PowerShell
  script**. On Windows it calls the plain system tools `where`, `tasklist` and `netstat`, read-only. On macOS and Linux it calls `which` and `ps`.
* **Embedded mode is OFF and is not a step of this kit.** It starts a private `codex app-server` on your real `CODEX_HOME`. Upstream `codex queue` refuses
  that combination, and nobody has shown it safe. We are asking the Codex developer first. Nothing below starts a private server.
* **Writes:** `probe` writes nothing to Codex. `queue-test` writes **one pointer per sample**, and only after you type the last 6 characters of the thread id.
  The kit never starts, stops or restarts a daemon or Desktop. It never edits Codex's files or config, never answers approvals, never calls `turn/start`,
  `thread/resume` or `thread/queue/start`, and never takes focus. Its only writes are `thread/queue/add`, and `thread/queue/delete` for its own item when
  **you** run the `retract` command (or pass `--retract-after-sec`). It opens **one** connection per run and polls at most every 2 seconds.
* **Time:** about 10 minutes for `probe`. Each matrix row takes about 10 to 30 minutes, depending on `--count`.

## Support tiers (the wording used everywhere)

| Tier | States | Meaning |
|---|---|---|
| **supported** | loaded and idle thread (and busy, if every pointer ran after the human turn) | the pointer starts a turn in the original thread, measured in the evidence matrix |
| **queued, not started** (`queue_only`, unloaded only) | unloaded thread. For Desktop closed (app-closed) the capability is `no` for socket/proxy | the pointer is **queued, not started**. It may be delivered when the thread is next resumed. This is **not a wake** and is never reported as "delivered" by the adapter |

**Remote-SSH is UNSUPPORTED in v1 (deferred technical debt).** There is no SSH test host, and the upstream Windows remote-SSH failure
(openai/codex issue #22965) is still open. The adapter reports all `no` ("remote-ssh unsupported in v1") if configured with `mode: "remote-ssh"`. Do not run
the kit against a remote-SSH project.

## Prerequisites

1. Codex Desktop, signed in. Record its version (Help, then About) and the bundled CLI version. On Windows the bundled `codex.exe` lives inside the MSIX
   package (`OpenAI.Codex_<version>`). `where codex` may list it.
2. Node.js 18 or later on PATH (`node --version`).
3. A clone of this repository on the branch `feat/a2a-codex-desktop-adapter`. No `npm install` is needed for the kit.
4. A **throwaway thread**. In Desktop, open an empty scratch folder as a project, start a new local thread and send `KIT-SCRATCH: reply OK`. Then get the
   thread's **exact id**. Use Desktop's copy-id action if your build has one. Otherwise take it from the newest session file name under
   `~/.codex/sessions/` (the uuid at the end), or run `probe` without `--thread`, which lists the thread ids loaded on each reachable server (ids only, no titles).
   The kit refuses a title or "latest", because the adapter only ever targets an exact id.

On Windows, use a **normal, non-elevated** PowerShell or `cmd` window and type the commands below one at a time. Do not wrap them in a `.ps1` file.

## Step 1: probe (read-only, no private server)

```
cd <clone>\docs\kits\codex-desktop-adapter
node desktop-adapter-kit.mjs probe --thread <THREAD-UUID> --codex "<absolute path to the codex.exe you want to test>"
```

On macOS or Linux, leave out `--codex` if `codex` is on PATH. Add `--codex-home <dir>` if Desktop uses a non-default `CODEX_HOME`.

The probe lists the codex binaries and versions, the `CODEX_HOME` layout (control socket, daemon pid file), and the codex/ChatGPT processes. On Windows it
also lists their loopback TCP listeners but **does not connect to them**. It then asks each reachable server about the thread, using only `initialize`,
`thread/loaded/list` and `thread/read`:

* `socket`: the control socket (macOS and Linux only; Node cannot dial AF_UNIX on Windows).
* `proxy`: `codex app-server proxy`, which pipes to the same control socket. On Windows this is the only way to reach it.

It writes `kit-probe-<timestamp>.json` (home paths redacted). Send us that file.

## Step 2: identify which server holds the loaded Desktop thread

Open the scratch thread in Desktop and keep it idle, then read `verdict` in the probe output (run `probe` without `--thread` to list loaded thread ids
if you need the id):

| `verdict.backing` | Meaning | Next |
|---|---|---|
| `control-socket app server` | The thread is loaded on the server behind the control socket | Step 3 with `--transport socket` (macOS/Linux) or `proxy` (Windows) |
| `Desktop-private app server (not on any reachable control socket)` | The thread exists and Desktop runs, but no reachable server has it loaded. Local Desktop runs its own stdio app server (official README: "local stdio desktop sessions (`Codex Desktop`)") | **Stop. Do not run Step 3.** Socket and proxy cannot reach it. Send us the JSON; the only remaining route is the experimental embedded mode, which waits for the Codex developer's answer |
| `none loaded (thread exists...)` | Desktop is closed, or the thread is unloaded | Step 3 would be refused for `loaded`/`busy`; for `unloaded` it can only queue (queued, not started) |
| `unknown (no app server reachable)` | No socket and no working proxy | Start Desktop, or pass `--codex` |
| `thread not found` | Wrong id, or a different `CODEX_HOME` | Fix the id or `--codex-home` |

## Step 3: guarded queue-test (one write per sample)

**Primary path for the Windows Store Desktop: `--transport bundled-cli --codex "<path of the Store-bundled codex.exe>"`.** The write is the bundled binary's own
`codex.exe queue --thread <uuid> --message <pointer>` (argv array, never a shell, never `--resume`/`--remote`/`--no-daemon`, inherited environment). The binary's
`--version` is recorded in the evidence row (`binaryVersion`). The kit observes the thread through the control socket/proxy if one answers; if none does the run
is **blind** (allowed for `--state loaded|busy` only): each sample reports `unknown`, never "not started", and you confirm in the Desktop window. `--state unloaded`
and `app-closed` stay refused unless the same-run probe (or a fresh saved one) shows a Desktop-attached server holds the thread. Unverified, open questions:
the receipt format the binary prints, its behaviour on an unloaded thread, back-to-back queueing, whether the Store package's `WindowsApps` executable can be launched directly by path, and whether `codex queue` can start a daemon when Desktop is closed. `socket`/`proxy` remain for builds whose Desktop exposes a control socket.

Set up the state you want to measure, then run:

```
node desktop-adapter-kit.mjs queue-test --thread <THREAD-UUID> --transport bundled-cli|socket|proxy --state loaded|busy|unloaded|app-closed --codex "<codex path>" --count 5 --interval-sec 30 --accept-version <exact version string reported by probe, e.g. 0.174.0-alpha.17>
```

* `--state` is a **label you assert**. The kit does not change the state. `loaded`: the thread is open and idle in Desktop. `busy`: ask Desktop for something
  long (for example "write a 500-word story about a lighthouse"), then start the kit while it streams. `unloaded`: switch Desktop to another thread for at least 2
  minutes (an idle thread with no subscriber unloads after 60 s by default). `app-closed`: quit Desktop completely.
* For `unloaded` and `app-closed` the pointer may stay in the durable queue until you reopen the thread. This is the **queued, not started** tier (capability `queue_only` for unloaded, `no` for app-closed): not a wake.
  `unloaded` and `app-closed` are refused (exit 4, nothing sent) unless a Desktop-attached control-socket server holds the thread: the kit probes in the
  same run, or accepts a saved `kit-probe-*.json` in `--out` for the same CODEX_HOME and thread id that is at most 10 minutes old and whose verdict is
  `control-socket app server`. A thread the control socket does not hold looks exactly like a Desktop-private thread, and queueing there would give it two owners.
* **The kit never retracts on its own.** A pointer that did not start stays queued, and the kit prints the exact command, for example
  `node desktop-adapter-kit.mjs retract --thread <T> --ref <64 hex> --transport socket --codex "<path>"`. Run it after you reopened the thread and looked.
  It asks for the last 6 characters again and deletes only the item with that marker. `--retract-after-sec S` turns on automatic retract after S seconds
  (default 0 = never).
* `--timeout-sec` (default 180) only bounds how long the kit watches one sample.
* `--accept-version` admits a version other than the verified `0.163.0` for this run only. Pass the full string the binary prints (for example `0.174.0-alpha.17`): it matches **exactly** that build. A bare `0.174.0` admits every build of that core, pre-releases included, so pass it only if you mean that. Anything whose numeric core is below `0.148.0` is refused.
* `--codex` must be an absolute path to an existing regular file (`.exe` on Windows; `.cmd`, `.bat` and `.ps1` are refused). The kit prints the resolved real path, runs `<codex> --version` and refuses if it does not answer; the version is recorded as `codexVersionAtLaunch`. On a timeout the adapter kills only the direct child (then force-kills it after a short grace); grandchildren it may have started are not reached.
* **Evidence honesty.** A blind run, a lost connection or an unresolved submit makes the row `tier: unknown` and counts in `unknownOutcomes`; the `--state` label alone never produces a `supported` tier: the tier is derived (`deriveKitTier`, `lib/a2a-adapters/codex-desktop-grade.mjs`) from the samples: a partial run (fewer samples than requested) or an unreadable duplicate count is `unknown`; it needs >= 95% of pointers to start a turn, p95 receipt-to-start <= 10 s, no duplicates, none rejected or stalled, and your `y` answer that the turns appeared in the original window (`reload` = queued, not started; `n`/other = not supported). A scripted `retract` needs a socket/proxy: in a blind run the kit instead prints "open the thread in Desktop and delete the queued item containing the marker <marker>".
* An ambiguous `codex queue` result stays unresolved (blind: forever) until `node desktop-adapter-kit.mjs clear-ambiguous --state-dir <the run's kit-state-* dir> --ref <64 hex>`; check the Desktop thread first.
* If the queue is paused (after an interrupt in Desktop, only `thread/queue/start` releases it), the kit records `stalled` with the reason. With no earlier activity seen on the thread the reason says "no dispatch observed (unknown build behaviour)" instead of "paused".
* If a submit is ambiguous and reconcile cannot find the pointer, or the connection is lost while watching, the sample is `unknown` (never "not started"), the retract command is printed, and every possibly-queued pointer is listed again in the final summary. It never sends
  `thread/queue/start`.
* For each sample it records submit outcome, receipt-to-turn-start and receipt-to-turn-end latency, misses and duplicates. At the end it asks whether the
  turns appeared **in the original Desktop thread window**: `y` (live), `reload` (only after reopening), `n`, or `other` (a different thread). A turn in a
  substitute thread or CLI session is a **fail**.

The model in the thread sees a pointer that asks it to call `a2a_read`. In this kit that tool does not exist, so expect a short "tool not available" answer.
Only turn start and turn completion are measured.

## Evidence matrix (one row per run; attach the JSON files)

For `bundled-cli` rows put the `binaryVersion` from the JSON (the `--version` of the exact binary passed with `--codex`) in the "Bundled CLI / app-server version" column and note `observation: unavailable` if the run was blind.

| Tier | Platform | Desktop build | Bundled CLI / app-server version | Transport | Mode | Thread continuity (y / reload / n / other) | State | Samples | Accepted | Misses | Duplicates | Receipt to turn start, median / p95 (ms) | Receipt to turn end, median / p95 (ms) | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| supported | Windows 11 | | | proxy | local | | loaded | | | | | | | |
| supported | Windows 11 | | | proxy | local | | busy | | | | | | | |
| queued, not started | Windows 11 | | | proxy | local | | unloaded | | | | | | | |
| queued, not started (cap `no`) | Windows 11 | | | proxy | local | | app-closed | | | | | | | |
| supported | macOS | | | socket | local | | loaded / busy | | | | | | | |
| queued, not started | macOS | | | socket | local | | unloaded / app-closed | | | | | | | |
| supported | Linux | | | socket | local | | loaded / busy | | | | | | | |
| UNSUPPORTED in v1 | any | | | socket | remote-SSH | | not tested (deferred technical debt) | | | | | | | |

Use at least `--count 5` per row, and `--count 20` for the row you want to change to `yes`. For the **two-identity check**, open two scratch threads, run
`queue-test` against thread A, and confirm that thread B shows no new turn. The hermetic test checks the adapter side. The full check, with two A2A
identities on one host, needs the worker integration, which comes later.

## What each result decides

| Result | Decision |
|---|---|
| `loaded`: >= 19/20 started in the original thread, 0 duplicates, p95 receipt-to-start <= 10 s | Set `verified.wake_loaded: true` for that platform + transport + version. The adapter then reports `wake_loaded: yes` (tier **supported**) |
| `busy`: the human turn finishes untouched, then the pointer runs as its own turn, every time | `verified.wake_busy: true` (`yes`); otherwise it stays `queue_only` |
| `unloaded`: runs when the thread is reopened, not before | `wake_unloaded: queue_only` is correct (tier **queued, not started**). It never becomes `yes` without a resume, which the adapter refuses to send |
| `app-closed`: socket/proxy refuse (nothing sent) | `no` is correct for socket/proxy |
| Turn appears only after a reload | Partial: allowed as `queue_only`, with a documented UX caveat |
| Turn appears in another thread or a CLI session, or any duplicate | **Fail**. Do not enable this transport on that platform; report the JSON |
| `probe` says Desktop-private | Local Desktop is not wakeable through socket/proxy on that build. Report it; do not try embedded; use a headless worker for that identity (owner opt-in) |
| `queue_add_rejected` / method not found | That build lacks or changed the experimental queue API; record the version |
| `stalled` | The queue is paused or not progressing. Record it; an operator must release it in Desktop |

## Cleanup

Archive the scratch thread in Desktop, then delete the scratch folder, the `kit-*.json` files and the `kit-state-*` folders. Nothing else needs undoing.
If you ever need to stop a stray process, stop it by its PID, never by a name pattern.
