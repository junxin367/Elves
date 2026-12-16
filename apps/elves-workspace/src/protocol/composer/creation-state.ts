// 新建会话的选择状态：后端、实例、项目、Codex 默认项与分支读取状态，以及项目选择器同步。

import { getMainPaneRef } from "../core/pane-registry";
import { session, getSidebar } from "../core/state";

export const newChatModels = new Map<any, any>();
export let codexCreationDefaultsState: any = null;
export function setCodexCreationDefaultsState(value?: any): any {
  return (codexCreationDefaultsState = value);
}
export let creationProject: any = "";
export function setCreationProject(value?: any): any {
  return (creationProject = value);
}
export let creationBackend: any = "codex";
export function assignCreationBackend(value?: any): any {
  return (creationBackend = value);
}
export let creationInstanceId: any = "codex:local";
export function setCreationInstanceId(value?: any): any {
  return (creationInstanceId = value);
}
export let creationBranchRead: any = null,
  creationBranchSnapshot: any = null;
export function setCreationBranchRead(value?: any): any {
  return (creationBranchRead = value);
}
export function setCreationBranchSnapshot(value?: any): any {
  return (creationBranchSnapshot = value);
}
export function buildWorkspaceProjectOptions(projects: any = [], { nonePosition = "footer", selectedId = "" }: any = {}): any {
  // 兼容旧服务及旧页面缓存：历史工作目录及无效条目不能成为可选项目，也不能触发同名项目的路径提示。
  const validProjects: any = Array.isArray(projects) ? projects.filter((project: any) => project && !project.synthetic && project.id) : [];
  const names = new Map<any, any>();
  for (const project of validProjects) {
    names.set(project.name, (names.get(project.name) || 0) + 1);
  }
  // 用户要求项目选择搜索仅按项目名匹配：不注入工作区路径 searchText，且重名项目用于视觉区分的路径 description 也不参与搜索。
  const projectOptions: any = validProjects.map((project: any) => ({
    value: project.id,
    label: project.name || project.id,
    title: project.name || project.id,
    description: names.get(project.name) > 1 ? (Array.isArray(project.roots) ? project.roots.join(" · ") : project.cwd || "") : "",
    searchLabelOnly: true,
    icon: "folder",
  }));
  // 用户要求定时任务项目菜单与新建会话项目菜单保持一致：通过 nonePosition: "header" 将“不在项目中工作”固定在顶部（header: true）且单行省略不换行，新建会话默认置于底部（footer: true）。
  const options: any =
    nonePosition === "header"
      ? [{ value: "", label: "不在项目中工作", icon: "close", header: true }, ...projectOptions]
      : [...projectOptions, { value: "", label: "不在项目中工作", icon: "close", footer: true }];
  if (selectedId && !options.some((option: any) => option.value === selectedId)) {
    const fallbackLabel = `${selectedId}（已保存项目）`;
    options.push({
      value: selectedId,
      label: fallbackLabel,
      title: fallbackLabel,
      searchLabelOnly: true,
      icon: "folder",
    });
  }
  return options;
}
export function syncNewChatProjectPicker(): any {
  const select: any = getMainPaneRef("projectSelect");
  if (!select || !getSidebar()) return;
  select.disabled = !!session?.readOnly;
  const control: any = select.closest(".new-chat-project-control"),
    clear: any = getMainPaneRef("clearProjectBtn");
  if (control) control.dataset.selected = String(!!select.value);
  if (clear) {
    clear.hidden = !select.value;
    clear.disabled = select.disabled;
  }
}
export function resetNewChatBranch(): any {
  creationBranchRead?.controller.abort();
  creationBranchRead = creationBranchSnapshot = null;
}
