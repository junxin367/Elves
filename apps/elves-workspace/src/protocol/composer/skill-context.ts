// Skill/命令目标上下文权威解析器：统一收口主面板、侧边面板与原生能力查询的
// 目标作用域（thread / project / projectless）、多实例归属确认、实例启用状态及可写守卫，
// 消除 skills.js、session-menu-controller.js 与 action-capabilities.js 三处各自推导造成的语义分裂。

import { getMainConversationPane, getMainPaneRef, readMainSessionState } from "../core/pane-registry";
import { resolveSessionSkillContext } from "./composer-rules";
import { creationProject } from "./creation-state";
import { skillCatalogs, skillScopeKey } from "./skill-catalog";
import { backendCapability, isAntigravity, isClaude, threadReadOnly } from "../session/capabilities";
import { activeInstanceId, sessionInstanceEnabled, threadInstanceConfirmed } from "../session/instances";

function normalizeIsolatedBackend(backend?: any): any {
  return backend === "claude" || backend === "antigravity" ? backend : "";
}

// 权威可写守卫：统一拦截只读会话、历史缺失/缺失核对中与侧边空闲释放态，
// 供主面板、侧边面板预热及定时目录刷新共用，避免任一入口漏判向不可用会话发起后台探测。
export function isSkillTargetWritable({ creating = null, threadId = null, thread = null, pane = null, readOnly = null }: any = {}): any {
  const effectiveReadOnly: any = typeof readOnly === "boolean" ? readOnly : threadReadOnly();
  if (effectiveReadOnly) return false;
  const mainState: any = creating === null || threadId === null || thread === null ? readMainSessionState() : null;
  const isCreating: any = creating === null ? mainState.creating === true : creating === true;
  const effectiveThreadId: any = threadId === null ? mainState.selectedId || "" : threadId || "";
  if (!isCreating && effectiveThreadId) {
    const targetPane: any = pane || getMainConversationPane();
    if (targetPane?.state?.threadMissing === true || targetPane?.state?.threadMissingChecking === true) return false;
    const effectiveThread: any = thread !== null ? thread : mainState.thread?.id === effectiveThreadId ? mainState.thread : null;
    if (effectiveThread?.sideIdleReleased === true) return false;
  }
  return true;
}

// 权威 Skill 目录目标解析器：不传参时默认解析主会话上下文，传参时解析任意面板/能力查询上下文。
// 统一执行 Claude/Antigravity 多实例归属确认（threadInstanceConfirmed）与可选的实例启用状态核对。
export function resolveSkillTargetContext(options: any = null): any {
  const mainState: any =
    !options || options.creating === undefined || options.threadId === undefined || options.thread === undefined ? readMainSessionState() : null;
  const creating: any = options?.creating !== undefined ? options.creating === true : mainState.creating === true;
  const threadId: any = options?.threadId !== undefined ? options.threadId || "" : mainState.selectedId || "";
  const thread: any = options?.thread !== undefined ? options.thread : mainState.thread;
  const backend: any = options?.backend !== undefined ? options.backend : isAntigravity() ? "antigravity" : isClaude() ? "claude" : "codex";
  const isolatedBackend: any = normalizeIsolatedBackend(backend);
  const instanceId: any = options?.instanceId !== undefined ? options.instanceId || "" : isolatedBackend ? activeInstanceId() : "";
  const requireConfirmedInstance = options?.requireConfirmedInstance !== false;
  const requireEnabledInstance = options?.requireEnabledInstance === true;

  if (requireEnabledInstance) {
    const checkInstanceId: any = instanceId || activeInstanceId();
    if (checkInstanceId && !sessionInstanceEnabled(checkInstanceId)) return null;
  }

  if (creating || !threadId) {
    const selectNode: any = getMainPaneRef("projectSelect");
    const projectId: any =
      options?.projectId !== undefined
        ? options.projectId || ""
        : creating
          ? typeof selectNode?.value === "string"
            ? selectNode.value
            : typeof creationProject === "string"
              ? creationProject
              : ""
          : "";
    // 对齐后端契约（codex/reads.rs 要求 Codex 必传非空 threadId 或 projectId）与 resolveWorkspaceSkillsLoadParams：
    // 新建无项目态下仅 Claude / Antigravity 允许发起无 projectId 的实例全局 Skills 请求；Codex 不发起必返 400“缺少 projectId”的请求。
    const baseScope: any = projectId
      ? `project:${projectId}`
      : creating && isolatedBackend && backendCapability("projectlessCreation", isolatedBackend)
        ? "projectless"
        : "";
    if (!baseScope) return null;
    const basePayload: any = projectId ? { projectId } : {};
    if (!isolatedBackend) return { scope: baseScope, payload: basePayload };
    if (!instanceId) return null;
    return {
      scope: `${isolatedBackend}:${instanceId}:${baseScope}`,
      payload: { ...basePayload, backend: isolatedBackend, instanceId },
    };
  }

  if (isolatedBackend && requireConfirmedInstance && !threadInstanceConfirmed(threadId, isolatedBackend, thread)) {
    return null;
  }
  return resolveSessionSkillContext(threadId, isolatedBackend || backend, instanceId);
}

// 统一按权威上下文读取共享 skillCatalogs 中对应记录（供 action-capabilities.js 等能力查询复用）。
export function readSkillCatalogRecordForContext(context: any = null, { expectedBackend = "" }: any = {}): any {
  const target: any = resolveSkillTargetContext(
    context
      ? {
          creating: context.creating === true,
          threadId: context.threadId || "",
          thread: context.thread ?? null,
          backend: expectedBackend || context.backend || (isAntigravity() ? "antigravity" : isClaude() ? "claude" : "codex"),
          instanceId: context.instanceId || "",
          projectId: context.projectId || "",
          requireConfirmedInstance: false,
        }
      : {
          backend: expectedBackend || undefined,
          requireConfirmedInstance: false,
        },
  );
  if (!target) return null;
  const record: any = skillCatalogs.get(skillScopeKey(target.scope));
  if (!record) return null;
  if (expectedBackend && record.backend !== expectedBackend) return null;
  return record;
}
