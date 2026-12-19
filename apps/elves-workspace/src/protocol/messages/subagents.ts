export function isSubagentItem(item?: any): any {
  return ["sub_agent_activity", "collab_agent_tool_call", "multi_agent_action"].includes(subagentToken(item.type));
}
function subagentToken(value?: any): any {
  return String(value || "")
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
}
export function subagentTool(item?: any): any {
  return subagentToken(item.action || item.tool);
}
function subagentThreadIds(item?: any): any {
  const ids: any = [
    item.agentThreadId,
    item.agent_thread_id,
    ...(item.receiverThreadIds || item.receiver_thread_ids || []),
    ...(item.receiverThreads || []).map((receiver: any) => receiver?.threadId),
    ...Object.keys(item.agentsStates || item.agents_states || {}),
  ];
  return [...new Set<any>(ids.map((id: any) => String(id || "").trim()).filter(Boolean))];
}
function subagentStates(item?: any): any {
  return Object.values(item.agentsStates || item.agents_states || {}).map((state: any) => subagentToken(typeof state === "string" ? state : state?.status));
}
export function subagentName(item?: any): any {
  if (typeof item.displayName === "string" && item.displayName.trim()) return item.displayName.trim();
  const name: any = String(item.agentPath || item.agent_path || "")
    .split("/")
    .map((part: any) => part.trim())
    .filter((part: any) => part && part !== "root")
    .at(-1)
    ?.replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (name) return name[0].toLocaleUpperCase() + name.slice(1).toLocaleLowerCase();
  const receiver: any = (item.receiverThreads || []).map((value: any) => value?.thread).find(Boolean);
  const receiverName: any =
    receiver?.agentNickname ||
    receiver?.title ||
    (item.receiverAgents || item.receiver_agents || [])
      .map((value: any) => (typeof value === "string" ? value : value?.agentNickname || value?.displayName || value?.name))
      .find(Boolean);
  if (receiverName) return receiverName;
  const count: any = subagentThreadIds(item).length;
  return (
    (
      {
        spawn_agent: "启动子代理",
        send_input: "发送子代理消息",
        send_message: "发送子代理消息",
        followup_task: "发送子代理任务",
        resume_agent: "恢复子代理",
        wait: count > 1 ? `等待 ${count} 个子代理` : "等待子代理",
        wait_agent: count > 1 ? `等待 ${count} 个子代理` : "等待子代理",
        close_agent: "关闭子代理",
        interrupt_agent: "中断子代理",
        list_agents: "子代理状态",
      } as any
    )[subagentTool(item)] || "子代理"
  );
}

// 按 6072e9be6 恢复（LP-0633）：旧位置 assets/harness/features/messages/subagents.js:70-155
export function subagentPresentation(
  item?: any,
  running: any = false,
): {
  readonly state: "active" | "updated" | "interrupted" | "completed" | "closed" | "failed" | "unknown";
  readonly label: string;
  readonly active: boolean;
  readonly failed: boolean;
} {
  const kind: any = subagentToken(item?.displayStatus || item?.kind);
  const activity: any = (
    {
      active: ["active", "开始工作"],
      started: ["active", "开始工作"],
      running: ["active", "执行中"],
      updated: ["updated", "已更新"],
      interacted: ["updated", "已更新"],
      interrupted: ["interrupted", "已中断"],
      completed: ["completed", "已完成"],
      closed: ["closed", "已关闭"],
      failed: ["failed", "执行失败"],
      errored: ["failed", "执行失败"],
      error: ["failed", "执行失败"],
      not_found: ["failed", "执行失败"],
    } as any
  )[kind];
  if (activity) return { state: activity[0], label: activity[1], active: activity[0] === "active", failed: activity[0] === "failed" };
  const tool: any = subagentTool(item),
    status: any = subagentToken(item?.status),
    states: any = subagentStates(item);
  const has = (...values: any[]) => states.some((value: any) => values.includes(value));
  const callActive: any = running || ["in_progress", "running", "pending"].includes(status);
  if (["failed", "errored", "error", "not_found"].includes(status) || has("errored", "not_found", "failed", "error")) {
    return {
      state: "failed",
      label: tool === "wait" || tool === "wait_agent" ? "等待结束 · 有失败" : "执行失败",
      active: false,
      failed: true,
    };
  }
  if (tool === "close_agent" && !callActive) return { state: "closed", label: "已关闭", active: false, failed: false };
  if (tool === "interrupt_agent" && !callActive) return { state: "interrupted", label: "已中断", active: false, failed: false };
  if (callActive) {
    return {
      state: "active",
      label:
        (
          {
            spawn_agent: "正在启动",
            send_input: "正在发送",
            send_message: "正在发送",
            followup_task: "正在发送",
            resume_agent: "正在恢复",
            wait: "正在等待",
            wait_agent: "正在等待",
            close_agent: "正在关闭",
            interrupt_agent: "正在中断",
            list_agents: "正在刷新",
          } as any
        )[tool] || "执行中",
      active: true,
      failed: false,
    };
  }
  if (status === "interrupted") {
    return { state: "interrupted", label: "已中断", active: false, failed: false };
  }
  if (has("pending_init", "running")) {
    return {
      state: "active",
      label: tool === "wait" || tool === "wait_agent" ? "等待结束 · 仍在执行" : "已启动 · 执行中",
      active: true,
      failed: false,
    };
  }
  if (has("interrupted")) return { state: "interrupted", label: "已中断", active: false, failed: false };
  if (has("shutdown")) return { state: "closed", label: "已关闭", active: false, failed: false };
  const completedStates = ["completed", "complete", "done", "success", "succeeded"];
  if (states.length && states.every((value: any) => completedStates.includes(value))) {
    return { state: "completed", label: "已完成", active: false, failed: false };
  }
  return {
    state: "unknown",
    label:
      (
        {
          spawn_agent: "已启动",
          send_input: "消息已发送",
          send_message: "消息已发送",
          followup_task: "任务已发送",
          resume_agent: "已恢复",
          wait: "等待结束",
          wait_agent: "等待结束",
          list_agents: "状态已刷新",
        } as any
      )[tool] || "状态未知",
    active: false,
    failed: false,
  };
}
