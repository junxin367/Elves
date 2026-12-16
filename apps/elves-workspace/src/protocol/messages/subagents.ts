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
