// 协议层与壳层侧边工具/菜单间的可空状态钩子（不搬入旧 features/shell-state.js 的命令式 DOM 引用）。

export let sessionMenu: any = null;
export let sessionTools: any = null;

export function setSessionTools(value?: any): any {
  return (sessionTools = value);
}

export function setProtocolShellHooks(hooks: { sessionMenu?: any; sessionTools?: any }): void {
  if ("sessionMenu" in hooks) sessionMenu = hooks.sessionMenu ?? null;
  if ("sessionTools" in hooks) sessionTools = hooks.sessionTools ?? null;
}
