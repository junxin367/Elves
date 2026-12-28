---
name: prototype-driven-planning
description: Use when diagnosing systemic UX, performance, or cross-layer state defects to produce an evidence-backed root-cause analysis, isolated prototype proof, staged architecture plan, or cross-agent execution prompt.
---

# Prototype-Driven Planning & Cross-Agent Prompting

Produce plans and execution prompts backed by full-chain data reconciliation—and minimal clean-copy prototypes when high-risk assumptions remain unverified—rather than unverified code-reading hypotheses.

**Core principle:** Match planning depth to technical risk—reconcile evidence across layers before prescribing stages, and build a clean-copy prototype only to prove unverified high-risk mechanisms.

<HARD-GATE>
Select the planning depth before inspecting code or writing artifacts, and do not finalize a plan or hand off an execution prompt until:
1. Usage/traffic weights and four-layer runtime evidence are reconciled.
2. Mature reference implementations are checked for known edge pitfalls when design gaps exist.
3. In **Heavy Planning**, each unverified high-risk mechanism (performance, concurrency, state machine, scroll, or recovery) is proven in a clean isolated copy (`git archive`) on its primary red/green probe within the single-round build limit. In **Light Planning**, skip prototyping and complete via read-only evidence reconciliation.
</HARD-GATE>

## Planning Depth Gate

Select one mode upfront and state it in the plan header:

| Mode | When to Select | Allowed Work | Forbidden in Planning |
| --- | --- | --- | --- |
| **Light Planning (Default)** | Target behavior is clear, or inserting/adjusting a scoped item inside an existing staged plan with no unverified performance/concurrency gamble | Read-only code/data reconciliation, root-cause proof, file/deletion targets, pitfalls, and acceptance gates | Exporting `git archive`, writing prototype code, running builds, or executing browser/regression test suites |
| **Heavy Planning** | Design depends on an unverified high-risk hypothesis (FPS/latency budget, streaming/scroll lifecycle, cross-layer race, or state-machine invariant) | All Light Planning work + minimal clean-copy prototype (~100–200 lines) + **1 directly targeted** before-red / after-green probe | Building/modifying peripheral tooling (e.g., replay viewers, HUDs, CLI wrappers), broad MBT/stress harnesses, full regression sweeps, or multi-round prototype iteration |

Do not escalate from Light to Heavy unless you identify a specific unverified assumption that cannot be proved from source code and existing logs; record that assumption before exporting `git archive`.

## Phase 1: Traffic-Weighted & Four-Layer Diagnosis

1. **Parallelize cross-module discovery to protect main-session context:** When diagnosis spans more than 3 modules or multiple backends/layers, do not read dozens of files serially in the main session—serial full-file reading bloats context, triggers compaction, and forces re-reads. Dispatch 2–3 parallel read-only subagents (`research` via `invoke_subagent` or equivalent read-only task tool), one per independent backend, layer, or subsystem:
   - **Model Tier (Explicit Default):** Override default `inherit` by explicitly selecting a lightweight tier (`flash` for code/call-chain tracing; `flash_lite` for high-volume file/pattern sweeps) so discovery does not burn heavy main-session models on mechanical file reading. Escalate a single worker to `inherit` or `pro` only when a lightweight pass misses evidence in a complex async/state-machine subsystem.
   - **Scope & Context:** Bound each subagent to its assigned modules/layer, the concrete symptom, and the exact verification questions; provide all needed facts directly rather than relying on parent history.
   - **Constraints:** Read-only; no edits; no speculation; report only observed evidence.
   - **Output Contract:** Concise `file:line` findings, verified facts vs gaps, and minimal code snippets (bounded to decision-relevant lines).
   - **Integration Gate:** The main session reconciles conflicts across subagent reports and verifies critical `file:line` claims before locking the root cause.
2. **Audit scenario weights vs test coverage:** Count real traffic/usage distribution across backends, client viewports (including mobile), and secondary panes before profiling. Flag high-share paths that existing automated tests omit.
3. **Reconcile four data layers in order:** For any missing update, ordering bug, or visual anomaly, align:
   - Layer 1: Authoritative source record on disk (CLI native transcript / process log).
   - Layer 2: Backend state machine, action receipt, and live push stream.
   - Layer 3: History / snapshot read API response.
   - Layer 4: Frame-by-frame UI / DOM state.
   Determine whether the action actually succeeded and whether a single transient failure self-recovers before blaming display components.
4. **Control experimental distortion:**
   - Re-run FPS/latency baselines without heavy DOM observers to rule out probe self-pollution.
   - When replay behavior diverges from live usage, inspect the test harness first (mock status flags, missing history IDs, missing reconnect journal replay).
   - For noisy or intermittently failing checks, run clean baseline vs candidate interleaved for at least 18 rounds and compare medians; do not draw conclusions from 3–5 runs.

## Phase 2: Reference Survey & Clean-Copy Minimal Prototype

1. **Check mature reference projects first:** Before inventing custom heuristics or asking the user to arbitrate design gaps, inspect source code and public issue/PR user feedback from mature projects solving the same scenario. Adopt proven semantics and verify critical behaviors locally.
2. **Build a minimal prototype in a clean export (Heavy Planning only):**
   - Skip this step in **Light Planning**.
   - Export `HEAD` via `git archive` into an untracked temporary directory (`temp/`) without touching active worktrees or staged files.
   - Implement the smallest runnable change (target ~100–200 lines; hard focus on core mechanism only) that tests the single primary hypothesis against the one directly targeted before-red / after-green probe.
   - Do not build or refactor peripheral tools (replay UIs, HUDs, CLI options), broad fuzz/MBT suites, or full regression sweeps during planning, because doing so duplicates execution-stage implementation and delays plan handoff.
   - **Single-round build circuit breaker:** Build the isolated prototype at most **1 round**. If that build surfaces a secondary or peripheral regression outside the primary hypothesis, stop iterating—record the pitfall, root mechanism, and required acceptance check in the stage plan for the execution session. Only pause to re-diagnose or ask the user if the primary hypothesis itself fails to reproduce or is disproven.
   - Document three artifacts in the plan: (a) before/after metrics on the primary probe, (b) subtle implementation pitfalls discovered while prototyping (e.g., DOM node replacement resetting CSS transitions, listener teardown losing inertia state, secondary regression traps), and (c) platform/browser constraints that cannot be solved cleanly.
   - Remove temporary working directories after capturing any reusable minimal reference `.patch` or sample files.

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
   - **Model Tier (Explicit Default):** Use a lightweight tier (`flash`) for single-stage or straightforward prompts; reserve heavy reasoning tiers (`inherit` / `pro`) for multi-stage, parallel-worktree, or race-sensitive state-machine execution prompts.
   - **Scope & Context:** Only the newly drafted prompt files, referenced code entry points, and baseline commit SHA.
   - **Constraints:** Follow the prompt text literally without inferring unstated intent; do not edit files; report ambiguous instructions, missing preconditions, conflicting file ownership across parallel groups, or state-machine replay hazards (e.g., re-queuing an already-executed action).
   - **Output Contract:** Numbered findings with `Document:Section`, exact failure scenario, and concrete fix.
   - **Integration Gate:** Controller verifies each finding against source code, drops false positives, and updates the prompt before handoff.

## Execution Boundaries

- **Just do it:** Read logs/code, dispatch parallel read-only discovery subagents, draft plan/prompt files in requested locations; in **Heavy Planning only**, export `git archive` to `temp/` and run the single primary prototype probe.
- **Ask first:** Modifying tracked production source in the main worktree during a planning-only task, changing product specifications, or running heavy benchmarks while another agent is actively measuring FPS on the same machine.
- **Stop:** Active concurrent edits on target files without workspace isolation, missing baseline evidence, or inability to reproduce the reported symptom.

## Output Contract

A completed planning deliverable MUST define:

1. **Planning depth declaration** (`Light` or `Heavy`; for `Heavy`, state the specific unverified assumption requiring a clean-copy prototype).
2. **Symptom → Root Cause → Measured Evidence table** (distinguishing verified facts from unmeasured surfaces).
3. **Corrections block** (explicitly retracting any earlier hypothesis disproven during investigation, when applicable).
4. **Dependency-ordered stages** with concrete file targets, deletion targets for replaced logic, and measurable acceptance gates.
5. **Tradeoffs decided by the planner** (value chosen + one-line cost) and **Open product decisions** (only if required, with recommended option).

## Red Flags & Rationalization Counters

- "The UI stutters, so it must be a frontend rendering bug" — Stop; check usage weights and reconcile the four data layers first.
- "I'll read dozens of files across backends inline instead of delegating" — Stop; when diagnosis crosses > 3 modules or multiple backends/layers, dispatch parallel lightweight read-only subagents (`flash` / `flash_lite`) so main-session context does not bloat into compaction or waste heavy models on file scanning.
- "Let me build a full prototype, peripheral tooling, and full regression checks while planning so execution is easier" — Stop; follow the Planning Depth Gate—Light Planning runs zero builds/prototypes, and Heavy Planning caps at the minimal core mechanism and 1 primary red/green probe.
- "The prototype triggered a secondary regression; let me fix it, rebuild, and re-run the whole suite before writing the plan" — Stop; honor the single-round build breaker—document the pitfall and acceptance gate for the execution stage instead of iterating production fixes inside planning.
- "3 out of 5 test runs failed, so this change broke it" — Stop; run ≥18 interleaved baseline-vs-candidate rounds before judging noisy tests.
- "I can describe a high-risk scroll/streaming algorithm in prose without prototyping it" — Stop; unprototyped high-risk scroll, pacing, and streaming designs belong in Heavy Planning with a clean-copy minimal probe.
- "One 60 KB master prompt keeps everything in one place" — Stop; split under `30 KB` per file so target `read_file` limits do not drop tail constraints.

## Minimum Completion Standard

- Planning depth (`Light` or `Heavy`) is declared upfront and matches task risk.
- Traffic/surface weights and four-layer evidence are cited with concrete numbers or `file:line` references (using parallel read-only subagents when spanning > 3 modules or multiple backends/layers).
- In **Heavy Planning**, each unverified high-risk mechanism is backed by a clean-copy minimal prototype measurement (≤ 1 build round, primary probe only, no peripheral tooling expansion), and temporary `temp/` directories are cleaned up. In **Light Planning**, no unnecessary prototype or build was executed.
- Every prompt file is `< 30 KB`, UTF-8 without BOM, zero PII, with tested commands and a Line-1 compaction re-read anchor.
