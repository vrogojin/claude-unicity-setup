# Codex Desktop wake kit (experiment X6)

**Question this answers:** can our host bridge put a pointer into a thread you opened in **Codex Desktop**, so that the turn runs and shows up in the Desktop window? We already have this working for the interactive Codex CLI on Linux: the shared app-server daemon and `thread/queue/add` passed the live gate on 0.163.0 (see `codex-live-gate-report.md`). The open point is whether Desktop threads live on that same daemon.

**Time:** about 20 min for the read-only probe plus the guarded queue test. Add about 20 min for optional experiment E3 (Desktop remote SSH project).
**Machine:** macOS or Windows with Codex Desktop installed. Codex now also ships inside the ChatGPT desktop app, so either app counts. The bash probe also runs on Linux if you use the Linux desktop preview.
**Writes:** none, except one optional pointer message in Step 3, which needs your typed confirmation. The kit never starts, stops or restarts a daemon, never touches auth files, and never connects to Desktop's private `ipc` socket.

## What the docs say (labelled)

| Claim | Status | Source |
|---|---|---|
| Desktop and the VS Code extension ship a pinned `codex` binary and run the app server as a **long-running child process over stdio** | **sourced** (Feb 2026, may be stale) | openai.com/index/unlocking-the-codex-harness |
| The daemon "backs the `codex app-server` lifecycle commands used by remote clients such as the desktop and mobile apps"; it targets Codex launched over SSH. The TUI attaches to a discovered daemon, or else starts an embedded server | **sourced** | github.com/openai/codex `codex-rs/app-server-daemon/README.md` |
| Daemon state lives in `CODEX_HOME/app-server-daemon/` (`app-server.pid`, `app-server-updater.pid`, `daemon.lock`, `settings.json`) | **sourced** | same README |
| The control socket is `CODEX_HOME/app-server-control/app-server-control.sock`. On Linux 0.163.0 it is a symlink into `/tmp/codex-daemon-<uid>/` | Linux: **verified locally**. macOS path: **inferred** to be the same | live gate report, defect D1 |
| **Windows uses an AF_UNIX socket, not a named pipe.** The daemon supports Windows; auto-attach requires the socket path to fit "108-byte AF_UNIX limit" (shorten `CODEX_HOME` if needed); start needs a non-elevated terminal | **sourced** | daemon README; issue #22965 (Desktop remote SSH uses `--listen unix://` plus `codex app-server proxy`) |
| No official doc names a Windows named pipe for Codex | **sourced (absence)** | searched official docs and issues. The probe lists `\\.\pipe\*codex*` anyway |
| Windows Desktop is an MSIX `OpenAI.Codex_<ver>` that bundles `codex.exe` as its app server, and the Desktop respawns it | **sourced** | issue #36778 |
| For a **remote SSH project**, Desktop starts the remote app server "through SSH, using the remote user's login shell", with `--listen unix://` plus `codex app-server proxy` | **sourced** | learn.chatgpt.com/docs/remote-connections; issue #22965 |
| A local Desktop thread is therefore probably **not** on the shared daemon, but a Desktop **remote-project** thread probably **is** on the remote host's daemon | **inferred**. Steps 2 and 5 test exactly this | — |
| `thread/queue/*` is experimental and verified only on 0.163.0. Desktop's bundled build is a different version | **verified locally** (0.163.0) / **inferred** (risk) | live gate report |

## Prerequisites (have ready)

1. Codex Desktop (or ChatGPT desktop with Codex), signed in, current version.
2. **Node.js ≥ 18** on PATH. No npm packages are needed.
3. Optional: the `codex` CLI on PATH. On Windows, Step 3 needs a `codex` binary to run `codex app-server proxy`; the probe falls back to Desktop's bundled `codex.exe` if it can find it.
4. An empty scratch folder, e.g. `~/kit-scratch` or `C:\kit-scratch`. Open it as a project in Desktop.
5. This folder (`codex-desktop/`), copied to the machine.

## Step 1: create the throwaway thread (2 min)

In Desktop, open the scratch folder as a project, start a **new local thread** and send:

```
KIT-SCRATCH-1: this is a throwaway test thread. Reply with OK only.
```

Wait for `OK`. Leave the window open on that thread. The marker `KIT-SCRATCH` is how the probe finds this thread, and Step 3 refuses to write to any thread without it.

## Step 2: run the read-only probe (3 min)

macOS / Linux (run from inside the kit folder):

```bash
cd codex-desktop && bash probe-macos.sh
```

Windows (use **Windows PowerShell**, not an elevated one; `Get-AppxPackage` behaves best there):

```powershell
cd codex-desktop; powershell -NoProfile -ExecutionPolicy Bypass -File .\probe-windows.ps1
# if it shows loopback TCP listeners on a codex app-server process, also try:
powershell -NoProfile -ExecutionPolicy Bypass -File .\probe-windows.ps1 -TryLoopbackWs
```

**Expected output:** sections `os`, `desktop app bundles` / `desktop app packages (MSIX)`, `codex cli`, `CODEX_HOME layout`, `processes`, one block per `app-server pid N` (parent process, fd 0/1 PIPE or not, unix sockets, TCP listeners), then `JSON-RPC probe` and `summary`. The probe writes `kit-desktop-probe-<ts>.txt` and, if a socket was found, `kit-list-<ts>.json`. If no daemon is running, the JSON-RPC section says so. That is a valid result.

Optional: repeat Step 2 with Desktop **quit** to see which processes and sockets belong to Desktop and which belong to a CLI daemon.

## Reading the result

| What you see | Meaning | Next |
|---|---|---|
| `marker "KIT-SCRATCH" FOUND in a loaded thread` | **Desktop's local thread is on the shared daemon.** This is the best case | Step 3 |
| A control socket exists and threads are listed, but the marker is NOT found; the Desktop's `codex app-server` has its parent = the Desktop app and fd 0/1 = PIPE | Desktop runs its own **stdio child**, separate from the daemon (matches the Feb 2026 doc) | Step 4 (E3). Local Desktop wake is "unsupported" |
| `CONTROL_SOCKET=absent`, no daemon | No shared daemon on this machine; Desktop is stdio-only | Step 4 (E3), or stop |
| Windows: the proxy errors (e.g. `os error 10050`) or the `ws` handshake is refused | The AF_UNIX/proxy path is broken on this Windows build (a known issue class) | Send the report back. Try `-TryLoopbackWs` |
| `jsonl` works but `ws` fails through the proxy (Windows) | The proxy wants newline JSON. Useful protocol fact | Use `--proxy-mode jsonl` in Step 3 |

## Step 3: guarded queue test (5 min; only if the marker was found)

This performs **one write**: `thread/queue/add` with the fixed text `KIT-PING <nonce>: … Reply with exactly KIT-PONG <nonce> …`. Nothing else is sent: no `turn/start`, no model/cwd/sandbox/approval overrides. The probe refuses if the thread is not loaded, is ephemeral, lacks the marker, or is not idle. Before sending, it asks you to type the last 6 characters of the thread id.

```bash
# macOS / Linux — take THREAD from the `<-- MARKER` line of Step 2
node codex-appserver-probe.mjs queue-test --thread <THREAD-UUID>
```

```powershell
# Windows (AF_UNIX via the codex proxy; add --proxy-mode jsonl if Step 2 said so)
node .\codex-appserver-probe.mjs queue-test --proxy --sock "$env:USERPROFILE\.codex\app-server-control\app-server-control.sock" --thread <THREAD-UUID>
```

**Expected output:** `queued (id …)`, then `turn STARTED +~1-4 s`, then `agent replied +~5-15 s: KIT-PONG <nonce>`. The probe then asks whether the message is visible in Desktop **without reloading**. Answer `y`, `n` or `reload-needed`.

**Variant 3b, busy queueing (optional, 3 min):** in the Desktop thread, ask for something long, e.g. "write a 500-word story about a lighthouse". While it streams, run the same command with `--allow-busy`. **Pass:** the story finishes untouched, then KIT-PING runs as its own separate turn.

If the item never starts within `--timeout` (default 180 s), the probe offers to delete **its own** queued item. Answer `y`.

### Pass / fail

* **PASS (direct Desktop wake feasible):** the marker was found, the turn started within 10 s, KIT-PONG was replied, it was visible in Desktop live (or after a reload, recorded as partial), and in 3b the human turn was not interrupted.
* **PARTIAL:** it ran but was visible only after a reload or restart. That still works for a waker; the UX caveat gets documented.
* **FAIL:** the marker was not on the daemon, or `queue/add` errored (record the error: likely a version gate or an unknown method on Desktop's build), or the item stayed queued (nobody drains the queue for Desktop).

## Step 4 (E3, optional, about 20 min): Desktop remote SSH project

Run this only if you have an SSH host (Linux or macOS) with the `codex` CLI that you are comfortable using for a throwaway thread. Desktop starts that host's app server over SSH, so if its threads land on the host's daemon, our bridge **on that host** could wake a Desktop-visible thread.

1. Desktop → Settings → Connections → add the host. Open an empty folder on it, e.g. `~/kit-scratch-remote`.
2. Start a thread there with `KIT-SCRATCH-REMOTE: reply OK`.
3. On the **host** (over SSH), from a copy of this folder: `bash probe-macos.sh --marker KIT-SCRATCH-REMOTE`.
4. If the marker is found, run Step 3 on the host (`node codex-appserver-probe.mjs queue-test --thread <id> --marker KIT-SCRATCH-REMOTE`), and watch Desktop.

**PASS:** the marker was found on the host's daemon, and the pointer ran and was visible in Desktop. This would make "Desktop remote project + host bridge" a supported Desktop path.

## What to send back

1. `kit-desktop-probe-*.txt` from Step 2 (and Step 4 if run). Secrets and your home path are redacted, but please skim it before sending.
2. `kit-list-*.json` and `kit-queue-test-*.json`. Thread previews and cwd paths are hidden by default; never add `--show-preview` or `--full-paths` to output you send.
3. Desktop version (Help/About), OS version, and your answers: live-visible? 3b interrupted? remote variant result?
4. Optional: a screenshot of the Desktop thread showing KIT-PING/KIT-PONG.

## Safe cleanup

* In Desktop, archive or delete the `KIT-SCRATCH` thread(s), then delete the scratch folder(s).
* Delete the kit folder and its `kit-*.txt` / `kit-*.json` outputs.
* Nothing else to undo. The kit started no daemon, changed no config and stored no credentials. Do **not** run `codex app-server daemon stop` on Desktop's or your own daemon because of this kit. If you must stop a stray process, kill it by its PID, never with `pkill -f`.

## Safety notes

* The JSON-RPC client has a hard allow-list (`initialize`, `thread/loaded/list`, `thread/read`, plus `thread/queue/add|list|delete` in queue-test only). It never answers approval requests; Desktop owns them.
* `--ws` refuses non-loopback hosts. Never expose an app-server listener to a network.
* Every finding is version-specific. Record the Desktop and bundled `codex` versions; the experimental queue API may differ from 0.163.0.
