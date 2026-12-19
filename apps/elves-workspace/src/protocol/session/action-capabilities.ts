// 会话动作能力：已发送消息能否编辑、Claude 原生命令是否可用；依赖关联会话视图与模型目录，因此不放在 capabilities.js。

import { readMainSessionState } from "../core/pane-registry";
import { modelContextKey, readModelCatalogForInstance } from "../composer/model-catalog";
import { modelDefaults, modelsScope } from "../composer/options-state";
import { readSkillCatalogRecordForContext } from "../composer/skill-context";
import { antigravityThreadId, claudeThreadId, threadReadOnly } from "./capabilities";
import { relatedViewForThread } from "./related";

// 按 6072e9be6 恢复（LP-0061）：旧位置 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:7068-7140；
// 严格按当前实例上下文读取 Claude 原生命令能力目录，禁止跨实例目录覆盖或旧 print 会话借用。
function resolveClaudeNativeCapabilities(context: any = null): any {
  if (context?.nativeCapabilities && typeof context.nativeCapabilities === "object") {
    return context.nativeCapabilities;
  }
  const explicitInstanceId: string = typeof context?.instanceId === "string" ? context.instanceId.trim() : "";
  const contextKey: any = explicitInstanceId ? (explicitInstanceId === "codex:local" ? "codex" : explicitInstanceId) : modelContextKey();
  if (modelsScope === contextKey) {
    return modelDefaults.nativeCapabilities ?? null;
  }
  if (explicitInstanceId) {
    return readModelCatalogForInstance(explicitInstanceId)?.defaults?.nativeCapabilities ?? null;
  }
  return null;
}

export function claudeCommandSupported(name?: any, context: any = null): any {
  const mainState: any = context ? null : readMainSessionState();
  const creating: any = context ? context.creating === true : mainState.creating;
  const thread: any = context ? context.thread : mainState.thread;
  // 原生命令只接入共享 CLI 会话，旧 print 会话不能借用实例目录的能力开放入口。（LP-0061 按 6072e9be6 恢复）
  if (!creating && thread?.capabilities?.queue !== true) return false;
  const catalog: any = resolveClaudeNativeCapabilities(context);
  return typeof catalog?.[name] === "boolean" ? catalog[name] : !creating && thread?.capabilities?.[name === "goal" ? "goalComposer" : name] === true;
}
// 新建会话三端均不可执行压缩，统一在 + 与 / 菜单稳定展示禁用态“压缩”（与“定时发送”一致）；
// 仅在当前 Claude 实例目录已明确返回 compact === false 时隐藏，避免目录加载前后菜单跳动。（LP-0061 按 6072e9be6 恢复）
export function claudeCompactMenuVisible(context: any = null): any {
  const creating: any = context ? context.creating === true : readMainSessionState().creating;
  if (creating) {
    const catalog: any = resolveClaudeNativeCapabilities(context);
    return catalog?.compact !== false;
  }
  return claudeCommandSupported("compact", context);
}
function antigravitySkillCatalogRecord(context: any = null): any {
  return readSkillCatalogRecordForContext(context, { expectedBackend: "antigravity" });
}
export function antigravityCommandSupported(name?: any, context: any = null): any {
  const mainState: any = context ? null : readMainSessionState();
  const creating: any = context ? context.creating === true : mainState.creating;
  const threadId: any = context ? context.threadId || "" : mainState.selectedId;
  const thread: any = context ? context.thread : mainState.thread;
  // 用户确认方案 A（2026-12-01）：Antigravity 原生 /goal 能力须由 ACP available_commands_update 动态探测确认，
  // 严格按当前会话/项目工作区隔离（thread.nativeCapabilities -> 当前工作区 skillCatalogs 记录 -> 当前会话 capabilities），
  // 不读取同实例跨项目共享的 modelDefaults.nativeCapabilities，避免项目 A 的探测结果污染项目 B。
  // 临时侧边禁用原生目标模式，严禁经工作区 skillCatalogs 绕过隔离误判为支持 /goal。
  if (name === "goal" && !creating && thread?.id === threadId && thread?.ephemeral === true) return false;
  if (!creating && thread?.id === threadId && typeof thread?.nativeCapabilities?.[name] === "boolean") return thread.nativeCapabilities[name];
  const record: any = antigravitySkillCatalogRecord(context);
  if (typeof record?.nativeCapabilities?.[name] === "boolean") return record.nativeCapabilities[name];
  return !creating && thread?.id === threadId && thread?.capabilities?.[name === "goal" ? "goalComposer" : name] === true;
}
export function threadSentMessageEditAllowed(id: any = readMainSessionState().selectedId): any {
  if (!id) return false;
  // 所有实例的侧边会话均禁止编辑已发送历史消息（优先拦截，防止手机/Android 整页 AGY 侧边漏出编辑入口）。
  const view: any = relatedViewForThread(id);
  const current: any = readMainSessionState().thread;
  if (view?.kind === "side" || (current?.id === id && (current.viewKind === "side" || current.serviceSide === true))) {
    return false;
  }
  // 用户要求（2026-12-02）：Antigravity 仅开放最后一条原始用户消息通过官方 `/rewind` 编辑，
  // 与 Claude 一样由服务端 `capabilities.messageEdit`、`messageEditReady` 及 `editableMessage` 严格门控。
  if (antigravityThreadId(id) || claudeThreadId(id) || (current?.id === id && current.capabilities?.messageEditHistory === true))
    return (
      current?.id === id && current.capabilities?.messageEdit === true && current.messageEditReady === true && !current.requests?.length && !threadReadOnly(id)
    );
  return true;
}
