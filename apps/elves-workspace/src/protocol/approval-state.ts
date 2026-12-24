import { getMainPaneRef } from "./core/pane-registry";
import { session } from "./core/state";

// 审批与提问的共享状态：草稿、回执与阻塞请求快照，以及命令、MCP 审批的展示与渲染辅助；审批面板与会话读取共用。

export function setApprovalSignature(value?: any, root: any = null): any {
  const target: any = root || getMainPaneRef("approvalArea");
  if (target) target._paneApprovalSignature = value;
  return value;
}
export function disconnectApprovalResizeObserver(root: any = null): any {
  const target: any = root || getMainPaneRef("approvalArea");
  target?._approvalCommandResizeObserver?.disconnect?.();
  if (target) target._approvalCommandResizeObserver = null;
}
export const blockingRequestStates = new Map<any, any>();
export const approvalReplies = new Map<any, any>();
export const approvalDrafts = new Map<any, any>();
export const questionDrafts = new Map<any, any>();
export const questionReplyReceipts = new Map<any, any>();
export const questionReceiptChecks = new Map<any, any>();
// 从会话存储恢复异步问题回复的待核对回执。
export function restoreQuestionReceipts(): any {
  try {
    const stored: any = JSON.parse(sessionStorage.getItem("elves-question-receipts") || "[]");
    if (Array.isArray(stored))
      for (const record of stored) {
        if (
          typeof record?.deviceId !== "string" ||
          typeof record.threadId !== "string" ||
          typeof record.requestId !== "string" ||
          typeof record.id !== "string" ||
          !/^[a-zA-Z0-9-]{1,100}$/.test(record.id) ||
          !["pending", "unknown"].includes(record.state)
        )
          continue;
        questionReplyReceipts.set(JSON.stringify([record.deviceId, record.threadId, record.requestId]), record);
      }
  } catch {}
}
export function blockingRequestState(id?: any): any {
  const key: any = JSON.stringify([session?.device.id, id]);
  let state: any = blockingRequestStates.get(key);
  if (!state) {
    state = { generation: 0, sourceVersion: 0, requests: null, epoch: null, revision: -1, retiredEpochs: new Set<any>(), completed: new Set<any>() };
    blockingRequestStates.set(key, state);
  }
  return state;
}
export function requestsSnapshotIsVersioned(snapshot?: any): any {
  return (
    typeof snapshot?.requestsEpoch === "string" &&
    snapshot.requestsEpoch.length > 0 &&
    Number.isSafeInteger(snapshot.requestsRevision) &&
    snapshot.requestsRevision >= 0
  );
}
export function replaceApprovalRequests(target?: any, requests?: any, partition?: any): any {
  const blockingSource: any = partition === "blocking" ? requests : target.requests || [];
  const asyncSource: any = partition === "async" ? requests : target.requests || [];
  target.requests = [
    ...blockingSource.filter((request: any) => request.method !== "remote/requestUserInputAsync"),
    ...asyncSource.filter((request: any) => request.method === "remote/requestUserInputAsync"),
  ];
}
export function approvalReplyKey(id?: any, request?: any, deviceId: any = session?.device.id): any {
  return JSON.stringify([deviceId, id, blockingRequestState(id).sourceVersion, request.id, request.method]);
}
export function normalizeBlockingApprovalParams(params?: any, { stripNativeState = false }: any = {}): any {
  if (!params?.nativeQuestion) return params;
  const hasQuestions: any = Array.isArray(params.questions);
  if (!stripNativeState && !hasQuestions) return params;
  const next: any = { ...params };
  if (stripNativeState) {
    const { state: _state, ...nativeQuestion } = params.nativeQuestion;
    next.nativeQuestion = nativeQuestion;
  }
  if (hasQuestions) {
    next.questions = params.questions.map(({ multiSelect, ...question }: any) => question);
  }
  return next;
}
export function blockingApprovalIdentity(id?: any, request?: any): any {
  // Claude 问题身份已绑定原生内容与等待代次；补齐多选显示属性时保留已填写答案，原生问题变更仍会更换 ID。
  return JSON.stringify([approvalReplyKey(id, request), normalizeBlockingApprovalParams(request.params)]);
}
export function blockingApprovalDraftKey(id?: any, request?: any): any {
  // 草稿键忽略 Claude nativeQuestion.state（waiting -> submitted），确保提交进入确认态时原位锁定保留用户已填答案不清空表单，
  // 同时保持 blockingApprovalIdentity 的防重放契约不变。
  return JSON.stringify([approvalReplyKey(id, request), normalizeBlockingApprovalParams(request.params, { stripNativeState: true })]);
}
export function blockingApprovalDraft(id?: any, request?: any): any {
  const key: any = blockingApprovalDraftKey(id, request);
  let record: any = approvalDrafts.get(key);
  if (!record) {
    record = { deviceId: session?.device.id, threadId: id, values: new Map<any, any>() };
    approvalDrafts.set(key, record);
  }
  return record.values;
}
export function setQuestionReceipt(key?: any, record?: any): any {
  const previous: any = questionReplyReceipts.get(key);
  if (record && !Number.isFinite(record.time)) record.time = Date.now();
  if (record) questionReplyReceipts.set(key, record);
  else questionReplyReceipts.delete(key);
  try {
    sessionStorage.setItem("elves-question-receipts", JSON.stringify([...questionReplyReceipts.values()]));
  } catch {
    if (previous) questionReplyReceipts.set(key, previous);
    else questionReplyReceipts.delete(key);
    throw new Error("无法保存回答回执，请检查浏览器存储后重试");
  }
}
function commandApprovalPresentation(params: any = {}): any {
  const network: any = params.networkApprovalContext;
  if (network) {
    const host: any = String(network.host || "");
    const authority = `${host}${network.port != null ? `:${network.port}` : ""}`;
    const destination: any = ["http", "https"].includes(network.protocol) ? `${network.protocol}://${authority}` : authority;
    return {
      label: "互联网访问",
      icon: "globe",
      title: destination ? `允许访问 ${destination}？` : "允许发起网络连接？",
      description: host ? "该域名不在当前网络允许列表中" : "",
      command: "",
    };
  }
  const commands: any = (Array.isArray(params.commandActions) ? params.commandActions : [])
    .map((action: any) => action?.command)
    .filter((command: any) => typeof command === "string" && command.trim());
  const command: any = commands.length
    ? commands.join(" ")
    : typeof params.command === "string" && params.command.trim()
      ? params.command
      : Array.isArray(params.proposedExecpolicyAmendment)
        ? params.proposedExecpolicyAmendment.join(" ")
        : "";
  return {
    label: "终端",
    icon: "terminal",
    title: "允许运行此命令？",
    description: (typeof params.reason === "string" && params.reason.trim()) || "",
    command,
  };
}
export function mcpToolApprovalPresentation(params: any = {}): any {
  const record = (value: any) => value && typeof value === "object" && !Array.isArray(value);
  const metadata: any = params._meta;
  if (params.mode !== "form" || !record(metadata)) return null;
  const toolCall = metadata.codex_approval_kind === "mcp_tool_call";
  if (["browser_auth", "browser_email_otp", "tool_suggestion"].includes(metadata.codex_approval_kind)) return null;
  const persist: any = metadata.persist === undefined ? [] : Array.isArray(metadata.persist) ? metadata.persist : [metadata.persist];
  const validPersist: any =
    (metadata.persist === undefined || !Array.isArray(metadata.persist) || (metadata.persist.length >= 1 && metadata.persist.length <= 2)) &&
    persist.every((value: any) => ["session", "always"].includes(value));
  const validToolCall: any =
    toolCall &&
    typeof metadata.connector_id === "string" &&
    record(metadata.tool_params) &&
    ["connector_name", "tool_name", "tool_title"].every((key: any) => metadata[key] === undefined || typeof metadata[key] === "string") &&
    (metadata.codex_request_type === undefined || metadata.codex_request_type === "approval_request") &&
    validPersist;
  const browser: any =
    ["browser", "browser-use"].includes(params.serverName) &&
    record(params.requestedSchema?.properties) &&
    Object.keys(params.requestedSchema.properties).length === 0 &&
    metadata.persist !== undefined &&
    validPersist &&
    typeof metadata.origin === "string" &&
    metadata.origin.trim();
  if (!toolCall && !browser) return null;
  const executionBound: any = params.serverName === "codex_apps" && metadata.connector_id === "connector_20205bf7d4e99a89d7154bb849718324";
  let parameterEntries: any = [];
  if (Object.prototype.hasOwnProperty.call(metadata, "tool_params_display")) {
    const display: any = metadata.tool_params_display;
    if (
      Array.isArray(display) &&
      display.every(
        (entry: any) =>
          record(entry) &&
          typeof entry.name === "string" &&
          entry.name.trim() &&
          Object.prototype.hasOwnProperty.call(entry, "value") &&
          (entry.display_name === undefined || (typeof entry.display_name === "string" && entry.display_name.trim())),
      )
    ) {
      parameterEntries = display.map((entry: any) => ({
        name: entry.name.trim(),
        value: entry.value,
        displayName: entry.display_name?.trim() || entry.name.trim(),
      }));
    }
  } else if (record(metadata.tool_params)) {
    parameterEntries = Object.entries(metadata.tool_params).map(([name, value]: any) => ({ name, value, displayName: name }));
  }
  return {
    unsupported: (toolCall && !validToolCall) || executionBound,
    title: (typeof params.message === "string" && params.message.trim()) || "允许此工具执行所列操作？",
    parameterEntries,
    persist,
    elevatedRisk: metadata.riskLevel === "high",
    subtitle: typeof metadata.subtitle === "string" ? metadata.subtitle : "",
  };
}
