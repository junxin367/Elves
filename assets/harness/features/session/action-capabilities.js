// 会话动作能力：已发送消息能否编辑、Claude 原生命令是否可用；依赖关联会话视图与模型目录，因此不放在 capabilities.js。

import { $ } from "../../ui/dom.js";
import { creating, selectedId, thread } from "../../core/state.js";
import { creationProject } from "../composer/creation-state.js";
import { modelContextKey } from "../composer/model-catalog.js";
import { modelDefaults, modelsScope } from "../composer/options-state.js";
import { skillCatalogs, skillScopeKey } from "../composer/skill-catalog.js";
import { antigravityThreadId, backendCapability, claudeThreadId, threadReadOnly } from "./capabilities.js";
import { activeInstanceId } from "./instances.js";
import { relatedViewForThread } from "./related.js";

export function claudeCommandSupported(name) {
  // 原生命令只接入共享 CLI 会话，旧 print 会话不能借用实例目录的能力开放入口。
  if (!creating && thread?.capabilities?.queue !== true) return false;
  const catalog = modelsScope === modelContextKey() ? modelDefaults.nativeCapabilities : null;
  return typeof catalog?.[name] === "boolean" ? catalog[name]
    : !creating && thread?.capabilities?.[name === "goal" ? "goalComposer" : name] === true;
}
// 新建会话三端均不可执行压缩，统一在 + 与 / 菜单稳定展示禁用态“压缩”（与“定时发送”一致）；
// 仅在当前 Claude 实例目录已明确返回 compact === false 时隐藏，避免目录加载前后菜单跳动。
export function claudeCompactMenuVisible() {
  if (creating) {
    const catalog = modelsScope === modelContextKey() ? modelDefaults.nativeCapabilities : null;
    return catalog?.compact !== false;
  }
  return claudeCommandSupported("compact");
}
function antigravitySkillCatalogRecord() {
  const instanceId = activeInstanceId();
  if (!instanceId) return null;
  const projectId = creating ? ($("#project-select")?.value || creationProject) : "";
  const baseScope = selectedId ? `thread:${selectedId}` : projectId ? `project:${projectId}`
    : creating && backendCapability("projectlessCreation") ? "projectless" : "";
  if (!baseScope) return null;
  const record = skillCatalogs.get(skillScopeKey(`antigravity:${instanceId}:${baseScope}`));
  return record?.backend === "antigravity" ? record : null;
}
export function antigravityCommandSupported(name) {
  // 用户确认方案 A（2026-12-01）：Antigravity 原生 /goal 能力须由 ACP available_commands_update 动态探测确认，
  // 严格按当前会话/项目工作区隔离（thread.nativeCapabilities -> 当前工作区 skillCatalogs 记录 -> 当前会话 capabilities），
  // 不读取同实例跨项目共享的 modelDefaults.nativeCapabilities，避免项目 A 的探测结果污染项目 B。
  if (!creating && thread?.id === selectedId && typeof thread?.nativeCapabilities?.[name] === "boolean")
    return thread.nativeCapabilities[name];
  const record = antigravitySkillCatalogRecord();
  if (typeof record?.nativeCapabilities?.[name] === "boolean") return record.nativeCapabilities[name];
  return !creating && thread?.id === selectedId && thread?.capabilities?.[name === "goal" ? "goalComposer" : name] === true;
}
export function threadSentMessageEditAllowed(id = selectedId) {
  // 用户要求（2026-12-02）：Antigravity 仅开放最后一条原始用户消息通过官方 `/rewind` 编辑，
  // 与 Claude 一样由服务端 `capabilities.messageEdit`、`messageEditReady` 及 `editableMessage` 严格门控。
  if (antigravityThreadId(id) || claudeThreadId(id) || thread?.id === id && thread.capabilities?.messageEditHistory === true)
    return thread?.id === id && thread.capabilities?.messageEdit === true
    && thread.messageEditReady === true && !(thread.requests?.length) && !threadReadOnly(id);
  if (!id) return false;
  const view = relatedViewForThread(id);
  return view?.kind !== "side" && !(thread?.id === id && thread.viewKind === "side");
}
