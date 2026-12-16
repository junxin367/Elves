// 用户要求（2026-12-16 架构重构收尾纠偏 · 第 3.1 节第 3 条 / 第 3.4 节）：
// 本目录下模块自基线提交 `6072e9be6` 原样迁移为 TypeScript，只加类型、只改 import/export 写法和路径，
// 不改写既有业务规则、条件分支、常量阈值、执行顺序与副作用；仍在 `assets/harness/` 留存的 JS 模块直接复用原件，绝不另写 TS 副本。
// 注意：为满足 ast-grep 锁规则（禁止对锁定函数做值级 `export { ... }` 重导出），本入口文件不批量重导出协议函数，调用方请直接从对应单源协议模块导入。

export { registerProtocolUiHooks } from "./ui/host-hooks";
export { setProtocolShellHooks } from "./session/shell-hooks";
export { registerSidebarListPriorityHooks } from "./sidebar/list";
export { registerHistoryHostHooks } from "./conversation/history";
export { registerSessionReaderMarkdownHooks } from "./conversation/session-reader";
export { registerConversationEventsHostHooks } from "./conversation/events";
export { registerPendingHostHooks } from "./conversation/pending";
export { registerMessageEditUiHooks } from "./messages/message-edit";
export { registerRelatedSessionHooks } from "./session/related";
