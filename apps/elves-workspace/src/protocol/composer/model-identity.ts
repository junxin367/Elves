// 模型身份比对只依赖目录和当前后端；与目录加载、会话快照写入分开，避免设置与压缩展示形成循环依赖。
import { models } from "./options-state";
import { isClaude } from "../session/capabilities";

export function modelForId(id?: any, { backend = null, modelsList = null }: any = {}): any {
  if (typeof id !== "string" || !id) return null;
  // 用户要求 Claude 完整模型 ID 与原生目录别名共用推理等级；只采用显式 resolvedModel，Codex 仍按原值精确匹配。
  // 用户要求（2026-12-06）同一模型只列一次：服务端把只差 `[1m]` 后缀的同名行合并，并在保留行的 equivalentModels 记录被合并的原生 id；
  // 仍以裸 id 运行的已有会话据此对上同一行，不能因此显示成“原生模型列表暂未提供”。
  // 支持显式传入 backend 与 modelsList，避免侧边面板跨后端双开时串用主面板全局 models 与 isClaude()。
  const list: any = Array.isArray(modelsList) ? modelsList : models;
  const claude: any = typeof backend === "string" ? backend === "claude" : isClaude();
  return (
    list.find((model: any) => model.model === id) ||
    (claude && list.find((model: any) => model.resolvedModel === id || (Array.isArray(model.equivalentModels) && model.equivalentModels.includes(id)))) ||
    null
  );
}
export function modelIdentityMatches(left?: any, right?: any, options: any = undefined): any {
  if (!left || !right) return false;
  if (left === right) return true;
  const model: any = modelForId(left, options);
  return !!model && model === modelForId(right, options);
}
