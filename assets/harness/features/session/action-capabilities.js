// 会话动作能力：已发送消息能否编辑、Claude 原生命令是否可用；依赖关联会话视图与模型目录，因此不放在 capabilities.js。

import { creating, selectedId, thread } from "../../core/state.js";
import { modelContextKey } from "../composer/model-catalog.js";
import { modelDefaults, modelsScope } from "../composer/options-state.js";
import { antigravityThreadId, claudeThreadId, threadReadOnly } from "./capabilities.js";
import { relatedViewForThread } from "./related.js";

export function claudeCommandSupported(name) {
  // 原生命令只接入共享 CLI 会话，旧 print 会话不能借用实例目录的能力开放入口。
  if (!creating && thread?.capabilities?.queue !== true) return false;
  const catalog = modelsScope === modelContextKey() ? modelDefaults.nativeCapabilities : null;
  return typeof catalog?.[name] === "boolean" ? catalog[name]
    : !creating && thread?.capabilities?.[name === "goal" ? "goalComposer" : name] === true;
}
export function antigravityCommandSupported(name) {
  // 用户确认方案 A（2026-12-01）：Antigravity 原生 /goal 能力须由 ACP available_commands_update 动态探测确认，
  // 优先采用当前会话已确认的按工作区隔离能力（thread.nativeCapabilities），避免同实例下不同项目的共享模型目录缓存互相覆盖；
  // 新建会话或当前会话尚未探测时，再回退同作用域模型/技能目录及会话 capabilities，不硬编码开放。
  if (!creating && thread?.id === selectedId && typeof thread?.nativeCapabilities?.[name] === "boolean")
    return thread.nativeCapabilities[name];
  const catalog = modelsScope === modelContextKey() ? modelDefaults.nativeCapabilities : null;
  if (typeof catalog?.[name] === "boolean") return catalog[name];
  return !creating && thread?.capabilities?.[name === "goal" ? "goalComposer" : name] === true;
}
export function threadSentMessageEditAllowed(id = selectedId) {
  // 用户确认方案 A（2026-12-01）：官方 agy acp 暂不支持原生历史回退/分支，且 CLI 的 /rewind 会强制回滚文件且无无头接口；
  // 因此 Antigravity 会话不开放历史消息编辑。
  if (antigravityThreadId(id)) return false;
  if (claudeThreadId(id) || thread?.id === id && thread.capabilities?.messageEditHistory === true)
    return thread?.id === id && thread.capabilities?.messageEdit === true
    && thread.messageEditReady === true && !threadReadOnly(id);
  if (!id) return false;
  const view = relatedViewForThread(id);
  return view?.kind !== "side" && !(thread?.id === id && thread.viewKind === "side");
}
