import { appearance } from "../../../../../assets/harness/features/appearance/theme.js";
import { availableSessionInstances, conversationInstanceId, sessionInstanceEnabled } from "../session/instances";

// 侧栏会话类型筛选与项目分组的显示上限。

export function sessionFilterValue(preferences: any = appearance): any {
  const filter: any = preferences.sessionFilter;
  const values: any = Array.isArray(filter) ? filter : [filter];
  // 用户要求“全部会话”与实例多选互斥：以 all 或实例 ID 数组保存，旧的单选字符串仍可迁移。
  if (values.includes("all")) return "all";
  const selected: any = [];
  for (const value of values) {
    if (typeof value !== "string" || !/^[a-z][a-z0-9:-]{0,255}$/.test(value)) continue;
    if (value.includes(":")) {
      selected.push(value);
      continue;
    }
    // 旧类型选择优先迁到设为显示的原默认实例，其次同类型首个设为显示的实例。
    // 同类型全部关闭时保留默认实例筛选为空，不能意外扩大到其它类型。
    const instances: any = availableSessionInstances().filter((instance: any) => instance.backend === value);
    const enabled: any = instances.filter((instance: any) => sessionInstanceEnabled(instance.id, preferences));
    const id: any = (
      enabled.find((instance: any) => instance.legacyDefault) ||
      enabled[0] ||
      instances.find((instance: any) => instance.legacyDefault) ||
      instances[0]
    )?.id;
    if (id) selected.push(id);
  }
  return selected.length ? [...new Set<any>(selected)] : "all";
}
function toggleSessionFilter(value?: any, preferences: any = appearance): any {
  if (value === "all") {
    preferences.sessionFilter = "all";
    return true;
  }
  if (!availableSessionInstances().some((instance: any) => instance.id === value && sessionInstanceEnabled(value, preferences))) return false;
  // 每次操作读取当前状态，不使用菜单打开时的选择快照；选择 all 同步清空其它项，避免快速点击互相覆盖。
  const filter: any = sessionFilterValue(preferences);
  const selected = new Set<any>(filter === "all" ? [] : filter.filter((id: any) => sessionInstanceEnabled(id, preferences)));
  if (selected.has(value)) selected.delete(value);
  else selected.add(value);
  preferences.sessionFilter = selected.size ? [...selected] : "all";
  return true;
}
export function sessionTypeVisible(item?: any, preferences: any = appearance): any {
  const instanceId: any = conversationInstanceId(item),
    filter: any = sessionFilterValue(preferences);
  // 最近、项目、置顶和搜索共用实例 ID 过滤，同类型的不同 WSL 实例不能互相混入。
  return sessionInstanceEnabled(instanceId, preferences) && (filter === "all" || filter.includes(instanceId));
}
export function projectTypeVisible(project?: any, preferences: any = appearance): any {
  // 用户要求 App 添加及置顶的项目全部可见：项目所属 Codex 实例命中即可展示，不能要求先有会话。
  // 只筛选 Claude 时，共享项目仍按其匹配会话显示；关闭 Codex 后不凭空展示 Codex 空项目。
  return sessionTypeVisible(project, preferences) || project.threads.some((thread: any) => sessionTypeVisible(thread, preferences));
}
