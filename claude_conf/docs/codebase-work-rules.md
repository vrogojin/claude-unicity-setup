# Rules for any work on a codebase

These rules bind every agent and harness (interactive sessions, workers, reviewers, and every harness run by the Praxis dev platform). They are the canonical text; `CLAUDE.md`, `AGENTS.md` and the skills point here.

## 1. Code health after every modification round

Once a modification round is finished AND its relevant tests pass, verify and correct the change set before it ships:

* **No duplication**, functional or syntactic: search the map (rule 3) for an existing helper before adding one; merge near-copies.
* **No dead code**: remove unused functions, exports, flags, branches, files and stale comments the change left behind.
* **No spaghetti**: one responsibility per function and file; shallow nesting; explicit dependencies; no hidden shared state.
* **No large files**: split by responsibility before a file grows past its limit (this repo: `lib/size-lint.mjs`, ratcheting baseline in `docs/size-baseline.json`).
* **Formatting follows the language's industry standard** and the project's configured formatter/linter (e.g. gofmt, rustfmt/clippy, Prettier/ESLint, shellcheck-clean bash).
* **File structure follows the project's conventions** (and the language's standard layout where the project has none); new files go where the structure says, not where it is convenient.

Run the correction pass after the tests pass, then re-run the tests. A health fix never changes behaviour. Do not mix it into a bug fix's logic; keep it a separate commit.

## 2. Keep the map and index in sync

After step 1 is done, regenerate and update the mapping and indexing files in the same change (this repo: `node lib/gen-codemap.mjs` for `docs/CODEMAP.md`, plus the hand-written `AGENTS.md`).

The map must let an agent understand the whole project, and any piece of it, WITHOUT opening source. So it carries, for every module, file, and exported function/method/class:

* a short plain-language explanation of what it does and why it exists (not just its name),
* its dependencies (imports) and its dependents (importers, callers),
* the tests that cover it and the spec/doc that governs it,
* the invariants and "never do" rules that apply to it.

A change is not done while the map is stale or a new symbol has no explanation. (Today `docs/CODEMAP.md` lists exports/imports/importers/tests with one summary line per file; per-symbol explanations are a tracked gap in `docs/TECH-DEBT.md`.)

## 3. Map first, source second

To search, comprehend or modify anything: start from the mapping and indexing files (`AGENTS.md`, `docs/CODEMAP.md`, and where available the semantic tools, e.g. Serena). Do not begin by grepping or reading raw source files. Open raw source only for what the map does not answer, and then read only the relevant range. If the map was not enough, fix the map as part of the change (rule 2).

## 4. Run tests in parallel with the runner

Run the full test suite set with the project's parallel runner if it has one, never in a sequential `for` loop: a full sequential pass takes far longer than the work it checks. If the project has none, add one rather than looping. Example (the claude-unicity-setup repo, not a requirement for yours): `node test/run-suites.mjs` (12 jobs by default, isolated TMPDIR/HOME per suite; `--changed` for the suites related to your diff, `--only <pattern>`, `--retry-flaky 1`; new suites go into `test/suites.list`; see its `docs/test-runtime.md`). A suite that fails once and passes on retry is reported FLAKY: investigate it, do not ignore it.

## Applying the rules

* Briefs and prompts for agents and sub-agents must state rules 1-4.
* Reviewers check them: duplication, dead code, size, formatting, structure, and map freshness are review findings like any other.
* Harnesses run by Praxis must enforce them as a gate: modification round, tests, code-health pass, map sync, tests again.
