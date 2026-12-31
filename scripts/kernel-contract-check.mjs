/**
 * 多实例统一内核同构契约与开闭原则（OCP）校验标尺（阶段 U0 · U0-3 / ARCH-107）。
 *
 * 三态退出码契约：
 * - 0：全部校验通过且真实命中样本数 > 0；
 * - 1：检出任一 CDM 代数不变量违规、内核文件边界违规或实例名硬编码分支（--check-ocp）；
 * - 2：未测到（--force-unmeasured、未知 CLI 参数、夹具目录为空、或目标目录尚未挂载）。
 *
 * 后台进程约束：所有外部命令调用一律走 ./hidden-process.mjs 无窗口封装。
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnHiddenSync } from "./hidden-process.mjs";

export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_UNMEASURED = 2;

const MAX_CANONICAL_ID_BYTES = 256;
const ALLOWED_INPUT_STATES = new Set(["queued", "dispatched", "pendingSteer", "pendingVerification", "committed", "returnedToQueue", "cancelled"]);
const FORBIDDEN_INPUT_BOOLEAN_KEYS = ["pendingSteering", "nativeMatched", "settled"];
const ALLOWED_LIFECYCLE_STATUSES = new Set(["running", "completed", "interrupted", "failed"]);
const ALLOWED_INTERRUPT_DISPOSITIONS = new Set(["stoppedInConversation", "withdrawnToTerminal", "unverifiableAfterHostLost"]);
const ALLOWED_TURN_ITEM_KINDS = new Set([
  "userMessage",
  "agentMessage",
  "reasoning",
  "toolCall",
  "subagentCall",
  "questionReply",
  "planSnapshot",
  "contextCompaction",
  "systemNotice",
]);
const ALLOWED_PAGINATION_MODES = new Set(["unhydratedLiveTail", "fullHistoryLoaded", "pagedWithOlder", "detachedWindow"]);
const ALLOWED_CAPABILITY_STATES = new Set(["available", "unsupportedByProtocol", "instanceNotReady", "temporarilyBlockedByState"]);
const ALLOWED_PLAN_SCOPES = new Set(["turn", "session"]);
const ALLOWED_SKILL_SYNTAXES = new Set(["slashCommand", "dollarToken", "atMention"]);
const ALLOWED_PERMISSION_SCHEMAS = new Set(["singleMode", "approvalAndSandbox"]);
const ALLOWED_PERMISSION_APPLY_TIMINGS = new Set(["immediate", "nextTurn", "restartSession"]);
const ALLOWED_SKILL_ORIGIN_SCOPES = new Set(["user", "workspace", "builtin", "plugin"]);
const OPAQUE_TOOL_PAYLOAD_FIELDS = new Set([
  "arguments",
  "result",
  "structuredContent",
  "input",
  "output",
  "aggregatedOutput",
  "stdout",
  "stderr",
  "rawInput",
  "rawOutput",
  "changes",
  "contentItems",
  "diff",
  "patch",
]);

const FRONTEND_OCP_ICON_ALLOWLIST = new Set([
  "ShellIcons.tsx",
  "brandIcon.ts",
  "brandIcons.tsx",
  "providerIcons.ts",
  "providerIcons.tsx",
  "instanceBrandIcon.ts",
  "instanceBrandIcon.tsx",
]);

const ALLOWED_CAPABILITIES_TOP_KEYS = new Set(["session", "catalog", "openIn", "sidebarRow"]);
const REGEX_PRECEDING_KEYWORDS = new Set(["return", "case", "throw", "in", "of", "typeof", "void", "delete", "new", "yield", "await", "else", "do"]);
const REGEX_PRECEDING_PUNCTS = new Set(["(", "[", "{", "}", ",", ";", ":", "?", "=", "&", "|", "^", "~", "+", "-", "*", "%", "<"]);

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isNonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0;
}

function isStringArray(val) {
  return Array.isArray(val) && val.every(item => typeof item === "string");
}

function utf8ByteLen(str) {
  return Buffer.byteLength(String(str ?? ""), "utf8");
}

function isIdentChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9_$]/.test(ch);
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function walkFiles(dir, predicate) {
  const results = [];
  if (!existsSync(dir)) return results;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "target" || entry.name === ".git") {
        continue;
      }
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && predicate(full)) {
        results.push(full);
      }
    }
  }
  return results.sort();
}

function collectLeakedUnderscoreKeys(node, pathPrefix, violations) {
  if (Array.isArray(node)) {
    for (let idx = 0; idx < node.length; idx += 1) {
      collectLeakedUnderscoreKeys(node[idx], `${pathPrefix}[${idx}]`, violations);
    }
    return;
  }
  if (!isPlainObject(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith("_") && key !== "_meta") {
      violations.push({
        code: "CDM-02",
        message: `${pathPrefix}.${key}: public canonical wire forbids leaked internal '_' key`,
      });
    }
    if (OPAQUE_TOOL_PAYLOAD_FIELDS.has(key)) continue;
    collectLeakedUnderscoreKeys(value, `${pathPrefix}.${key}`, violations);
  }
}

function validateInputRecords(inputs, ctx, violations) {
  if (inputs === undefined) return;
  if (!Array.isArray(inputs)) {
    violations.push({ code: "CDM-01", message: `${ctx}.inputs: expected array` });
    return;
  }
  for (let idx = 0; idx < inputs.length; idx += 1) {
    const rec = inputs[idx];
    const st = isPlainObject(rec?.state) ? rec.state : rec;
    const label = `${ctx}.inputs[${idx}]`;
    if (!isPlainObject(st) || !ALLOWED_INPUT_STATES.has(st.state)) {
      violations.push({ code: "CDM-01", message: `${label}: invalid or missing mutually exclusive InputRecordState` });
      continue;
    }
    for (const badKey of FORBIDDEN_INPUT_BOOLEAN_KEYS) {
      if (badKey in st || (isPlainObject(rec) && badKey in rec)) {
        violations.push({ code: "CDM-01", message: `${label}: orthogonal boolean flag '${badKey}' is forbidden in InputRecordState` });
      }
    }
    if (st.state === "dispatched" && (!Number.isInteger(st.attempt) || st.attempt < 1)) {
      violations.push({ code: "CDM-01", message: `${label}: dispatched state requires integer attempt >= 1` });
    }
    if (st.state === "pendingSteer" && !isNonEmptyString(st.targetTurnId)) {
      violations.push({ code: "CDM-01", message: `${label}: pendingSteer state requires non-empty targetTurnId` });
    }
    if (st.state === "pendingVerification") {
      if (!Number.isInteger(st.sinceMs) || !Number.isInteger(st.abandonUnlockAtMs) || st.abandonUnlockAtMs < st.sinceMs) {
        violations.push({ code: "CDM-01", message: `${label}: pendingVerification requires abandonUnlockAtMs >= sinceMs` });
      }
      const hr = st.holdReason;
      if (
        isPlainObject(hr) &&
        hr.kind === "ambiguousDuplicateWithoutNativeId" &&
        (!Number.isInteger(hr.pendingCount) ||
          !Number.isInteger(hr.observedNativeCount) ||
          hr.observedNativeCount <= 0 ||
          hr.observedNativeCount >= hr.pendingCount)
      ) {
        violations.push({ code: "CDM-01", message: `${label}: ambiguousDuplicateWithoutNativeId requires 0 < observedNativeCount < pendingCount` });
      }
    }
    if (st.state === "committed") {
      if (!isNonEmptyString(st.turnId) || !isNonEmptyString(st.nativeItemId)) {
        violations.push({ code: "CDM-01", message: `${label}: committed state requires non-empty turnId and nativeItemId` });
      }
      if (!Number.isInteger(st.committedAtMs)) {
        violations.push({ code: "CDM-01", message: `${label}: committed state requires integer committedAtMs` });
      }
    }
    if (st.state === "returnedToQueue" && (typeof st.paused !== "boolean" || !isNonEmptyString(st.reason))) {
      violations.push({ code: "CDM-01", message: `${label}: returnedToQueue requires boolean paused and non-empty reason` });
    }
    if (st.state === "cancelled" && (!Number.isInteger(st.cancelledAtMs) || !isNonEmptyString(st.reason))) {
      violations.push({ code: "CDM-01", message: `${label}: cancelled requires integer cancelledAtMs and non-empty reason` });
    }
  }
}

function validateTurnLifecycle(lc, tLabel, violations) {
  if (!isPlainObject(lc) || !ALLOWED_LIFECYCLE_STATUSES.has(lc.status)) {
    violations.push({ code: "CDM-02", message: `${tLabel}: lifecycle.status must be running | completed | interrupted | failed` });
    return;
  }
  if (!Number.isInteger(lc.startedAtMs)) {
    violations.push({ code: "CDM-02", message: `${tLabel}: lifecycle.startedAtMs must be an integer` });
    return;
  }
  if (lc.status === "running" && (!Number.isInteger(lc.activeWaveStartedAtMs) || lc.activeWaveStartedAtMs < lc.startedAtMs)) {
    violations.push({ code: "CDM-02", message: `${tLabel}: running lifecycle requires activeWaveStartedAtMs >= startedAtMs` });
  }
  if (lc.status === "completed" && (!Number.isInteger(lc.completedAtMs) || lc.completedAtMs < lc.startedAtMs)) {
    violations.push({ code: "CDM-02", message: `${tLabel}: completed lifecycle requires completedAtMs >= startedAtMs` });
  }
  if (lc.status === "interrupted") {
    if (!ALLOWED_INTERRUPT_DISPOSITIONS.has(lc.disposition)) {
      violations.push({ code: "CDM-02", message: `${tLabel}: invalid interrupted disposition` });
    } else if (lc.disposition === "unverifiableAfterHostLost") {
      if (lc.interruptedAtMs !== undefined && lc.interruptedAtMs !== null) {
        violations.push({ code: "CDM-02", message: `${tLabel}: unverifiableAfterHostLost forbids forged interruptedAtMs` });
      }
    } else if (!Number.isInteger(lc.interruptedAtMs) || lc.interruptedAtMs < lc.startedAtMs) {
      violations.push({ code: "CDM-02", message: `${tLabel}: ${lc.disposition} requires interruptedAtMs >= startedAtMs` });
    }
  }
  if (lc.status === "failed") {
    if (!Number.isInteger(lc.failedAtMs) || lc.failedAtMs < lc.startedAtMs) {
      violations.push({ code: "CDM-02", message: `${tLabel}: failed lifecycle requires failedAtMs >= startedAtMs` });
    }
    if (!isPlainObject(lc.error) || !isNonEmptyString(lc.error.kind) || typeof lc.error.message !== "string") {
      violations.push({ code: "CDM-02", message: `${tLabel}: failed lifecycle requires structured CanonicalTurnError` });
    }
  }
}

function validateTurnAndItems(turns, ctx, violations) {
  if (turns === undefined) return;
  if (!Array.isArray(turns)) {
    violations.push({ code: "CDM-02", message: `${ctx}.turns: expected array` });
    return;
  }
  for (let tIdx = 0; tIdx < turns.length; tIdx += 1) {
    const turn = turns[tIdx];
    const tLabel = `${ctx}.turns[${tIdx}]`;
    if (!isNonEmptyString(turn?.turnId) || utf8ByteLen(turn.turnId) > MAX_CANONICAL_ID_BYTES) {
      violations.push({ code: "CDM-03", message: `${tLabel}: turnId must be non-empty and <= ${MAX_CANONICAL_ID_BYTES} UTF-8 bytes` });
    }
    validateTurnLifecycle(turn?.lifecycle, tLabel, violations);

    if (turn?.items === undefined) continue;
    if (!Array.isArray(turn.items)) {
      violations.push({ code: "CDM-03", message: `${tLabel}.items: expected array` });
      continue;
    }
    for (let iIdx = 0; iIdx < turn.items.length; iIdx += 1) {
      const item = turn.items[iIdx];
      const iLabel = `${tLabel}.items[${iIdx}]`;
      if (!isPlainObject(item) || !ALLOWED_TURN_ITEM_KINDS.has(item.kind)) {
        violations.push({ code: "CDM-03", message: `${iLabel}: unknown or unparsed CanonicalTurnItem kind '${String(item?.kind)}'` });
        continue;
      }
      if (!isNonEmptyString(item.id) || utf8ByteLen(item.id) > MAX_CANONICAL_ID_BYTES) {
        violations.push({
          code: "CDM-03",
          message: `${iLabel}: item.id exceeds ${MAX_CANONICAL_ID_BYTES} UTF-8 bytes or is empty (must use canonical_id_part)`,
        });
      }
      if (item.kind === "userMessage" && (!isPlainObject(item.ast) || !Array.isArray(item.ast.nodes))) {
        violations.push({ code: "CDM-03", message: `${iLabel}: userMessage requires structured PromptInputAst nodes` });
      }
    }
  }
}

function validateStreamAndPagination(bundle, ctx, violations) {
  if (bundle?.pagination !== undefined) {
    const pag = bundle.pagination;
    if (!isPlainObject(pag)) {
      violations.push({ code: "CDM-04", message: `${ctx}.pagination: expected object` });
    } else {
      if ("hasOlder" in pag || "hasNewer" in pag) {
        violations.push({ code: "CDM-04", message: `${ctx}.pagination: legacy boolean keys hasOlder/hasNewer are forbidden` });
      }
      if (!ALLOWED_PAGINATION_MODES.has(pag.mode)) {
        violations.push({ code: "CDM-04", message: `${ctx}.pagination: mode '${String(pag.mode)}' is not in 4-state whitelist` });
      } else {
        if (pag.mode === "pagedWithOlder" && !isNonEmptyString(pag.olderCursor)) {
          violations.push({ code: "CDM-04", message: `${ctx}.pagination: pagedWithOlder requires non-empty olderCursor` });
        }
        if (pag.mode === "detachedWindow") {
          if (!isNonEmptyString(pag.newerCursor)) {
            violations.push({ code: "CDM-04", message: `${ctx}.pagination: detachedWindow requires non-empty newerCursor` });
          }
          if (pag.olderCursor !== undefined && pag.olderCursor !== null && !isNonEmptyString(pag.olderCursor)) {
            violations.push({ code: "CDM-04", message: `${ctx}.pagination: detachedWindow olderCursor must be non-empty when present` });
          }
        }
      }
    }
  }

  if (bundle?.streamEvents === undefined) return;
  if (!Array.isArray(bundle.streamEvents)) {
    violations.push({ code: "CDM-04", message: `${ctx}.streamEvents: expected array` });
    return;
  }
  let prevSeq = 0;
  for (let idx = 0; idx < bundle.streamEvents.length; idx += 1) {
    const frame = bundle.streamEvents[idx];
    const fLabel = `${ctx}.streamEvents[${idx}]`;
    if (!isNonEmptyString(frame?.threadId)) {
      violations.push({ code: "CDM-04", message: `${fLabel}: threadId must be non-empty` });
    }
    if (!Number.isInteger(frame?.streamSeq) || frame.streamSeq <= 0 || frame.streamSeq <= prevSeq) {
      violations.push({ code: "CDM-04", message: `${fLabel}: streamSeq (${String(frame?.streamSeq)}) must be > 0 and strictly monotonic (> ${prevSeq})` });
    } else {
      prevSeq = frame.streamSeq;
    }
    if (frame?.event?.type === "turnPlanUpdated" && !ALLOWED_PLAN_SCOPES.has(frame.event.scope)) {
      violations.push({ code: "CDM-04", message: `${fLabel}: turnPlanUpdated requires explicit scope ('turn' | 'session')` });
    }
  }
}

function validateInteractionsAndStops(bundle, ctx, violations) {
  if (bundle?.pendingInteractions !== undefined) {
    if (!Array.isArray(bundle.pendingInteractions)) {
      violations.push({ code: "CDM-05", message: `${ctx}.pendingInteractions: expected array` });
    } else {
      for (let idx = 0; idx < bundle.pendingInteractions.length; idx += 1) {
        const ia = bundle.pendingInteractions[idx];
        const label = `${ctx}.pendingInteractions[${idx}]`;
        if (!isNonEmptyString(ia?.interactionId)) {
          violations.push({ code: "CDM-05", message: `${label}: missing non-empty interactionId` });
        }
        const id = ia?.identity;
        if (
          !isPlainObject(id) ||
          !Number.isInteger(id.hostGeneration) ||
          id.hostGeneration < 1 ||
          !isNonEmptyString(id.nativeRequestId) ||
          !Number.isInteger(id.incarnation) ||
          id.incarnation < 0
        ) {
          violations.push({
            code: "CDM-05",
            message: `${label}: missing valid HostRequestIdentity { hostGeneration >= 1, nativeRequestId, incarnation }`,
          });
        }
        if (isPlainObject(ia) && "allowedDecisions" in ia) {
          violations.push({ code: "CDM-05", message: `${label}: server-only allowedDecisions must never be serialized to public wire` });
        }
      }
    }
  }
  if (bundle?.stopRequests !== undefined) {
    if (!Array.isArray(bundle.stopRequests)) {
      violations.push({ code: "CDM-05", message: `${ctx}.stopRequests: expected array` });
    } else {
      for (let idx = 0; idx < bundle.stopRequests.length; idx += 1) {
        const req = bundle.stopRequests[idx];
        if (!isNonEmptyString(req?.targetId)) {
          violations.push({ code: "CDM-05", message: `${ctx}.stopRequests[${idx}]: BackgroundStopRequest requires non-empty targetId` });
        }
        if (!Number.isInteger(req?.requestedAtMs) || req.requestedAtMs <= 0) {
          violations.push({ code: "CDM-05", message: `${ctx}.stopRequests[${idx}]: BackgroundStopRequest requires integer requestedAtMs > 0` });
        }
      }
    }
  }
}

function validateSingleCapabilityState(capState, label, violations) {
  if (!isPlainObject(capState) || !ALLOWED_CAPABILITY_STATES.has(capState.state)) {
    violations.push({ code: "CDM-06", message: `${label}: invalid 4-state CapabilityState` });
    return;
  }
  if (capState.state !== "available" && !isNonEmptyString(capState.reason)) {
    violations.push({ code: "CDM-06", message: `${label}: non-available CapabilityState '${capState.state}' requires non-empty reason` });
  }
  if (capState.state === "instanceNotReady" && !isNonEmptyString(capState.prerequisite)) {
    violations.push({ code: "CDM-06", message: `${label}: instanceNotReady requires prerequisite` });
  }
  if (capState.state === "temporarilyBlockedByState" && !isNonEmptyString(capState.blocker)) {
    violations.push({ code: "CDM-06", message: `${label}: temporarilyBlockedByState requires blocker` });
  }
}

function validateSessionCapabilities(session, baseLabel, violations) {
  if (!isPlainObject(session)) {
    violations.push({ code: "CDM-06", message: `${baseLabel}: expected SessionCapabilities object` });
    return;
  }
  validateSingleCapabilityState(session.send, `${baseLabel}.send`, violations);
  validateSingleCapabilityState(session.steer, `${baseLabel}.steer`, violations);
  validateSingleCapabilityState(session.turnRetry, `${baseLabel}.turnRetry`, violations);

  if (!isPlainObject(session.compact)) {
    violations.push({ code: "CDM-06", message: `${baseLabel}.compact: expected CompactCapability object` });
  } else {
    validateSingleCapabilityState(session.compact.availability, `${baseLabel}.compact.availability`, violations);
    if (typeof session.compact.supportsRunningQueue !== "boolean") {
      violations.push({ code: "CDM-06", message: `${baseLabel}.compact.supportsRunningQueue: expected boolean` });
    }
  }

  if (!isPlainObject(session.fork)) {
    violations.push({ code: "CDM-06", message: `${baseLabel}.fork: expected ForkCapability object` });
  } else {
    validateSingleCapabilityState(session.fork.availability, `${baseLabel}.fork.availability`, violations);
    if (typeof session.fork.supportsHistoryTurnFork !== "boolean") {
      violations.push({ code: "CDM-06", message: `${baseLabel}.fork.supportsHistoryTurnFork: expected boolean` });
    }
  }

  if (!isPlainObject(session.sideThread)) {
    violations.push({ code: "CDM-06", message: `${baseLabel}.sideThread: expected SideThreadCapability object` });
  } else {
    validateSingleCapabilityState(session.sideThread.ephemeral, `${baseLabel}.sideThread.ephemeral`, violations);
    validateSingleCapabilityState(session.sideThread.persistent, `${baseLabel}.sideThread.persistent`, violations);
  }

  if (!isPlainObject(session.messageEdit)) {
    violations.push({ code: "CDM-06", message: `${baseLabel}.messageEdit: expected MessageEditCapability object` });
  } else {
    validateSingleCapabilityState(session.messageEdit.availability, `${baseLabel}.messageEdit.availability`, violations);
    if (!isStringArray(session.messageEdit.preservedAttachmentKinds)) {
      violations.push({ code: "CDM-06", message: `${baseLabel}.messageEdit.preservedAttachmentKinds: expected string[]` });
    }
  }

  if (!isPlainObject(session.backgroundTaskControl)) {
    violations.push({ code: "CDM-06", message: `${baseLabel}.backgroundTaskControl: expected BackgroundTaskControlCapability object` });
  } else {
    validateSingleCapabilityState(session.backgroundTaskControl.stopSingle, `${baseLabel}.backgroundTaskControl.stopSingle`, violations);
    validateSingleCapabilityState(session.backgroundTaskControl.stopAll, `${baseLabel}.backgroundTaskControl.stopAll`, violations);
  }

  if (!isPlainObject(session.goal)) {
    violations.push({ code: "CDM-06", message: `${baseLabel}.goal: expected GoalCapability object` });
  } else {
    validateSingleCapabilityState(session.goal.availability, `${baseLabel}.goal.availability`, violations);
    for (const boolKey of ["supportsAttachments", "supportsPauseResume", "supportsEditDelete"]) {
      if (typeof session.goal[boolKey] !== "boolean") {
        violations.push({ code: "CDM-06", message: `${baseLabel}.goal.${boolKey}: expected boolean` });
      }
    }
    if (!ALLOWED_PLAN_SCOPES.has(session.goal.lifecycleScope)) {
      violations.push({ code: "CDM-06", message: `${baseLabel}.goal.lifecycleScope: expected 'turn' | 'session'` });
    }
    if (session.goal.readonlyNotice !== undefined && session.goal.readonlyNotice !== null && typeof session.goal.readonlyNotice !== "string") {
      violations.push({ code: "CDM-06", message: `${baseLabel}.goal.readonlyNotice: expected string when present` });
    }
  }

  if (!isPlainObject(session.permissions)) {
    violations.push({ code: "CDM-06", message: `${baseLabel}.permissions: expected PermissionCapability object` });
  } else {
    if (!ALLOWED_PERMISSION_SCHEMAS.has(session.permissions.schema)) {
      violations.push({ code: "CDM-06", message: `${baseLabel}.permissions.schema: expected 'singleMode' | 'approvalAndSandbox'` });
    }
    if (!isStringArray(session.permissions.options)) {
      violations.push({ code: "CDM-06", message: `${baseLabel}.permissions.options: expected string[]` });
    }
    if (!ALLOWED_PERMISSION_APPLY_TIMINGS.has(session.permissions.applyTiming)) {
      violations.push({ code: "CDM-06", message: `${baseLabel}.permissions.applyTiming: expected 'immediate' | 'nextTurn' | 'restartSession'` });
    }
  }

  if (!ALLOWED_PLAN_SCOPES.has(session.planScope)) {
    violations.push({ code: "CDM-06", message: `${baseLabel}.planScope: expected 'turn' | 'session'` });
  }
  if (!ALLOWED_SKILL_SYNTAXES.has(session.skillSyntax)) {
    violations.push({ code: "CDM-06", message: `${baseLabel}.skillSyntax: expected 'slashCommand' | 'dollarToken' | 'atMention'` });
  }
}

function validateCapabilities(caps, ctx, violations) {
  if (caps === undefined) return;
  if (!isPlainObject(caps)) {
    violations.push({ code: "CDM-06", message: `${ctx}.capabilities: expected object` });
    return;
  }
  const topKeys = Object.keys(caps);
  if (topKeys.length === 0) {
    violations.push({ code: "CDM-06", message: `${ctx}.capabilities: must not be empty` });
    return;
  }
  for (const key of topKeys) {
    if (!ALLOWED_CAPABILITIES_TOP_KEYS.has(key)) {
      violations.push({
        code: "CDM-06",
        message: `${ctx}.capabilities.${key}: unknown or legacy top-level capability key (allowed: session, catalog, openIn, sidebarRow)`,
      });
    }
  }
  if (caps.session !== undefined) {
    validateSessionCapabilities(caps.session, `${ctx}.capabilities.session`, violations);
  }
  if (caps.catalog !== undefined) {
    const cat = caps.catalog;
    if (!isPlainObject(cat)) {
      violations.push({ code: "CDM-06", message: `${ctx}.capabilities.catalog: expected object` });
    } else {
      if (!isNonEmptyString(cat.catalogScopeKey)) {
        violations.push({ code: "CDM-06", message: `${ctx}.capabilities.catalog: missing normalized catalogScopeKey` });
      }
      validateSingleCapabilityState(cat.fastMode, `${ctx}.capabilities.catalog.fastMode`, violations);
      if (!isStringArray(cat.supportedReasoningEfforts)) {
        violations.push({ code: "CDM-06", message: `${ctx}.capabilities.catalog.supportedReasoningEfforts: expected string[]` });
      }
      if (!isPlainObject(cat.promptOptimization)) {
        violations.push({ code: "CDM-06", message: `${ctx}.capabilities.catalog.promptOptimization: expected object` });
      } else {
        validateSingleCapabilityState(cat.promptOptimization.availability, `${ctx}.capabilities.catalog.promptOptimization.availability`, violations);
        if (!isStringArray(cat.promptOptimization.supportedEfforts)) {
          violations.push({ code: "CDM-06", message: `${ctx}.capabilities.catalog.promptOptimization.supportedEfforts: expected string[]` });
        }
      }
      if (!Array.isArray(cat.skills)) {
        violations.push({ code: "CDM-06", message: `${ctx}.capabilities.catalog.skills: expected array` });
      } else {
        for (let idx = 0; idx < cat.skills.length; idx += 1) {
          const sk = cat.skills[idx];
          if (String(sk?.skillId ?? "").startsWith("claude-skill:") || String(sk?.triggerToken ?? "").startsWith("claude-skill:")) {
            violations.push({ code: "CDM-06", message: `${ctx}.capabilities.catalog.skills[${idx}]: leaked 'claude-skill:' pseudo-path prefix` });
          }
          if (!ALLOWED_SKILL_ORIGIN_SCOPES.has(sk?.scope)) {
            violations.push({ code: "CDM-06", message: `${ctx}.capabilities.catalog.skills[${idx}].scope: invalid SkillOriginScope` });
          }
        }
      }
    }
  }
  if (caps.openIn !== undefined) {
    if (!isPlainObject(caps.openIn) || !Array.isArray(caps.openIn.targets)) {
      violations.push({ code: "CDM-06", message: `${ctx}.capabilities.openIn: expected { targets: [] }` });
    } else {
      for (let idx = 0; idx < caps.openIn.targets.length; idx += 1) {
        const tgt = caps.openIn.targets[idx];
        if (!isNonEmptyString(tgt?.id) || !isNonEmptyString(tgt?.iconKind)) {
          violations.push({ code: "CDM-06", message: `${ctx}.capabilities.openIn.targets[${idx}]: id and iconKind must be non-empty` });
        }
        validateSingleCapabilityState(tgt?.availability, `${ctx}.capabilities.openIn.targets[${idx}].availability`, violations);
      }
    }
  }
  if (caps.sidebarRow !== undefined) {
    const row = caps.sidebarRow;
    if (!isPlainObject(row)) {
      violations.push({ code: "CDM-06", message: `${ctx}.capabilities.sidebarRow: expected object` });
    } else {
      if (typeof row.priorityClearable !== "boolean") {
        violations.push({ code: "CDM-06", message: `${ctx}.capabilities.sidebarRow.priorityClearable: expected boolean` });
      }
      if (typeof row.keepOriginalPriorityTier !== "boolean") {
        violations.push({ code: "CDM-06", message: `${ctx}.capabilities.sidebarRow.keepOriginalPriorityTier: expected boolean` });
      }
      validateSingleCapabilityState(row.priorityClearState, `${ctx}.capabilities.sidebarRow.priorityClearState`, violations);
      if (typeof row.priorityClearable === "boolean" && isPlainObject(row.priorityClearState) && ALLOWED_CAPABILITY_STATES.has(row.priorityClearState.state)) {
        const isAvailable = row.priorityClearState.state === "available";
        if (row.priorityClearable !== isAvailable) {
          violations.push({
            code: "CDM-06",
            message: `${ctx}.capabilities.sidebarRow: priorityClearable=${row.priorityClearable} contradicts priorityClearState=${row.priorityClearState.state}`,
          });
        }
      }
    }
  }
}

function hasNonEmptyCanonicalBackbone(canonical) {
  for (const key of ["inputs", "turns", "streamEvents", "pendingInteractions", "stopRequests"]) {
    if (Array.isArray(canonical[key]) && canonical[key].length > 0) return true;
  }
  for (const key of ["pagination", "capabilities"]) {
    if (isPlainObject(canonical[key]) && Object.keys(canonical[key]).length > 0) return true;
  }
  return false;
}

export function validateCanonicalBundle(bundle, contextName = "bundle") {
  const violations = [];
  if (!isPlainObject(bundle)) {
    return [{ code: "CDM-01", message: `${contextName}: expected canonical JSON object` }];
  }
  let canonical = bundle;
  if ("expectedCanonical" in bundle) {
    if (!isPlainObject(bundle.expectedCanonical)) {
      return [{ code: "CDM-01", message: `${contextName}.expectedCanonical: expected canonical JSON object` }];
    }
    canonical = bundle.expectedCanonical;
  }
  if (!hasNonEmptyCanonicalBackbone(canonical)) {
    violations.push({
      code: "CDM-01",
      message: `${contextName}: canonical bundle must contain at least one non-empty backbone field`,
    });
  }
  collectLeakedUnderscoreKeys(canonical, contextName, violations);
  validateInputRecords(canonical.inputs, contextName, violations);
  validateTurnAndItems(canonical.turns, contextName, violations);
  validateStreamAndPagination(canonical, contextName, violations);
  validateInteractionsAndStops(canonical, contextName, violations);
  validateCapabilities(canonical.capabilities, contextName, violations);
  return violations;
}

function matchRustRawStringStart(source, idx) {
  if (idx > 0 && isIdentChar(source[idx - 1])) return null;
  let pos = idx;
  if ((source[pos] === "b" || source[pos] === "c") && source[pos + 1] === "r") {
    pos += 2;
  } else if (source[pos] === "r") {
    pos += 1;
  } else {
    return null;
  }
  let hashes = 0;
  while (source[pos] === "#") {
    hashes += 1;
    pos += 1;
  }
  if (source[pos] !== '"') return null;
  return { quotePos: pos, hashes };
}

function scanRustRawStringEnd(source, quotePos, hashes) {
  let i = quotePos + 1;
  while (i < source.length) {
    if (source[i] === '"') {
      let matched = 0;
      while (matched < hashes && source[i + 1 + matched] === "#") {
        matched += 1;
      }
      if (matched === hashes) return i + 1 + hashes;
    }
    i += 1;
  }
  return source.length;
}

function matchRustCharLiteralEnd(source, idx) {
  if (source[idx] !== "'") return -1;
  if (source[idx + 1] === "\\") {
    if (source[idx + 2] === "x" && /^[0-9a-fA-F]{2}'/.test(source.slice(idx + 3, idx + 6))) {
      return idx + 6;
    }
    if (source[idx + 2] === "u" && source[idx + 3] === "{") {
      const close = source.indexOf("}", idx + 4);
      if (close > idx + 4 && close - idx <= 12 && source[close + 1] === "'") {
        return close + 2;
      }
      return -1;
    }
    if (idx + 3 < source.length && source[idx + 3] === "'") {
      return idx + 4;
    }
    return -1;
  }
  if (idx + 1 >= source.length) return -1;
  const ch = source[idx + 1];
  if (ch === "'" || ch === "\n" || ch === "\r" || ch === "\\") return -1;
  const cp = source.codePointAt(idx + 1);
  const step = cp !== undefined && cp > 0xffff ? 2 : 1;
  return source[idx + 1 + step] === "'" ? idx + 2 + step : -1;
}

function skipRustStringOrChar(source, idx) {
  const rawStart = matchRustRawStringStart(source, idx);
  if (rawStart) return scanRustRawStringEnd(source, rawStart.quotePos, rawStart.hashes);
  if (source[idx] === '"') {
    let i = idx + 1;
    while (i < source.length) {
      if (source[i] === "\\" && i + 1 < source.length) {
        i += 2;
        continue;
      }
      if (source[i] === '"') return i + 1;
      i += 1;
    }
    return source.length;
  }
  if (source[idx] === "'") {
    return matchRustCharLiteralEnd(source, idx);
  }
  return -1;
}

/** 词法级 Rust 注释剥离：正确区分生命周期（'a/'static/'_）、字符字面量、原始字符串 r#*"..."#* 与嵌套块注释。 */
export function stripRustComments(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const nxt = source[i + 1];
    if (ch === "/" && nxt === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && nxt === "*") {
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          out += "  ";
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          out += "  ";
          i += 2;
        } else {
          out += source[i] === "\n" ? "\n" : " ";
          i += 1;
        }
      }
      continue;
    }
    const litEnd = skipRustStringOrChar(source, i);
    if (litEnd > i) {
      out += source.slice(i, litEnd);
      i = litEnd;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function splitTopLevelCommas(expr) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let idx = 0; idx < expr.length; idx += 1) {
    const ch = expr[idx];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(expr.slice(start, idx));
      start = idx + 1;
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

function matchCfgTestAttr(code, startIdx) {
  const headRe = /#\s*\[\s*cfg\s*\(/y;
  headRe.lastIndex = startIdx;
  const head = headRe.exec(code);
  if (!head) return null;
  let j = head.index + head[0].length;
  let depth = 1;
  while (j < code.length && depth > 0) {
    const litEnd = skipRustStringOrChar(code, j);
    if (litEnd > j) {
      j = litEnd;
      continue;
    }
    if (code[j] === "(") depth += 1;
    else if (code[j] === ")") depth -= 1;
    j += 1;
  }
  if (depth !== 0) return null;
  const inner = code.slice(head.index + head[0].length, j - 1).trim();
  while (j < code.length && /\s/.test(code[j])) j += 1;
  if (code[j] !== "]") return null;
  const attrEnd = j + 1;

  if (inner === "test") return { end: attrEnd };
  const allMatch = inner.match(/^all\s*\(([\s\S]*)\)$/);
  if (allMatch) {
    const clauses = splitTopLevelCommas(allMatch[1]);
    if (clauses.some(clause => clause.trim() === "test")) {
      return { end: attrEnd };
    }
  }
  return null;
}

const RUST_TOP_LEVEL_ITEM_KEYWORDS = new Set(["fn", "mod", "struct", "enum", "union", "trait", "impl", "type", "const", "static", "use", "macro_rules"]);
const RUST_ITEM_MODIFIERS = new Set(["default", "async", "unsafe"]);

function isRustTopLevelItemStart(code, startIdx) {
  let j = startIdx;
  const skipWs = () => {
    while (j < code.length && /\s/.test(code[j])) j += 1;
  };
  const readWord = () => {
    skipWs();
    if (j >= code.length || !/[A-Za-z_]/.test(code[j])) return null;
    const s = j;
    while (j < code.length && /[A-Za-z0-9_]/.test(code[j])) j += 1;
    return code.slice(s, j);
  };

  let word = readWord();
  if (word === "pub") {
    skipWs();
    if (code[j] === "(") {
      let depth = 1;
      j += 1;
      while (j < code.length && depth > 0) {
        if (code[j] === "(") depth += 1;
        else if (code[j] === ")") depth -= 1;
        j += 1;
      }
    }
    word = readWord();
  }

  while (word !== null) {
    if (RUST_TOP_LEVEL_ITEM_KEYWORDS.has(word)) return true;
    if (RUST_ITEM_MODIFIERS.has(word)) {
      word = readWord();
      continue;
    }
    if (word === "extern") {
      skipWs();
      const litEnd = skipRustStringOrChar(code, j);
      if (litEnd > j) j = litEnd;
      const nextWord = readWord();
      if (nextWord === "crate") return true;
      word = nextWord;
      continue;
    }
    return false;
  }
  return false;
}

/** 在去注释后的 Rust 代码中精准剔除 #[cfg(test)] / #[cfg(all(test, ...))] 作用项（支持模块级 Item 与字段/参数/变体/分支），保留行号与后续生产代码。 */
export function stripRustCfgTestItems(code) {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const litEnd = skipRustStringOrChar(code, i);
    if (litEnd > i) {
      out += code.slice(i, litEnd);
      i = litEnd;
      continue;
    }
    if (code[i] === "#") {
      const matched = matchCfgTestAttr(code, i);
      if (matched) {
        let j = matched.end;
        // 跳过紧随其后的连续属性（如 #[allow(...)]）
        while (j < code.length) {
          while (j < code.length && /\s/.test(code[j])) j += 1;
          if (code[j] === "#" && code[j + 1] === "[") {
            let attrDepth = 0;
            j += 1;
            while (j < code.length) {
              const innerLit = skipRustStringOrChar(code, j);
              if (innerLit > j) {
                j = innerLit;
                continue;
              }
              if (code[j] === "[") attrDepth += 1;
              else if (code[j] === "]") {
                attrDepth -= 1;
                if (attrDepth === 0) {
                  j += 1;
                  break;
                }
              }
              j += 1;
            }
            continue;
          }
          break;
        }

        const isTopLevelItem = isRustTopLevelItemStart(code, j);
        let parenDepth = 0;
        let bracketDepth = 0;
        let angleDepth = 0;
        let braceDepth = 0;
        let enteredBrace = false;
        let end = code.length;
        while (j < code.length) {
          const innerLit = skipRustStringOrChar(code, j);
          if (innerLit > j) {
            j = innerLit;
            continue;
          }
          const c = code[j];
          const nxt = code[j + 1];
          if ((c === "-" || c === "=") && nxt === ">") {
            j += 2;
            continue;
          }
          if (c === "(") {
            parenDepth += 1;
          } else if (c === ")") {
            if (parenDepth > 0) {
              parenDepth -= 1;
            } else if (!enteredBrace && bracketDepth === 0) {
              end = j;
              break;
            }
          } else if (c === "[") {
            bracketDepth += 1;
          } else if (c === "]") {
            if (bracketDepth > 0) {
              bracketDepth -= 1;
            } else if (!enteredBrace && parenDepth === 0) {
              end = j;
              break;
            }
          } else if (parenDepth === 0 && bracketDepth === 0) {
            if (c === "<") {
              angleDepth += 1;
            } else if (c === ">") {
              if (angleDepth > 0) angleDepth -= 1;
            } else if (c === "{") {
              braceDepth += 1;
              enteredBrace = true;
            } else if (c === "}") {
              if (!enteredBrace) {
                end = j;
                break;
              }
              if (braceDepth > 0) braceDepth -= 1;
              if (braceDepth === 0) {
                end = j + 1;
                if (!isTopLevelItem) {
                  let k = end;
                  while (k < code.length && /\s/.test(code[k])) k += 1;
                  if (code[k] === ",") end = k + 1;
                }
                break;
              }
            } else if (c === ";" && !enteredBrace) {
              end = j + 1;
              break;
            } else if (c === "," && !isTopLevelItem && !enteredBrace && angleDepth === 0) {
              end = j + 1;
              break;
            }
          }
          j += 1;
        }
        out += code.slice(i, end).replace(/[^\n]/g, " ");
        i = end;
        continue;
      }
    }
    out += code[i];
    i += 1;
  }
  return out;
}

/** JS/TS 词法扫描器：剥离行/块注释，正确处理单双引号字符串、嵌套模板字符串 ${...} 与正则字面量。 */
function scanJsSource(source) {
  let out = "";
  const regexLiterals = [];
  const templateBraceStack = [];
  let allowRegex = true;
  let line = 1;
  let i = 0;

  function scanTemplateChunk() {
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\" && i + 1 < source.length) {
        if (source[i + 1] === "\n") line += 1;
        out += ch + source[i + 1];
        i += 2;
        continue;
      }
      if (ch === "`") {
        out += ch;
        i += 1;
        allowRegex = false;
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        out += "${";
        i += 2;
        templateBraceStack.push(0);
        allowRegex = true;
        return;
      }
      if (ch === "\n") line += 1;
      out += ch;
      i += 1;
    }
  }

  while (i < source.length) {
    const ch = source[i];
    const nxt = source[i + 1];

    if (ch === "/" && nxt === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && nxt === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          out += "\n";
          line += 1;
        } else {
          out += " ";
        }
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\" && i + 1 < source.length) {
          if (source[i + 1] === "\n") line += 1;
          out += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === "\n") line += 1;
        out += source[i];
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      allowRegex = false;
      continue;
    }
    if (ch === "`") {
      out += ch;
      i += 1;
      scanTemplateChunk();
      continue;
    }
    if (ch === "<" && nxt === "/") {
      out += "</";
      i += 2;
      allowRegex = false;
      continue;
    }
    if (ch === "/" && nxt === ">" && source[i + 2] !== "/") {
      out += "/>";
      i += 2;
      allowRegex = false;
      continue;
    }
    if (ch === "/" && allowRegex) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      let terminated = false;
      while (j < source.length && source[j] !== "\n") {
        if (source[j] === "\\" && j + 1 < source.length) {
          j += 2;
          continue;
        }
        if (source[j] === "[") inClass = true;
        else if (source[j] === "]") inClass = false;
        else if (source[j] === "/" && !inClass) {
          terminated = true;
          break;
        }
        j += 1;
      }
      if (terminated) {
        const pattern = source.slice(i + 1, j);
        let flagEnd = j + 1;
        while (flagEnd < source.length && /[a-z]/i.test(source[flagEnd])) flagEnd += 1;
        const flags = source.slice(j + 1, flagEnd);
        regexLiterals.push({ pattern, flags, line: startLine });
        out += source.slice(i, flagEnd);
        i = flagEnd;
        allowRegex = false;
        continue;
      }
    }
    if (ch === "{" && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1;
      out += ch;
      i += 1;
      allowRegex = true;
      continue;
    }
    if (ch === "}" && templateBraceStack.length > 0) {
      const top = templateBraceStack[templateBraceStack.length - 1];
      if (top === 0) {
        templateBraceStack.pop();
        out += ch;
        i += 1;
        scanTemplateChunk();
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1] = top - 1;
      out += ch;
      i += 1;
      allowRegex = true;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && isIdentChar(source[j])) j += 1;
      const word = source.slice(i, j);
      out += word;
      allowRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[0-9a-zA-Z_.]/.test(source[j])) j += 1;
      out += source.slice(i, j);
      allowRegex = false;
      i = j;
      continue;
    }
    if (ch === "\n") {
      line += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      if (ch === "=" && nxt === ">") {
        out += "=>";
        i += 2;
        allowRegex = true;
        continue;
      }
      if (ch === "!" && nxt === "=") {
        if (source[i + 2] === "=") {
          out += "!==";
          i += 3;
        } else {
          out += "!=";
          i += 2;
        }
        allowRegex = true;
        continue;
      }
      if (ch === "!") {
        // 单字符 '!' 保持进入前的 allowRegex：前缀非 if (!/re/) 保持 true，TS 后缀非空断言 total! / count 保持 false
        out += "!";
        i += 1;
        continue;
      }
      if ((ch === "+" && nxt === "+") || (ch === "-" && nxt === "-")) {
        out += ch + nxt;
        i += 2;
        allowRegex = false;
        continue;
      }
      allowRegex = REGEX_PRECEDING_PUNCTS.has(ch);
    }
    out += ch;
    i += 1;
  }
  return { clean: out, regexLiterals };
}

export function stripJsComments(source) {
  return scanJsSource(source).clean;
}

/** TOML 行注释剥离（跳过基本/字面量与多行字符串，仅剥离字符串外 `#` 至行尾）。 */
export function stripTomlComments(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const triple = source[i + 1] === ch && source[i + 2] === ch;
      const delim = triple ? ch.repeat(3) : ch;
      const allowEscape = ch === '"';
      out += delim;
      i += delim.length;
      while (i < source.length) {
        if (allowEscape && source[i] === "\\" && i + 1 < source.length) {
          out += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        if (source.startsWith(delim, i)) {
          out += delim;
          i += delim.length;
          break;
        }
        out += source[i];
        i += 1;
      }
      continue;
    }
    if (ch === "#") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const PROVIDER_STRING_BODY =
  String.raw`(?:(?:codex|claude|antigravity|agy|dummy)(?:Cli)?(?:[:\-][^"'` + "`" + String.raw`]*)?|:wsl:[^"'` + "`" + String.raw`]*)`;

const RUST_OCP_BRANCH_PATTERNS = [
  { label: "ProviderKind concrete variant match", re: /\bProviderKind\s*::\s*(?:Codex|Claude|Antigravity)\b/ },
  { label: "concrete backend owns_id check", re: /\b(?:Codex|Claude|Antigravity)\s*::\s*owns_id\b/ },
  {
    label: "provider string literal branch",
    re: /(?:(?<![A-Za-z0-9_])r#*)?"(?:(?:codex|claude|antigravity|agy|dummy)(?:Cli)?(?:[:\-][^"]*)?|:wsl:[^"]*)"/i,
  },
];

const TS_OCP_LINE_PATTERNS = [
  { label: "legacy thread boolean helper", re: /\b(?:isClaudeThread|isCodexThread|isAntigravityThread|isAgyThread)\b/ },
  {
    label: "provider equality or prefix branch",
    re: new RegExp(String.raw`(?:===|!==|==|!=|\.(?:startsWith|includes|endsWith)\s*\()\s*(["'\x60])${PROVIDER_STRING_BODY}\1`, "i"),
  },
  {
    label: "provider Yoda equality branch",
    re: new RegExp(String.raw`(["'\x60])${PROVIDER_STRING_BODY}\1\s*(?:===|!==|==|!=)`, "i"),
  },
  {
    label: "provider switch case branch",
    re: new RegExp(String.raw`\bcase\s+(["'\x60])${PROVIDER_STRING_BODY}\1\s*:`, "i"),
  },
  {
    label: "provider nullish or logical fallback branch",
    re: new RegExp(String.raw`(?:\?\?|\|\|)\s*(["'\x60])${PROVIDER_STRING_BODY}\1`, "i"),
  },
];

const TS_OCP_COLLECTION_LITERAL_RE = new RegExp(String.raw`(?:\[|\bnew\s+Set\s*\(\s*\[)[^\]]*(["'\x60])${PROVIDER_STRING_BODY}\1[^\]]*\]`, "gi");

const TS_OCP_REGEX_BODY_RE = /(?:^|[^A-Za-z0-9_])(?:(?:codex|claude|antigravity|agy|dummy)(?:$|[:\-|)\]?+*\\])|:wsl:|claude-skill:)/i;

function scanTsOcpViolations(source, rel, violations) {
  const { clean, regexLiterals } = scanJsSource(source);
  const lines = clean.split("\n");
  const seen = new Set();
  const push = (lineNo, label) => {
    const entry = `${rel}:${lineNo}: [OCP] ${label}`;
    if (!seen.has(entry)) {
      seen.add(entry);
      violations.push(entry);
    }
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    for (const pat of TS_OCP_LINE_PATTERNS) {
      if (pat.re.test(lines[idx])) push(idx + 1, pat.label);
    }
  }
  TS_OCP_COLLECTION_LITERAL_RE.lastIndex = 0;
  for (let m = TS_OCP_COLLECTION_LITERAL_RE.exec(clean); m !== null; m = TS_OCP_COLLECTION_LITERAL_RE.exec(clean)) {
    push(lineNumberAt(clean, m.index), "provider array or Set literal branch");
  }
  for (const lit of regexLiterals) {
    if (TS_OCP_REGEX_BODY_RE.test(lit.pattern)) {
      push(lit.line, "provider prefix regex branch");
    }
  }
}

export function checkOcpZeroProviderBranches(repoRoot) {
  const kernelDir = join(repoRoot, "crates", "elves-harness", "src", "session_kernel");
  const frontendDirs = ["workspace", "stores", "domain"].map(sub => join(repoRoot, "apps", "elves-workspace", "src", sub));
  const missingDirs = [kernelDir, ...frontendDirs].filter(dir => !existsSync(dir));
  if (missingDirs.length > 0) {
    const relMissing = missingDirs.map(d => relative(repoRoot, d).replaceAll("\\", "/")).join(", ");
    return {
      exitCode: EXIT_UNMEASURED,
      scannedFiles: 0,
      violations: [],
      reason: `unmeasured: required OCP directories not mounted: ${relMissing}`,
    };
  }

  const violations = [];
  let scannedFiles = 0;

  for (const rsFile of walkFiles(kernelDir, p => p.endsWith(".rs"))) {
    const base = rsFile.split(/[/\\]/).pop() ?? "";
    if (base === "equivalence_suite.rs" || base === "tests.rs" || base.endsWith("_tests.rs")) {
      continue;
    }
    scannedFiles += 1;
    const prod = stripRustCfgTestItems(stripRustComments(readFileSync(rsFile, "utf8")));
    const lines = prod.split("\n");
    const rel = relative(repoRoot, rsFile).replaceAll("\\", "/");
    for (let idx = 0; idx < lines.length; idx += 1) {
      for (const pat of RUST_OCP_BRANCH_PATTERNS) {
        if (pat.re.test(lines[idx])) {
          violations.push(`${rel}:${idx + 1}: [OCP] ${pat.label}`);
        }
      }
    }
  }

  for (const tsDir of frontendDirs) {
    for (const tsFile of walkFiles(tsDir, p => p.endsWith(".ts") || p.endsWith(".tsx"))) {
      const base = tsFile.split(/[/\\]/).pop() ?? "";
      if (FRONTEND_OCP_ICON_ALLOWLIST.has(base) || base.includes(".test.") || base.includes(".spec.")) {
        continue;
      }
      scannedFiles += 1;
      const rel = relative(repoRoot, tsFile).replaceAll("\\", "/");
      scanTsOcpViolations(readFileSync(tsFile, "utf8"), rel, violations);
    }
  }

  if (scannedFiles === 0) {
    return {
      exitCode: EXIT_UNMEASURED,
      scannedFiles: 0,
      violations: [],
      reason: "unmeasured: 0 production files scanned in OCP directories",
    };
  }
  return {
    exitCode: violations.length === 0 ? EXIT_PASS : EXIT_FAIL,
    scannedFiles,
    violations,
    reason: violations.length === 0 ? "ok" : "provider branch violations detected",
  };
}

export function auditKernelRustSchemaSources(repoRoot) {
  const kernelSrcDir = join(repoRoot, "crates", "elves-protocol-types", "src", "kernel");
  if (!existsSync(kernelSrcDir)) {
    return {
      exitCode: EXIT_UNMEASURED,
      checkedFiles: 0,
      violations: [],
      reason: "unmeasured: crates/elves-protocol-types/src/kernel not found",
    };
  }
  const requiredFiles = ["mod.rs", "input.rs", "turn.rs", "stream.rs", "capabilities.rs", "interaction.rs", "usage.rs", "error.rs"];
  const allowedFiles = new Set([...requiredFiles, "tests.rs", "tests_invariants.rs"]);
  const violations = [];
  const checkedSet = new Set();

  for (const name of requiredFiles) {
    if (!existsSync(join(kernelSrcDir, name))) {
      violations.push(`missing required kernel module file: ${name}`);
    }
  }
  for (const entry of readdirSync(kernelSrcDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".rs")) continue;
    if (!allowedFiles.has(entry.name)) {
      violations.push(`unexpected kernel module file outside U0 whitelist: ${entry.name}`);
      continue;
    }
    checkedSet.add(entry.name);
    const content = readFileSync(join(kernelSrcDir, entry.name), "utf8");
    const lineCount = content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
    if (lineCount >= 400) {
      violations.push(`crates/elves-protocol-types/src/kernel/${entry.name}: ${lineCount} lines exceeds < 400 line budget`);
    }
  }

  const cargoTomlPath = join(repoRoot, "crates", "elves-protocol-types", "Cargo.toml");
  if (existsSync(cargoTomlPath)) {
    const toml = stripTomlComments(readFileSync(cargoTomlPath, "utf8"));
    for (const forbidden of ["tokio", "axum", "rusqlite", "elves-core", "sha2"]) {
      const depRe = new RegExp(`^\\s*${forbidden}\\s*=`, "m");
      if (depRe.test(toml)) {
        violations.push(`crates/elves-protocol-types/Cargo.toml: forbidden dependency '${forbidden}'`);
      }
    }
  }
  return {
    exitCode: violations.length === 0 ? EXIT_PASS : EXIT_FAIL,
    checkedFiles: checkedSet.size,
    violations,
  };
}

export function checkFixtureDirectory(fixtureDir) {
  if (!existsSync(fixtureDir)) {
    return {
      exitCode: EXIT_UNMEASURED,
      measuredSamples: 0,
      violations: [],
      reason: `unmeasured: fixture directory does not exist (${fixtureDir})`,
    };
  }
  const files = walkFiles(fixtureDir, p => p.endsWith(".golden.json"));
  if (files.length === 0) {
    return {
      exitCode: EXIT_UNMEASURED,
      measuredSamples: 0,
      violations: [],
      reason: `unmeasured: 0 .golden.json files in ${fixtureDir}`,
    };
  }
  const violations = [];
  for (const file of files) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      violations.push({ code: "CDM-JSON", message: `${file}: invalid JSON (${err instanceof Error ? err.message : String(err)})` });
      continue;
    }
    for (const v of validateCanonicalBundle(parsed, file)) {
      violations.push(v);
    }
  }
  return {
    exitCode: violations.length === 0 ? EXIT_PASS : EXIT_FAIL,
    measuredSamples: files.length,
    violations,
    reason: violations.length === 0 ? "ok" : "fixture contract violations",
  };
}

export function buildReferenceValidBundle(provider = "codex") {
  const scope = provider === "claude" ? "session" : "turn";
  const skillSyntax = provider === "codex" ? "dollarToken" : "slashCommand";
  return {
    fixtureId: `${provider}-reference-valid`,
    provider,
    expectedCanonical: {
      inputs: [
        {
          clientMessageId: "cm-01",
          state: { state: "committed", turnId: "turn-01", nativeItemId: "item-u-01", committedAtMs: 1700000001000 },
        },
      ],
      turns: [
        {
          turnId: "turn-01",
          origin: "chatSent",
          lifecycle: {
            status: "interrupted",
            startedAtMs: 1700000000000,
            disposition: "unverifiableAfterHostLost",
            autoContinuation: false,
          },
          items: [
            {
              kind: "userMessage",
              id: "item-u-01",
              ast: { nodes: [{ type: "text", text: "verify canonical invariants" }] },
            },
            {
              kind: "toolCall",
              id: "item-tool-01",
              title: "Read schema",
              semantic: "fileRead",
              status: "completed",
              payload: { output: { _id: "preserved_opaque_user_field" } },
            },
          ],
        },
      ],
      pagination: { mode: "pagedWithOlder", olderCursor: "cursor-turn-00" },
      streamEvents: [
        {
          threadId: "thread-01",
          streamSeq: 1,
          emittedAtMs: 1700000000500,
          event: { type: "turnPlanUpdated", turnId: "turn-01", scope, entries: [{ content: "Check CDM", status: "completed" }] },
        },
        {
          threadId: "thread-01",
          streamSeq: 2,
          emittedAtMs: 1700000001000,
          event: { type: "threadTitleReconciled", title: "Unified Kernel Check", appliedRevision: 1 },
        },
      ],
      pendingInteractions: [
        {
          kind: "toolApproval",
          interactionId: "ia-01",
          identity: { hostGeneration: 2, nativeRequestId: "rpc-1", incarnation: 0 },
          category: "commandExecution",
          view: {
            title: "Approve test",
            summary: "cargo test",
            options: [{ optionId: "allow_once", label: "允许一次", destructive: false }],
          },
        },
      ],
      stopRequests: [{ targetId: "bg-task-1", hostGeneration: 2, requestedAtMs: 1700000002000, forceCloseSession: false }],
      capabilities: {
        session: {
          send: { state: "available" },
          steer: { state: "available" },
          compact: { availability: { state: "available" }, supportsRunningQueue: true },
          fork: { availability: { state: "available" }, supportsHistoryTurnFork: true },
          sideThread: { ephemeral: { state: "available" }, persistent: { state: "available" } },
          turnRetry: { state: "available" },
          messageEdit: { availability: { state: "available" }, preservedAttachmentKinds: ["image"] },
          backgroundTaskControl: {
            stopSingle: { state: "available" },
            stopAll: { state: "unsupportedByProtocol", reason: "仅支持单任务停止" },
          },
          goal: {
            availability: { state: "available" },
            supportsAttachments: true,
            supportsPauseResume: true,
            supportsEditDelete: true,
            lifecycleScope: scope,
          },
          permissions: { schema: "approvalAndSandbox", options: ["on-request", "never"], applyTiming: "immediate" },
          planScope: scope,
          skillSyntax,
        },
        catalog: {
          catalogScopeKey: `${provider}:local`,
          fastMode: { state: "available" },
          supportedReasoningEfforts: ["low", "medium", "high"],
          promptOptimization: {
            availability: provider === "antigravity" ? { state: "unsupportedByProtocol", reason: "当前 CLI 不支持提示词优化" } : { state: "available" },
            supportedEfforts: ["medium", "high"],
          },
          skills: [
            {
              skillId: "code-review",
              name: "code-review",
              description: "Review patch",
              scope: "user",
              triggerToken: "/code-review",
              enabled: true,
            },
          ],
        },
        openIn: {
          targets: [{ id: "terminal", label: "终端", iconKind: "terminal", availability: { state: "available" } }],
        },
        sidebarRow: {
          priorityClearable: false,
          priorityClearState: { state: "temporarilyBlockedByState", blocker: "scheduledSendPending", reason: "存在未派发定时发送" },
          keepOriginalPriorityTier: true,
        },
      },
    },
  };
}

export function runSelfTest(repoRoot) {
  for (const provider of ["codex", "claude", "antigravity", "dummy"]) {
    const cleanViolations = validateCanonicalBundle(buildReferenceValidBundle(provider), provider);
    if (cleanViolations.length > 0) {
      return { exitCode: EXIT_FAIL, detail: `baseline bundle for ${provider} unexpectedly failed: ${JSON.stringify(cleanViolations)}` };
    }
  }

  const singleFaults = [
    { name: "CDM-01:pendingSteering", expectedCode: "CDM-01", build: b => (b.expectedCanonical.inputs[0].state.pendingSteering = true) },
    { name: "CDM-01:emptyObject", expectedCode: "CDM-01", replace: () => ({}) },
    { name: "CDM-01:emptyExpectedCanonical", expectedCode: "CDM-01", replace: () => ({ expectedCanonical: {} }) },
    { name: "CDM-02:forgedInterruptedAtMs", expectedCode: "CDM-02", build: b => (b.expectedCanonical.turns[0].lifecycle.interruptedAtMs = 1700099999999) },
    { name: "CDM-02:leakedInternalKey", expectedCode: "CDM-02", build: b => (b.expectedCanonical.turns[0]._nativeDone = true) },
    { name: "CDM-03:overlongItemId", expectedCode: "CDM-03", build: b => (b.expectedCanonical.turns[0].items[0].id = "x".repeat(257)) },
    { name: "CDM-04:nonMonotonicStreamSeq", expectedCode: "CDM-04", build: b => (b.expectedCanonical.streamEvents[1].streamSeq = 1) },
    { name: "CDM-04:blankOlderCursor", expectedCode: "CDM-04", build: b => (b.expectedCanonical.pagination.olderCursor = "   ") },
    { name: "CDM-04:legacyHasOlder", expectedCode: "CDM-04", build: b => (b.expectedCanonical.pagination = { hasOlder: true }) },
    {
      name: "CDM-04:detachedWindowBlankOlder",
      expectedCode: "CDM-04",
      build: b => (b.expectedCanonical.pagination = { mode: "detachedWindow", olderCursor: "  ", newerCursor: "n-1" }),
    },
    { name: "CDM-05:zeroHostGeneration", expectedCode: "CDM-05", build: b => (b.expectedCanonical.pendingInteractions[0].identity.hostGeneration = 0) },
    {
      name: "CDM-05:leakedAllowedDecisions",
      expectedCode: "CDM-05",
      build: b => (b.expectedCanonical.pendingInteractions[0].allowedDecisions = { allow_once: {} }),
    },
    { name: "CDM-05:zeroStopRequestedAtMs", expectedCode: "CDM-05", build: b => (b.expectedCanonical.stopRequests[0].requestedAtMs = 0) },
    {
      name: "CDM-06:leakedClaudeSkillPrefix",
      expectedCode: "CDM-06",
      build: b => (b.expectedCanonical.capabilities.catalog.skills[0].skillId = "claude-skill:leaked"),
    },
    {
      name: "CDM-06:sidebarRowFalseAvailable",
      expectedCode: "CDM-06",
      build: b => (b.expectedCanonical.capabilities.sidebarRow.priorityClearState = { state: "available" }),
    },
    {
      name: "CDM-06:sidebarRowTrueBlocked",
      expectedCode: "CDM-06",
      build: b => (b.expectedCanonical.capabilities.sidebarRow.priorityClearable = true),
    },
    { name: "CDM-06:legacyBoolSessionSend", expectedCode: "CDM-06", build: b => (b.expectedCanonical.capabilities.session.send = true) },
    { name: "CDM-06:missingSessionDimension", expectedCode: "CDM-06", build: b => delete b.expectedCanonical.capabilities.session.permissions },
    {
      name: "CDM-06:legacyFlatTopCapabilities",
      expectedCode: "CDM-06",
      replace: () => ({ expectedCanonical: { capabilities: { send: true, compact: true } } }),
    },
    {
      name: "CDM-06:emptyCapabilitiesObject",
      expectedCode: "CDM-06",
      build: b => (b.expectedCanonical.capabilities = {}),
    },
  ];

  for (const fault of singleFaults) {
    const sample = fault.replace ? fault.replace() : structuredClone(buildReferenceValidBundle("codex"));
    if (fault.build) fault.build(sample);
    const res = validateCanonicalBundle(sample, fault.name);
    if (!res.some(v => v.code === fault.expectedCode)) {
      return { exitCode: EXIT_FAIL, detail: `self-test fault '${fault.name}' was NOT intercepted as ${fault.expectedCode}` };
    }
  }

  const tempRoot = mkdtempSync(join(tmpdir(), "ukernel-contract-selftest-"));
  try {
    if (checkFixtureDirectory(tempRoot).exitCode !== EXIT_UNMEASURED) {
      return { exitCode: EXIT_FAIL, detail: "empty fixture directory did not return exit code 2" };
    }
    if (checkOcpZeroProviderBranches(tempRoot).exitCode !== EXIT_UNMEASURED) {
      return { exitCode: EXIT_FAIL, detail: "unmounted OCP root did not return exit code 2" };
    }
    const kernelDir = join(tempRoot, "crates", "elves-harness", "src", "session_kernel");
    const wsDir = join(tempRoot, "apps", "elves-workspace", "src", "workspace");
    const storesDir = join(tempRoot, "apps", "elves-workspace", "src", "stores");
    const domainDir = join(tempRoot, "apps", "elves-workspace", "src", "domain");
    for (const dir of [kernelDir, wsDir, storesDir, domainDir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(kernelDir, "mod.rs"), "pub fn dispatch_generic<'a, P>(p: &'a P) -> usize { // \"claude\"\n let _ = p; 1 }\n", "utf8");
    writeFileSync(join(wsDir, "view.ts"), 'export const canSteer = cap => cap.steer.state === "available";\n', "utf8");

    const cleanOcp = checkOcpZeroProviderBranches(tempRoot);
    if (cleanOcp.exitCode !== EXIT_PASS) {
      return { exitCode: EXIT_FAIL, detail: `clean OCP temp tree failed: ${cleanOcp.violations.join("; ")}` };
    }

    writeFileSync(join(kernelDir, "mod.rs"), 'pub fn bad(kind: &str) -> bool { kind == "claude:local" }\n', "utf8");
    if (checkOcpZeroProviderBranches(tempRoot).exitCode !== EXIT_FAIL) {
      return { exitCode: EXIT_FAIL, detail: "OCP self-test failed to reject hardcoded 'claude:local' branch" };
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  const schemaAudit = auditKernelRustSchemaSources(repoRoot);
  if (schemaAudit.exitCode !== EXIT_PASS) {
    return { exitCode: schemaAudit.exitCode, detail: `live kernel schema audit failed: ${schemaAudit.violations.join("; ")}` };
  }

  return {
    exitCode: EXIT_PASS,
    detail: `self-test passed (4 providers, ${singleFaults.length} isolated CDM faults -> 1, empty/unmounted -> 2, OCP & ${schemaAudit.checkedFiles} kernel files -> 0)`,
  };
}

export function runHiddenProbeCommand(executable, args, options = {}) {
  return spawnHiddenSync(executable, args, { encoding: "utf8", ...options });
}

function parseCliArgs(argv) {
  const opts = {
    selfTest: false,
    forceUnmeasured: false,
    checkOcp: false,
    root: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    fixtures: null,
    error: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--self-test") opts.selfTest = true;
    else if (arg === "--force-unmeasured") opts.forceUnmeasured = true;
    else if (arg === "--check-ocp") opts.checkOcp = true;
    else if (arg === "--root") {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
        opts.error = "missing value for --root";
        return opts;
      }
      opts.root = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--fixtures") {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
        opts.error = "missing value for --fixtures";
        return opts;
      }
      opts.fixtures = resolve(argv[i + 1]);
      i += 1;
    } else {
      opts.error = `unknown CLI argument: ${arg}`;
      return opts;
    }
  }
  return opts;
}

export function resolveDefaultFixtureDir(repoRoot) {
  const harnessDir = join(repoRoot, "crates", "elves-harness", "tests", "fixtures", "golden_wire");
  if (walkFiles(harnessDir, p => p.endsWith(".golden.json")).length > 0) {
    return harnessDir;
  }
  return join(repoRoot, "crates", "elves-protocol-types", "tests", "fixtures", "golden_wire");
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.error) {
    console.error(`[kernel-contract-check] UNMEASURED (exit 2): ${opts.error}`);
    return EXIT_UNMEASURED;
  }
  if (opts.forceUnmeasured) {
    console.error("[kernel-contract-check] UNMEASURED (exit 2): --force-unmeasured flag requested");
    return EXIT_UNMEASURED;
  }
  if (opts.selfTest) {
    const res = runSelfTest(opts.root);
    if (res.exitCode === EXIT_PASS) {
      console.log(`[kernel-contract-check] PASS: ${res.detail}`);
    } else {
      console.error(`[kernel-contract-check] FAIL (exit ${res.exitCode}): ${res.detail}`);
    }
    return res.exitCode;
  }
  if (opts.checkOcp) {
    const ocp = checkOcpZeroProviderBranches(opts.root);
    if (ocp.exitCode === EXIT_PASS) {
      console.log(`[kernel-contract-check] OCP PASS: ${ocp.scannedFiles} files verified with 0 provider branches`);
    } else if (ocp.exitCode === EXIT_UNMEASURED) {
      console.error(`[kernel-contract-check] OCP UNMEASURED (exit 2): ${ocp.reason}`);
    } else {
      console.error(`[kernel-contract-check] OCP FAIL (exit 1):\n${ocp.violations.join("\n")}`);
    }
    return ocp.exitCode;
  }

  const targetFixtures = opts.fixtures ?? resolveDefaultFixtureDir(opts.root);
  const res = checkFixtureDirectory(targetFixtures);
  if (res.exitCode === EXIT_PASS) {
    console.log(`[kernel-contract-check] PASS: ${res.measuredSamples} golden fixture(s) verified`);
  } else if (res.exitCode === EXIT_UNMEASURED) {
    console.error(`[kernel-contract-check] UNMEASURED (exit 2): ${res.reason}`);
  } else {
    const lines = res.violations.map(v => `[${v.code}] ${v.message}`).join("\n");
    console.error(`[kernel-contract-check] FAIL (exit 1):\n${lines}`);
  }
  return res.exitCode;
}

const isDirectEntry = Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  process.exitCode = main();
}
