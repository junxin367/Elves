---
name: prototype-driven-planning
description: Use when diagnosing systemic UX, performance, or cross-layer state defects to produce an evidence-backed root-cause analysis, isolated prototype proof, staged architecture plan, or cross-agent execution prompt.
---

# Prototype-Driven Planning & Cross-Agent Prompting

Produce plans and execution prompts backed by full-chain data reconciliation and clean-copy prototypes rather than unverified code-reading hypotheses.

**Core principle:** Prove the bottleneck and the core fix in an isolated baseline copy before committing architecture stages, performance targets, or implementation prompts.

<HARD-GATE>
Do not finalize a multi-stage plan or hand off an execution prompt until:
1. Usage/traffic weights and four-layer runtime evidence are reconciled.
2. Mature reference implementations are checked for known edge pitfalls when design gaps exist.
3. High-risk performance, rendering, scroll, or recovery mechanisms are proven in a clean isolated copy (`git archive`) with same-metric before/after measurements.
</HARD-GATE>

## Phase 1: Traffic-Weighted & Four-Layer Diagnosis

1. **Audit scenario weights vs test coverage:** Count real traffic/usage distribution across backends, client viewports (including mobile), and secondary panes before profiling. Flag high-share paths that existing automated tests omit.
2. **Reconcile four data layers in order:** For any missing update, ordering bug, or visual anomaly, align:
   - Layer 1: Authoritative source record on disk (CLI native transcript / process log).
   - Layer 2: Backend state machine, action receipt, and live push stream.
   - Layer 3: History / snapshot read API response.
   - Layer 4: Frame-by-frame UI / DOM state.
   Determine whether the action actually succeeded and whether a single transient failure self-recovers before blaming display components.
3. **Control experimental distortion:**
   - Re-run FPS/latency baselines without heavy DOM observers to rule out probe self-pollution.
   - When replay behavior diverges from live usage, inspect the test harness first (mock status flags, missing history IDs, missing reconnect journal replay).
   - For noisy or intermittently failing checks, run clean baseline vs candidate interleaved for at least 18 rounds and compare medians; do not draw conclusions from 3–5 runs.

## Phase 2: Reference Survey & Clean-Copy Minimal Prototype

1. **Check mature reference projects first:** Before inventing custom heuristics or asking the user to arbitrate design gaps, inspect source code and public issue/PR user feedback from mature projects solving the same scenario. Adopt proven semantics and verify critical behaviors locally.
2. **Build a minimal prototype in a clean export:**
   - Export `HEAD` via `git archive` into an untracked temporary directory (`temp/`) without touching active worktrees or staged files.
   - Implement the smallest runnable change (typically 100–350 lines) that tests the primary hypothesis against real recordings or reproducible stress probes.
   - Document three artifacts in the plan: (a) before/after metrics on the exact same probe, (b) subtle implementation pitfalls discovered while prototyping (e.g., DOM node replacement resetting CSS transitions, listener teardown losing inertia state), and (c) platform/browser constraints that cannot be solved cleanly.
   - Remove temporary working directories after capturing reusable reference `.patch` or sample files.

## Phase 3: Dependency-Ordered Staged Architecture

Structure multi-step plans in strict dependency order so urgent stabilization never tangles with deep structural refactoring:

| Stage | Responsibility | Exit Evidence |
| --- | --- | --- |
| **Stage 0: Ruler & Gate** | PII-scrubbed real recordings, 3-state replay checks (`0` pass / `1` fail / `2` unmeasured), fault-injection self-test, pre-commit hook | Fault-injection script turns every targeted check red; baseline runs cleanly |
| **Stage 0.x: Source & Contract** | Backend push normalization and end-to-end delivery/recovery until deterministic terminal state | Frontend special-case workarounds deleted; transient read/timeout failures self-recover |
| **Stage 1: Stabilization** | Localized high-gain fixes (frame batching, adaptive pacing, tail-only DOM append, ref-stable listeners) | Target FPS and visual invariants met without rewriting global store trees |
| **Stage 2+: Structural Convergence** | Subscription splitting, single-writer scroll/anchor ownership, long-session & weak-network resilience | Commit/render counts and reconnect probes meet hard caps |

- **Decide engineering thresholds directly:** When the user has stated the product goal, set batching windows, retry backoffs, buffer caps, and frame budgets from empirical measurements and state the one-line tradeoff cost. Ask the user only when product semantics are mutually exclusive or changes are irreversible.

## Phase 4: Audience-Aware Execution Prompt Authoring

When writing prompts for another agent, CLI, or parallel session to execute:

1. **Respect target tool physical limits:** Keep every standalone prompt file under `30 KB` so single-read caps (`46 KB` / `32 KiB`) never silently truncate rules. Split multi-stage work into `1 overview + per-stage files` and instruct the executor to load only the current stage.
2. **Test every command in the target environment:** Execute all shell, build, filter, and decompression commands using the executor's exact OS/shell syntax before publishing them. Comply with repository verification hooks and restrictions.
3. **Embed a compaction recovery anchor:** Require the executor to maintain a local progress file whose first line lists the baseline commit SHA and the exact specification files that MUST be re-read immediately after context compaction or session resume.
4. **Optimize parallel execution around real bottlenecks:** Pre-build verification probes so parallel worktree workers run acceptance checks and architectural ratchets *before* handoff to the coordinator; instruct the executor to ask blocking codebase questions right after initial code audit rather than after full-stage test runs; check Windows directory junctions before removing worktrees.
5. **Run a novice-implementer review before delivery:** When prompt complexity is high, dispatch an isolated read-only subagent:
   - **Tool & Role:** Read-only subagent (`research` / `general-purpose`), acting as a first-time implementer without parent conversation history.
   - **Scope & Context:** Only the newly drafted prompt files, referenced code entry points, and baseline commit SHA.
   - **Constraints:** Follow the prompt text literally without inferring unstated intent; do not edit files; report ambiguous instructions, missing preconditions, conflicting file ownership across parallel groups, or state-machine replay hazards (e.g., re-queuing an already-executed action).
   - **Output Contract:** Numbered findings with `Document:Section`, exact failure scenario, and concrete fix.
   - **Integration Gate:** Controller verifies each finding against source code, drops false positives, and updates the prompt before handoff.

## Execution Boundaries

- **Just do it:** Read logs/code, export `git archive` to `temp/`, run read-only or isolated prototype benchmarks, draft plan/prompt files in requested locations.
- **Ask first:** Modifying tracked production source in the main worktree during a planning-only task, changing product specifications, or running heavy benchmarks while another agent is actively measuring FPS on the same machine.
- **Stop:** Active concurrent edits on target files without workspace isolation, missing baseline evidence, or inability to reproduce the reported symptom.

## Output Contract

A completed planning deliverable MUST define:

1. **Symptom → Root Cause → Measured Evidence table** (distinguishing verified facts from unmeasured surfaces).
2. **Corrections block** (explicitly retracting any earlier hypothesis disproven during investigation, when applicable).
3. **Dependency-ordered stages** with concrete file targets, deletion targets for replaced logic, and measurable acceptance gates.
4. **Tradeoffs decided by the planner** (value chosen + one-line cost) and **Open product decisions** (only if required, with recommended option).

## Red Flags & Rationalization Counters

- "The UI stutters, so it must be a frontend rendering bug" — Stop; check usage weights and reconcile the four data layers first.
- "3 out of 5 test runs failed, so this change broke it" — Stop; run ≥18 interleaved baseline-vs-candidate rounds before judging noisy tests.
- "I can describe the algorithm in prose without prototyping it" — Stop; unprototyped scroll, pacing, and streaming designs miss subtle DOM/lifecycle traps.
- "One 60 KB master prompt keeps everything in one place" — Stop; split under `30 KB` per file so target `read_file` limits do not drop tail constraints.

## Minimum Completion Standard

- Traffic/surface weights and four-layer evidence are cited with concrete numbers or `file:line` references.
- High-risk mechanisms are backed by a clean-copy prototype measurement, and temporary `temp/` directories are cleaned up.
- Every prompt file is `< 30 KB`, UTF-8 without BOM, zero PII, with tested commands and a Line-1 compaction re-read anchor.
