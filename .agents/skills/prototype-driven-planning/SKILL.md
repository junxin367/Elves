---
name: prototype-driven-planning
description: Use when a defect, performance problem, or cross-layer / cross-service behavior needs an evidence-backed fix plan, staged architecture plan, or design decision before implementation, especially when the cause spans several modules or a risky mechanism is still unverified.
---

# Prototype-Driven Planning

Produce plans backed by cross-layer evidence, plus a minimal clean-copy prototype only when a high-risk assumption cannot be proven from code and existing data.

**Core principle:** Match planning depth to technical risk. Reconcile evidence across layers before prescribing stages, and build a clean-copy prototype only to prove an unverified high-risk mechanism.

<HARD-GATE>
Declare a provisional planning depth from the symptom class before inspecting code; confirm it or escalate after the Phase 1 read-only pass. Do not finalize a plan or hand off an execution prompt until:
1. Usage weights and cross-layer runtime evidence are reconciled (Phase 1), or each unreachable source is recorded as `UNMEASURED: <missing access>` in the header and listed under open questions.
2. Mature reference implementations are checked when a design gap exists (Phase 2).
3. In **Heavy Planning**, each unverified high-risk mechanism is proven in a clean isolated copy on its primary probe within one build round. In **Light Planning** (including `Light (Heavy declined)`), no prototype or build is run.
</HARD-GATE>

## Entry Routing

| Situation | Action |
| --- | --- |
| User only wants the cause of an observed failure explained | Use `root-cause-analysis` if available; do not produce a staged plan |
| Cause is known or needs proving, and the user wants a fix plan, staged plan, or design decision | Use this skill |
| The plan must be handed to another agent or session for execution | Finish this skill, then write the prompt with `execution-prompt-authoring` |

## Project Context Pre-flight

Read the project's agent rules (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.agents/rules/`, routed docs; nearer sub-directory rules override root rules) and any dedicated workflow profile (for example `docs/agent-rules/agent-workflow-profile.md`). Record:

- **Repository topology and baseline:** every repository the plan touches and its `HEAD` SHA. In a multi-repo aggregate, the root repository does not contain sub-repository code; record each one separately.
- **Data-path layers** for Phase 1 (project-defined, or the default four layers below).
- **Temp directory** for clean copies and scratch files (project convention, otherwise `temp/`, and confirm it is Git-ignored).
- **Build and targeted test commands** exactly as the project rules specify.
- **Probe policy:** whether red/green probes, TDD, or new test files require explicit user consent or must be deleted after use.

Project rules override this skill when they conflict. Record each override in the plan header.

## Planning Depth Gate

Select one mode upfront and state it in the plan header:

| Mode | When to Select | Allowed Work | Forbidden in Planning |
| --- | --- | --- | --- |
| **Light Planning (Default)** | Target behavior is clear, or a scoped item is added to an existing plan, with no unverified high-risk mechanism | Read-only code/data reconciliation, root-cause proof, file and deletion targets, pitfalls, acceptance gates | Clean-copy exports, prototype code, builds, browser or regression suites |
| **Heavy Planning** | The design depends on an unverified high-risk hypothesis: performance or latency budget, concurrency or ordering race, state-machine invariant, data consistency across cache / DB / services, or (UI projects) streaming / render / scroll lifecycle | All Light Planning work + minimal clean-copy prototype (~100–200 lines) + **one** directly targeted before-red / after-green probe, which may be run repeatedly or concurrently to reproduce a race | Building peripheral tooling (viewers, dashboards, CLI wrappers), new multi-scenario load or fuzz tooling, full regression sweeps, multi-round prototype iteration |

A symptom in the Heavy trigger list sets a provisional `Heavy`. After the Phase 1 read-only pass, keep `Heavy` only if you can name the specific assumption that source code and existing logs cannot prove, and record it before exporting a clean copy; otherwise downgrade to `Light`.

If project rules require user consent for red/green probes or temporary tests, ask once `Heavy` is confirmed. If consent is refused, set the depth to `Light (Heavy declined: <rule citation>)`, record the hypothesis as unverified with its risk, and make proving it the first acceptance gate of the earliest stage that touches it.

## Phase 1: Usage-Weighted, Cross-Layer Diagnosis

1. **Parallelize cross-module discovery:** When diagnosis spans more than 3 modules, services, or repositories, do not read dozens of files serially in the main session, because serial reading bloats context and forces re-reads after compaction. Dispatch 2–3 parallel read-only subagents, one per independent service, layer, or subsystem:
   - **Tool & Role:** Read-only subagent (Antigravity `research` via `invoke_subagent`, Claude Code `Explore` / `general-purpose` via Task, or the CLI's read-only equivalent).
   - **Model Tier:** Lightweight tier (Antigravity `flash` / `flash_lite`, Claude Code `haiku` / `sonnet`) for code and call-chain tracing; escalate one worker to the default or heavy tier only when a lightweight pass misses evidence in a complex async or state-machine subsystem.
   - **Scope & Context:** Assigned modules, the concrete symptom, and exact verification questions; give all needed facts directly.
   - **Constraints:** Read-only; no edits; no speculation; report observed evidence only.
   - **Output Contract:** `file:line` findings, verified facts vs gaps, minimal decision-relevant snippets.
   - **Integration Gate:** Reconcile conflicts across reports and re-verify critical `file:line` claims before locking the root cause.
   - If the current tool has no subagent support, read one subsystem at a time, write a `file:line` summary to a scratch file in the temp directory after each subsystem, and record `subagents unavailable` in the plan header.
2. **Audit usage weights vs test coverage:** From real data (logs, metrics, access records, user reports), find which clients, services, tenants, and paths carry most traffic or risk. Flag high-share paths that existing automated tests omit.
3. **Reconcile the data-path layers in order.** Use the project's layer definition, otherwise these four:
   - Layer 1 — Authoritative source record: database rows, persisted files, message queue records, native process logs or transcripts.
   - Layer 2 — Processing layer: service logic, state machine, transaction, job, live push or event stream.
   - Layer 3 — Read interface: API / RPC / cache / snapshot response.
   - Layer 4 — Presentation or consumer: rendered UI and client state, or the downstream service's output.
   Determine whether the action actually succeeded and whether a single transient failure self-recovers before blaming a downstream layer.
4. **Control experimental distortion:**
   - Re-run timing baselines without heavy instrumentation to rule out probe overhead.
   - When a test harness diverges from live behavior, inspect the harness first (mocked states, missing IDs, missing replay of reconnect or retry paths).
   - For noisy measurements (timing, flaky tests, frame rate in UI projects), interleave clean baseline and candidate for at least 18 rounds (or the project's threshold) and compare medians; do not conclude from 3–5 runs.

## Phase 2: Reference Survey & Clean-Copy Prototype

1. **Check mature references first:** Before inventing heuristics or asking the user to arbitrate a design gap, inspect source code and public issue / PR feedback of mature projects solving the same scenario. Adopt proven semantics and verify critical behaviors locally.
2. **Build a minimal prototype (Heavy Planning only):**
   - If an affected repository is not checked out locally, stop and ask the user to check it out; do not pull or clone it yourself.
   - Export the baseline of each affected repository (`git archive <sha>`) into the temp directory, without touching active worktrees or staged files.
   - Implement the smallest runnable change (~100–200 lines, core mechanism only) that tests the primary hypothesis against the one targeted before-red / after-green probe.
   - Build and probe with the project's own commands. Do not build peripheral tools, new multi-scenario load tooling, or full regression sweeps, because that duplicates execution-stage work and delays the plan.
   - **Single-round build breaker:** Build the prototype at most once. Prerequisite steps the project rules mark as required before a module build (for example installing a parent POM or shared core module) do not count as that build. If the build exposes a secondary regression outside the primary hypothesis, stop iterating and record the pitfall, its mechanism, and the required acceptance check in the stage plan. Re-diagnose or ask the user only when the primary hypothesis fails to reproduce or is disproven.
   - Record in the plan: (a) before/after numbers on the primary probe, (b) implementation pitfalls found while prototyping, (c) platform or framework constraints that cannot be solved cleanly.
   - Delete the temp copy after saving any reusable `.patch` or sample file; delete temporary probe tests when project policy requires it.

## Phase 3: Dependency-Ordered Stages

Order stages so urgent stabilization never tangles with structural refactoring:

| Stage | Responsibility | Exit Evidence |
| --- | --- | --- |
| **Stage 0: Ruler & Gate** | PII-scrubbed real-data fixtures, 3-state checks (`0` pass / `1` fail / `2` unmeasured), fault-injection self-test, wiring into the project's existing gates | Every targeted check turns red under fault injection; baseline runs cleanly |
| **Stage 0.x: Source & Contract** | Fix the authoritative layer and the delivery / recovery contract until it reaches a deterministic terminal state | Downstream special-case workarounds deleted; transient failures self-recover |
| **Stage 1: Stabilization** | Localized high-gain fixes inside existing structure | Target metrics and invariants met without rewriting shared architecture |
| **Stage 2+: Structural Convergence** | Ownership splitting, single-writer state, resilience under long runs, high load, and (if applicable) weak networks | Measured caps on the target metrics and recovery probes |

- **Decide engineering thresholds directly:** When the user has stated the product goal, set batching windows, retry backoffs, buffer caps, timeouts, and budgets from measurements, and state the one-line tradeoff. Ask the user only for mutually exclusive product semantics, specification changes, or irreversible changes.
- **Name deletion targets:** For every replaced mechanism, list the old code to delete in the same stage; if coexistence is required, state the removal condition.

## Execution Boundaries

- **Just do it:** Read logs, data, and code; dispatch read-only discovery subagents; draft plan files in the agreed location; in Heavy Planning only, export a clean copy to the temp directory and run the single primary probe.
- **Ask first:** Modifying tracked production source during a planning-only task, changing product specifications, running red/green probes where project rules require consent, running heavy benchmarks while another session measures performance on the same machine.
- **Stop:** Concurrent edits on target files without isolation, a target repository not checked out locally, missing baseline evidence, or the reported symptom cannot be reproduced. Report what is missing.

## Output Contract

A completed plan MUST contain:

1. **Header:** planning depth (`Light` / `Heavy` / `Light (Heavy declined: <rule citation>)`; for Heavy or declined Heavy, the unverified assumption), baseline SHA per repository, project-rule overrides, `UNMEASURED` evidence sources, unconfirmed assumptions.
2. **Symptom → Root Cause → Measured Evidence table**, separating verified facts from unmeasured surfaces.
3. **Corrections block** retracting any earlier hypothesis disproven during investigation (when applicable).
4. **Dependency-ordered stages** with concrete file targets, deletion targets, and measurable acceptance gates.
5. **Tradeoffs decided by the planner** (value + one-line cost) and **open product decisions** (only if required, each with a recommended option).

## Red Flags & Rationalization Counters

- "The page / client misbehaves, so it must be a presentation bug" — Stop; check usage weights and reconcile all layers first.
- "I'll read dozens of files across services inline" — Stop; beyond 3 modules or several services, dispatch parallel lightweight read-only subagents.
- "Let me build the full prototype, tooling, and regression checks now so execution is easier" — Stop; Light runs zero builds, Heavy caps at one core-mechanism probe.
- "The prototype exposed a side regression; I'll fix and rebuild before writing the plan" — Stop; honor the single-round breaker and record the pitfall.
- "3 out of 5 runs failed, so the change broke it" — Stop; run ≥18 interleaved rounds for noisy measurements.
- "I can describe this race / latency fix in prose without testing it" — Stop; unverified high-risk mechanisms belong in Heavy Planning, or in `Light (Heavy declined)` with the proof moved to the first stage gate.
- "`git archive` at the root covers everything" — Stop; in a multi-repo aggregate, export and record each sub-repository.

## Minimum Completion Standard

- Planning depth is declared upfront, confirmed after Phase 1, and matches task risk (`Light (Heavy declined)` counts when the project rule and user refusal are cited); project-rule overrides are recorded.
- Usage weights and layer evidence are cited with concrete numbers or `file:line` references, or marked `UNMEASURED` with the missing access.
- In Heavy Planning, each unverified high-risk mechanism has a clean-copy measurement (≤ 1 build round, primary probe only) and temp copies are removed. In Light Planning, no prototype or build was run.
- If the plan is handed off, the execution prompt was written with `execution-prompt-authoring`.
