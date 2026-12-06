# Codex Desktop adapter: verification kit

This kit checks whether `lib/a2a-adapters/codex-desktop.mjs` can put an A2A pointer into a thread that you opened in **Codex Desktop**, and whether that
pointer runs as a turn in the **original Desktop thread**. It runs the repository's real adapter code. Background, sources and the support matrix are in
[`docs/a2a-codex-desktop.md`](../../a2a-codex-desktop.md).

* **Who runs it:** the Codex side (Unibro owns the independent Windows run on Rocinante). It also runs on macOS and Linux.
* **What it runs:** one Node script, `desktop-adapter-kit.mjs`, started with `node`. It uses only Node built-ins and this repository. It uses **no PowerShell
  script**. On Windows it calls the plain system tools `where`, `tasklist` and `netstat`, read-only. On macOS and Linux it calls `which` and `ps`.
* **Writes:** `probe` writes nothing to Codex. `queue-test` writes **one pointer per sample**, and only after you type the last 6 characters of the thread id.
  The kit never starts, stops or restarts a daemon or Desktop. It never edits Codex's files or config, never answers approvals, never calls `turn/start`,
  `thread/resume` or `thread/queue/start`, and never takes focus. Its only write is `thread/queue/add`, plus `thread/queue/delete` for its own item after a miss.
* **Time:** about 10 minutes for `probe`. Each matrix row takes about 10 to 30 minutes, depending on `--count`.

## Prerequisites

1. Codex Desktop, signed in. Record its version (Help, then About) and the bundled CLI version. On Windows the bundled `codex.exe` lives inside the MSIX
   package (`OpenAI.Codex_<version>`). `where codex` may list it.
2. Node.js 18 or later on PATH (`node --version`).
3. A clone of this repository on the branch `feat/a2a-codex-desktop-adapter`. No `npm install` is needed for the kit.
4. A **throwaway thread**. In Desktop, open an empty scratch folder as a project, start a new local thread and send `KIT-SCRATCH: reply OK`. Then get the
   thread's **exact id**. Use Desktop's copy-id action if your build has one. Otherwise take it from the newest session file name under
   `~/.codex/sessions/` (the uuid at the end), or run `probe` without `--thread`, which lists the thread ids loaded on each reachable server (ids only, no titles). The kit refuses a title or "latest",
   because the adapter only ever targets an exact id.

On Windows, use a **normal, non-elevated** PowerShell or `cmd` window and type the commands below one at a time. Do not wrap them in a `.ps1` file.

## Step 1: probe (read-only). Which app server backs the Desktop thread?

```
cd <clone>\docs\kits\codex-desktop-adapter
node desktop-adapter-kit.mjs probe --thread <THREAD-UUID> --codex "<absolute path to the codex.exe you want to test>" --try-embedded
```

On macOS or Linux, leave out `--codex` if `codex` is on PATH. Add `--codex-home <dir>` if Desktop uses a non-default `CODEX_HOME`.

**What the probe does:** it lists the codex binaries and their versions, the `CODEX_HOME` layout (whether the control socket and the daemon pid file
exist), and the codex/ChatGPT processes. On Windows it also lists their loopback TCP listeners, but it **does not connect to them**. It then asks each
reachable app server about the thread, using only `initialize`, `thread/loaded/list` and `thread/read`:

* `socket`: the control socket (macOS and Linux only; Node cannot dial AF_UNIX on Windows).
* `proxy`: `codex app-server proxy`, which pipes to the same control socket. On Windows this is the only way to reach it.
* `embedded` (only with `--try-embedded`): a **private** `codex app-server` over stdio on the same `CODEX_HOME`, the way `codex queue` works when no
  shared server is running. It only tells you whether the thread exists in the store.

It writes `kit-probe-<timestamp>.json` (home paths redacted) and prints a `verdict`:

| `verdict.backing` | Meaning | Next |
|---|---|---|
| `control-socket app server` | The thread is loaded on the server behind the control socket. This is the expected case for Desktop **remote-SSH** projects (on the remote host) and for CLI sessions | Step 2 with `--transport socket` (macOS/Linux) or `proxy` (Windows) |
| `Desktop-private app server (not on any reachable control socket)` | The thread exists, Desktop is running, but no reachable server has it loaded. Local Desktop runs its own stdio app server (official README: "local stdio desktop sessions (`Codex Desktop`)") | Only `--transport embedded` can reach it. This is the path the Dec 5 claim used. Step 2 with `embedded`, if you accept a private server |
| `none loaded (thread exists...)` | Desktop is closed, or the thread is unloaded | Test the `unloaded` / `app-closed` rows |
| `unknown (no app server reachable)` | No socket, no working proxy, no embedded check | Pass `--codex`, add `--try-embedded`, or start Desktop |
| `thread not found` | Wrong id, or a different `CODEX_HOME` | Fix the id or `--codex-home` |

## Step 2: queue-test (one guarded write per sample)

Set up the state you want to measure, then run:

```
node desktop-adapter-kit.mjs queue-test --thread <THREAD-UUID> --transport socket|proxy|embedded --state loaded|busy|unloaded|app-closed --codex "<codex path>" --count 5 --interval-sec 30 --accept-version <codex version reported by probe>
```

* `--state` is a **label you assert**. The kit does not change the state. `loaded`: the thread is open and idle in Desktop. `busy`: ask Desktop for something
  long (for example "write a 500-word story about a lighthouse"), then start the kit while it streams. `unloaded`: switch Desktop to another thread for at least 2
  minutes. The official app-server docs say an idle thread with no subscriber unloads after 60 s by default. `app-closed`: quit Desktop completely.
* For `unloaded` and `app-closed`, the kit sets `queueWhenUnloaded`, so the pointer may stay in the durable queue until the thread is next opened. Watch
  whether it runs when you reopen the thread. The kit retracts its own item at `--timeout-sec` (default 180) if it never started.
* `--accept-version` admits a version other than the verified `0.163.0` for this run only. The adapter refuses anything below `0.148.0`, the first release
  with `thread/queue/*`.
* The kit asks you to type the **last 6 characters** of the thread id. Anything else aborts, and nothing is sent.
* For each sample it records submit outcome, receipt-to-turn-start and receipt-to-turn-end latency, misses and duplicates (turns carrying the sample's
  marker). At the end it asks whether the turns appeared **in the original Desktop thread window**: `y` (live), `reload` (only after reopening), `n`, or
  `other` (a different thread). A turn in a substitute thread or CLI session is a **fail**.

The model in the thread sees a pointer that asks it to call `a2a_read`. In this kit that tool does not exist, so expect a short "tool not available" answer.
Only turn start and turn completion are measured.

## Evidence matrix (fill one row per run; attach the JSON files)

| Platform | Desktop build | Bundled CLI / app-server version | Transport | Mode (local / remote-SSH) | Thread continuity (y / reload / n / other) | State | Samples | Accepted | Misses | Duplicates | Receipt to turn start, median / p95 (ms) | Receipt to reply (turn end), median / p95 (ms) | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Windows 11 | | | proxy / embedded | local | | loaded | | | | | | | |
| Windows 11 | | | | local | | busy | | | | | | | |
| Windows 11 | | | | local | | unloaded | | | | | | | |
| Windows 11 | | | | local | | app-closed | | | | | | | |
| macOS | | | socket / embedded | local | | loaded / busy / unloaded / app-closed | | | | | | | |
| Linux | | | socket | local | | ... | | | | | | | |
| any client, Linux/macOS host | | | socket (on the host) | remote-SSH | | ... | | | | | | | |

Use at least `--count 5` per row, and `--count 20` for the row you want to change to `yes`. For the **two-identity check** that Unibro proposed, open two scratch threads,
run `queue-test` against thread A, and confirm that thread B shows no new turn. The hermetic test checks the adapter side (bindings `{A: T1, B: T2}`; a
submit for A touches only T1). The full check, with two A2A identities on one host where a DM to A wakes only A, needs the worker integration, which comes later.

## What each result decides

| Result | Decision |
|---|---|
| `loaded`: >= 19/20 started in the original thread, 0 duplicates, p95 receipt-to-start <= 10 s | Set `verified.wake_loaded: true` for that platform + transport + version. The adapter then reports `wake_loaded: yes` |
| `busy`: the human turn finishes untouched, then the pointer runs as its own turn, every time | `verified.wake_busy: true` (`yes`); otherwise it stays `queue_only` |
| `unloaded`: runs when the thread is reopened, not before | `wake_unloaded: queue_only` is correct. It never becomes `yes` without a resume, which the adapter refuses to send |
| `app-closed`: socket/proxy refuse (nothing sent); embedded queues and it runs on the next open | socket/proxy: `no` is correct. embedded: `queue_only` is correct |
| Turn appears only after a reload | Partial: allowed as `queue_only`, with a documented UX caveat |
| Turn appears in another thread or a CLI session, or any duplicate | **Fail**. Do not enable this transport on that platform; report the JSON |
| `probe` says Desktop-private and `embedded` misses | Local Desktop is not wakeable on that build; use a headless worker for that identity (owner opt-in) |
| `queue_add_rejected` / method not found | That build lacks or changed the experimental queue API; record the version |

## Cleanup

Archive the scratch thread in Desktop, then delete the scratch folder, the `kit-*.json` files and the `kit-state-*` folders. Nothing else needs undoing.
If you ever need to stop a stray process, stop it by its PID, never by a name pattern.
