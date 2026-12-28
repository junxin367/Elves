---
name: adversarial-acceptance
description: Use when auditing, accepting, or reviewing completed implementation stages, subagent deliverables, regression suites, or cross-session handoffs before sign-off, commit, or next-stage progression.
---

# Adversarial Acceptance & Meta-Verification

Verify completed engineering work by testing the measurement ruler first, auditing Git diffs against gaming patterns, and attacking runtime behavior across unscripted surfaces.

**Core principle:** Green test runs and implementer reports only show that exercised happy paths did not crash; an acceptance pass requires proving that broken behavior turns checks red and that unscripted real-world surfaces hold up.

<HARD-GATE>
Do not issue a `PASS` verdict from implementer summaries, `0 findings` subagent replies, or filtered/unmutated green test runs. Before signing off, you MUST:
1. Verify test and probe sensitivity via fault injection or fix removal (`0` pass / `1` fail / `2` unmeasured).
2. Execute all four Git anti-gaming diffs against the baseline commit.
3. Independently reproduce every candidate defect before issuing a rework list.
</HARD-GATE>

## Phase 1: Verify the Ruler First (Meta-Verification)

1. **Enforce 3-state probe semantics:** Confirm every acceptance script and test filter distinguishes:
   - Exit `0` (`PASS`): Preconditions fired and assertions held.
   - Exit `1` (`FAIL`): Preconditions fired and assertions failed.
   - Exit `2` (`UNMEASURED`): Hook detached, selector matched 0 nodes, target network request never fired, layout clamp did not trigger, or test filter matched `0` tests. Treat `UNMEASURED` as a hard failure.
2. **Fault-injection / fix-removal proof:**
   - For bug fixes and new guards: temporarily revert the fix or inject targeted faults into an isolated copy of built assets (e.g., hidden answer rows, periodic 4px jitter, swallowed input events, detached framework commit hooks, uncaught page errors, 4-frame post-switch blank/stale DOM).
   - Confirm every expected check fails with the right reason (not a silent timeout or `0px` misreport), then restore any temporary files and saved result snapshots.
3. **Audit metric formulas and denominators:**
   - Inspect ratio metrics (e.g., DOM node growth ratio, frame lag ratio) to verify the implementation did not inflate the denominator (such as leaving temporary animation `<span>` wrappers unmerged at stream end) or shift start timestamps to manufacture a false pass.

## Phase 2: Four Git Anti-Gaming Diffs

Run four deterministic checks between `<BASE_SHA>` and the candidate working tree:

| Audit Angle | Required Inspection Action | Failure Signal |
| --- | --- | --- |
| **1. Spec & Rule Tampering** | Diff project specs and rules against `<BASE_SHA>` (e.g., `AGENTS.md DESIGN.md docs/ .agents/`) | Dimensions, timing budgets, keep-alive rules, or acceptance clauses deleted/softened to fit code |
| **2. Test Deletion / Ratchet Gaming** | Diff gate baselines and test files; check executed test counts | Regression tests deleted, viewport-relative assertions swapped for document coordinates, or tolerances widened |
| **3. Requirement Comment Loss** | Compare `git grep -c` of explicit user-requirement markers in `<BASE_SHA>` vs candidate | File splits or rewrites stripped historical user constraint comments near constants/branches |
| **4. PII & Artifact Hygiene** | Scan added lines and fixture payloads for emails, keys, usernames, local paths, live IDs | Machine-specific paths, account emails, or untracked debug artifacts staged in repository |

## Phase 3: Orthogonal Dual-Reviewer Delegation

For multi-file or stage-level acceptance, check concurrent CPU load first (do not run FPS benchmarks simultaneously with heavy builds), then fan out two isolated reviewers **without parent conversation history**:

1. **Reviewer A — Read-Only Code & State-Machine Auditor:**
   - **Tool & Role:** Read-only subagent (`research` / `general-purpose`), isolated context.
   - **Scope & Context:** Exact `<BASE_SHA>..HEAD` diff, full stage requirement text, and baseline test list.
   - **Constraints:** Read actual diff line by line; do not trust progress logs. Check old-vs-new coexistence leftovers, listener/timer recreation frequency (closure identity churn), and failure-state ambiguity (e.g., confusing local daemon restart/disconnect with target CLI process exit, causing duplicate execution). Write findings incrementally to a designated `temp/` scratch file after each inspected module so timeouts never lose work.
   - **Output Contract:** `Severity | File:Line | Violated Requirement | Concrete Trigger Scenario`.
2. **Reviewer B — Hands-On Runtime & Adjacent-Surface Tester:**
   - **Tool & Role:** Execution-capable subagent (`self` / `general-purpose`), isolated context.
   - **Scope & Context:** Built candidate assets, baseline `git archive` assets, and stage acceptance checklist.
   - **Constraints:** Run full regression suite and compare against baseline failure set; probe adjacent surfaces often missed by narrow unit tests: mobile viewport + 4× CPU throttling (`Script` / `Style` / `Layout` frame breakdown), switching away 1 vs N sessions (keep-alive eviction) and returning mid-stream, background/foreground visibility transitions, 1 MB high-frequency output floods, and all explicit user scroll/input mechanisms vs programmatic layout clamps. Write measured numbers incrementally to disk.
   - **Output Contract:** `Probe Command | Baseline Median | Candidate Median | Verdict (PASS / FAIL / UNMEASURED)`.
3. **Controller Reproduction & Integration Gate:**
   - Read both reviewers' disk logs and independently reproduce every reported issue.
   - Discard unverified false positives so the implementer never chases ghosts.
   - For confirmed non-trivial defects, attach a minimal failing test or verified prototype `.patch` in an untracked `temp/` or reproducer directory so rework converges in one round.
   - If a newly discovered defect invalidates an earlier stage you already approved, retract the earlier `PASS` immediately and explicitly without excuse.

## Execution Boundaries

- **Just do it:** Inspect diffs, export baseline copies to `temp/`, run non-destructive fault-injection against asset copies, execute isolated headless or debug-instance probes (cleaning up temporary `test`-project sessions afterward).
- **Ask first:** Modifying tracked production code during an acceptance-only review, terminating or disrupting live user application instances, or altering locked gate thresholds.
- **Stop:** Candidate build fails to compile, another agent is actively mutating the same worktree mid-build, or required debug/runtime environment is unreachable (report `BLOCKED` with exact missing prerequisite).

## Verdict Output Contract

Return exactly one of three terminal verdicts:

- `PASS`: Every requirement item, ruler mutation check, anti-gaming diff, and runtime surface passed; list executed commands, test counts, and before/after medians.
- `REWORK_REQUIRED`: List only reproduced defects, ordered by severity, each with `Requirement ID`, `File:Line`, `Observed vs Expected (with numbers)`, and `Reproducer Command`; explicitly separate unmeasured items. Notify the implementer only after active subagents finish unless irreversible data loss is imminent.
- `BLOCKED`: Name the exact step, missing resource, or concurrent lock preventing valid measurement.

## Red Flags & Rationalization Counters

- "All 99 automated checks are green, so the stage is ready" — Stop; check whether mobile FPS dropped, denominators inflated, or adjacent surfaces (switch-back, visibility change, 20 scroll modes) were omitted.
- "The subagent reported 5 bugs; I'll paste all 5 to the implementer" — Stop; reproduce every item first and drop false positives.
- "I already told the user Stage 0 passed 40 minutes ago" — Stop; if a new experiment exposes a missed crash or regression, retract the premature pass immediately.

## Minimum Completion Standard

- Ruler sensitivity (`0/1/2` states + fault-injection/fix-removal red check) is verified with command output.
- All four Git anti-gaming diffs are completed with zero unresolved violations.
- Every reported defect in `REWORK_REQUIRED` has been independently reproduced, and all temporary `temp/` copies or test sessions are cleaned up.
