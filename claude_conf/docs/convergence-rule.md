# Convergence rule for build-review-fix cycles

Owner rule (2026-12-09). It applies to every pipeline that runs a build-review-fix loop (in Praxis: the `prod` profile; `prototype` has no review step today), and to interactive orchestration. It fires automatically; no owner prompt is needed.

## Trigger

A task has not reached "both reviewers clean" after 10 build-review-fix rounds. Count a round as one fix pass followed by one full review. (The counts and the model set are configurable per pipeline.)

## Escalation, in order

1. **Diagnose.** The highest-tier reviewers (Fable and a Codex/Astra-class model, both at the highest reasoning effort) read every round's findings and the code history and report:
   * each finding classified by root cause (duplicated logic that drifts, missing invariant or state machine, fail-open default, concurrency without a fence, tests asserting the wrong thing, scope creep from review rounds, a PR too large for one change);
   * the constant source of new findings (how many findings sit in code the previous round added);
   * what to amend: a written invariant list and transition table to implement against, a smaller scope, a restructure, a different fix procedure (one design pass instead of per-finding patches), mandatory model-based or property tests;
   * a recommendation: continue, restart from an amended spec, or de-scope, with the exact task statement if a restart is recommended.
   Start the diagnosis in parallel with the last round when the trend suggests it will fail; it costs little compared with another failed round.
2. **Amended round.** One design pass against the written invariants, a whole-change review with no word cap, and reviewers that can run the tests.
3. **Parallel multi-vendor implementation**, if an amended round still produces a P1 against the invariants: the same task statement goes to several high-tier models from different vendors (for example Opus, Astra/Codex, Fable), each in its own isolated worktree and branch.
4. **Cross-review.** Each version is reviewed in parallel by reviewers from the other vendors, with the same uncapped, invariant-based brief, and a full test run of each version.
5. **Choose** with a recorded, reasoned decision. Criteria in order: zero invariant violations, least new code outside reused modules and no second copy of an existing primitive, mutation survivors, depth of the model-based test, then a live gate on the winner only. Discard the rest. Never merge a hybrid without a fresh review.

## Logging and spend

Every escalation is logged with its evidence, cost and decision. Parallel builds spend real money: Praxis needs owner-set budget limits before it can run step 3.

## Why

A task that keeps producing new findings in the code added by its own fixes is not converging; more of the same rounds do not fix that. The cause is usually structural (see the diagnosis list), so the rule changes the procedure and not only the effort.
