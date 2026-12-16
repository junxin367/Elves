// 会话内错误统一解析与无边框渲染：覆盖 Codex、Claude 与 Antigravity 的终态错误、过程错误及 Codex 重试链收敛。
// 用户要求全部错误统一采用左图标 + 右原文的无边框扁平样式，保留原始错误文案与真实上游 HTTP 错误码（去重、杜绝伪造码），
// 末尾独立 URL 单独换行，且仅在支持原生空输入续跑的 Codex 限额/过载失败终态提供内联“重试”按钮。
// 用户确认（2026-12-03）采用方案 A 双级语义直染：取消中性灰错误，限流/过载归 warning（--warning-text），其余一切失败归 danger（--danger-text），
// 使图标、错误码与报错正文均一眼区别于正常会话正文（--text）及普通工具/思考记录（--muted）。

const httpUrlPattern = /https?:\/\/[^\s<>"'`]+/giu;
const singleTrailingPunctuation = /[.,;:!?。，；：！？)\]）】》〉」』"']$/u;
const claudeApiErrorJsonPattern = /^API\s+Error:\s*([45]\d{2})(?:\s*:)?\s+(\{[\s\S]*\})\s*$/iu;
const claudeApiErrorTextPattern = /^API\s+Error:\s*([45]\d{2})(?:\s*:)?\s+([\s\S]+)$/iu;
const timelineOnlyItemTypes = new Set<any>(["contextCompaction", "modelChanged", "modelRerouted"]);

function validHttpStatusCode(value?: any): any {
  if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599) return value;
  if (typeof value === "string" && /^\s*[45]\d{2}\s*$/u.test(value)) return Number(value.trim());
  return null;
}

function firstNonEmptyString(...values: any[]): any {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function codexErrorVariant(error?: any): any {
  const info: any = error?.codexErrorInfo ?? error?.codex_error_info;
  if (typeof info === "string") return info.toLowerCase();
  if (info && typeof info === "object") {
    const key: any = Object.keys(info)[0];
    return typeof key === "string" ? key.toLowerCase() : "";
  }
  return "";
}

function unwrapSingleJsonObject(rawJson?: any): any {
  try {
    const parsed: any = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const inner: any = firstNonEmptyString(parsed?.error?.message, parsed?.message, parsed?.detail, typeof parsed?.error === "string" ? parsed.error : null);
    if (!inner) return null;
    const innerCode: any = validHttpStatusCode(
      parsed?.statusCode ?? parsed?.status_code ?? parsed?.status ?? parsed?.error?.statusCode ?? parsed?.error?.status_code ?? parsed?.error?.status,
    );
    const errorType: any = firstNonEmptyString(parsed?.error?.type, parsed?.error?.code, parsed?.type, parsed?.code) || "";
    return { message: inner, httpCode: innerCode, errorType };
  } catch {
    return null;
  }
}

function tryUnwrapJsonShell(rawText?: any, { allowPlainPrefixStrip = true }: any = {}): any {
  if (typeof rawText !== "string") return null;
  let current: any = rawText.trim();
  if (!current) return null;

  let found: any = false;
  let httpCode: any = null;
  let errorType: any = "";
  let message: any = current;

  // 支持最多 3 层嵌套 JSON / Claude `API Error: 429 {...}` 壳逐层解包，解包失败则保留上一层可读原文。
  for (let depth: any = 0; depth < 3; depth++) {
    const claudeJson: any = current.match(claudeApiErrorJsonPattern);
    if (claudeJson) {
      const inner: any = unwrapSingleJsonObject(claudeJson[2]);
      if (inner) {
        found = true;
        httpCode = httpCode ?? Number(claudeJson[1]) ?? inner.httpCode;
        if (!errorType && inner.errorType) errorType = inner.errorType;
        message = inner.message;
        current = inner.message.trim();
        continue;
      }
    }

    if (current.startsWith("{") && current.endsWith("}")) {
      const inner: any = unwrapSingleJsonObject(current);
      if (inner) {
        found = true;
        httpCode = httpCode ?? inner.httpCode;
        if (!errorType && inner.errorType) errorType = inner.errorType;
        message = inner.message;
        current = inner.message.trim();
        continue;
      }
    }

    if (allowPlainPrefixStrip && depth === 0) {
      const claudePlain: any = current.match(claudeApiErrorTextPattern);
      if (claudePlain && claudePlain[2].trim()) {
        found = true;
        httpCode = httpCode ?? Number(claudePlain[1]);
        message = claudePlain[2];
        current = claudePlain[2].trim();
        continue;
      }
    }
    break;
  }

  return found ? { message, httpCode, errorType } : null;
}

function extractRealUpstreamHttpCode(error?: any, unwrappedCode?: any): any {
  const isAntigravity = error?.source === "antigravity";
  // 用户明确要求仅显示真实上游 HTTP 错误码（400–599）：
  // 1) Antigravity 将任意负 JSON-RPC 错误码（如 -32603 / -32000）本地映射出的 statusCode 不得当作上游码；
  // 2) 场景 04b 本地 Harness 拒收错误（statusCodeSource: "localFallback"）同样不得伪造上游前缀。
  const isLocalFallback: any = error?.statusCodeSource === "localFallback" || (isAntigravity && typeof error?.code === "number" && error.code < 0);

  const candidates: any = isLocalFallback
    ? [error?.upstreamStatusCode, unwrappedCode]
    : [
        error?.upstreamStatusCode,
        unwrappedCode,
        error?.statusCode,
        error?.status_code,
        error?.httpStatusCode,
        error?.http_status_code,
        error?.error?.statusCode,
        error?.error?.status_code,
        error?.error?.status,
        error?.codexErrorInfo?.httpConnectionFailed?.httpStatusCode,
        error?.codexErrorInfo?.responseStreamConnectionFailed?.httpStatusCode,
        error?.codexErrorInfo?.responseStreamDisconnected?.httpStatusCode,
        error?.codexErrorInfo?.responseTooManyFailedAttempts?.httpStatusCode,
        error?.codex_error_info?.http_connection_failed?.http_status_code,
        error?.codex_error_info?.response_stream_connection_failed?.http_status_code,
        error?.codex_error_info?.response_stream_disconnected?.http_status_code,
        error?.codex_error_info?.response_too_many_failed_attempts?.http_status_code,
        error?.code,
      ];
  for (const candidate of candidates) {
    const code: any = validHttpStatusCode(candidate);
    // 424（BACKEND_AUTH_REQUIRED_STATUS）是 Elves 后端隔离下游未登录的本地传输码，不是真实上游 HTTP 状态码，绝不展示为错误码前缀。
    if (code != null && (code !== 424 || candidate === error?.upstreamStatusCode)) return code;
  }
  return null;
}

function stripLeadingDuplicateCode(text?: any, httpCode?: any): any {
  if (!httpCode || typeof text !== "string") return httpCode ? String(httpCode) : "";
  const trimmed: any = text.trimStart();
  const sameCode = new RegExp(`^(?:HTTP\\s+)?${httpCode}(?![0-9])`, "iu");
  return sameCode.test(trimmed) ? "" : String(httpCode);
}

// 明确不可恢复的阻断类错误判定（用于视觉 danger 优先级与重试拦截共用，避免 403/400/余额不足/上下文超限误归为瞬时限流）。
const blockingErrorTextPattern =
  /unsupported_country_region_territory|country,\s*region,\s*or\s*territory\s*not\s*supported|not\s+available\s+in\s+your\s+(?:country|region)|region\s+not\s+supported|location\s+is\s+not\s+supported|authentication\s+required|authentication_error|invalid[\s_-]*api[\s_-]*key|\bunauthorized\b|no\s+browser\s+is\s+available\s+here|please\s+sign\s+in|subscription_required|credit\s+balance\s+is\s+too\s+low|insufficient[\s_-]*(?:quota|balance|credits)|context[\s_-]*window|not\s+logged\s+in|exited\s+with\s+code|未登录|登录已过期|鉴权|余额不足|订阅受限|进程已退出|启动失败|历史读取器|尚未投递/iu;
// 瞬时受限 / 额度用完 / 服务器过载 / 容量不足 -> warning（琥珀警告，覆盖 Codex/Claude/AGY 原文）。
const transientLimitOverloadTextPattern =
  /\b(?:usage[\s_-]*limit|rate[\s_-]*limit|ratelimit|too many requests|quota[\s_-]*(?:exceeded|exhausted|limit)|resource[\s_-]*exhausted|hit\s+your\s+(?:usage\s+)?limit|server[\s_-]*overloaded|overloaded_error|temporarily overloaded|capacity[\s_-]*(?:unavailable|exhausted))\b/iu;
// 与后端 `crates/elves-harness/src/codex/projection.rs::is_retryable_turn_error` 保持完全一致的可重试文本白名单。
const retryableTextPattern =
  /usage[\s_-]*limit|rate[\s_-]*limit|ratelimit|too many requests|quota[\s_-]*(?:exceeded|exhausted)|server[\s_-]*overloaded|overloaded_error|temporarily overloaded|capacity[\s_-]*(?:unavailable|exhausted)/iu;

function classifyErrorTone(error?: any, httpCode?: any, message?: any, extraDetails?: any, unwrappedType?: any): any {
  const variant: any = codexErrorVariant(error);
  const errorCode: any = String(error?.errorCode || unwrappedType || "").toLowerCase();
  const combined: any = `${message}\n${extraDetails.join("\n")}\n${error?.additionalDetails || ""}`.toLowerCase();

  // 1) 优先判定明确的鉴权/订阅/余额/地区/模型不存在/上下文超限/参数无效/未登录/CLI 退出失败 -> danger（错误红）
  //    优先于限流/过载文本判断，避免 403/401/400/404/insufficient_quota/context_window 因附带关键词被误染为琥珀黄。
  if (
    error?.backendAuthRequired === true ||
    error?.statusCode === 424 ||
    error?.code === 424 ||
    [400, 401, 402, 403, 404, 413, 422, 424].includes(httpCode) ||
    ["unauthorized", "contextwindowexceeded", "context_window_exceeded", "badrequest", "bad_request", "sandboxerror", "sandbox_error"].includes(variant) ||
    ["authentication_failed", "authentication_error", "billing_error", "subscription_required", "permission_error", "forbidden", "insufficient_quota"].includes(
      errorCode,
    ) ||
    blockingErrorTextPattern.test(combined)
  ) {
    return "danger";
  }

  // 2) 瞬时限流 / 额度用完 / 服务器过载 / 容量不足（429 / 529 / usageLimit / overloaded / RESOURCE_EXHAUSTED）-> warning（暖琥珀）
  if (
    [429, 529].includes(httpCode) ||
    [
      "usagelimitexceeded",
      "usage_limit_exceeded",
      "serveroverloaded",
      "server_overloaded",
      "policycapacityunavailable",
      "policy_capacity_unavailable",
    ].includes(variant) ||
    ["rate_limit", "rate_limit_error", "overloaded_error", "overloaded", "resource_exhausted"].includes(errorCode) ||
    transientLimitOverloadTextPattern.test(combined)
  ) {
    return "warning";
  }

  // 3) 用户确认（2026-12-03）取消中性灰错误：其余一切终态与过程失败（5xx、网络/TLS 断连、通用 API 失败、未知错误）统一归 danger。
  return "danger";
}

// 与后端 `crates/elves-harness/src/codex/projection.rs::is_retryable_turn_error` 保持完全一致（不与视觉 tone 隐式耦合）。
export function isRetryableTurnError(error?: any, parsed: any = null): any {
  if (!error || typeof error !== "object") return false;
  const info: any = parsed || parseTurnError(error);
  if (
    error?.backendAuthRequired === true ||
    error?.statusCode === 424 ||
    error?.code === 424 ||
    [400, 401, 402, 403, 404, 413, 422, 424].includes(info.httpCode)
  )
    return false;

  const variant: any = codexErrorVariant(error);
  const errorCode: any = String(error?.errorCode || info.errorType || error?.error?.type || error?.error?.code || "").toLowerCase();
  const combined: any = `${info.message}\n${info.details.join("\n")}\n${error.additionalDetails || ""}\n${errorCode}`.toLowerCase();

  if (
    ["authentication_failed", "authentication_error", "billing_error", "subscription_required", "permission_error", "forbidden", "insufficient_quota"].includes(
      errorCode,
    ) ||
    blockingErrorTextPattern.test(combined)
  ) {
    return false;
  }

  if ([429, 529].includes(info.httpCode)) return true;

  if (
    [
      "usagelimitexceeded",
      "usage_limit_exceeded",
      "serveroverloaded",
      "server_overloaded",
      "policycapacityunavailable",
      "policy_capacity_unavailable",
    ].includes(variant)
  )
    return true;
  if (["contextwindowexceeded", "context_window_exceeded", "unauthorized", "badrequest", "bad_request", "sandboxerror", "sandbox_error"].includes(variant))
    return false;

  return retryableTextPattern.test(combined);
}

export function nativeTurnErrorTexts(error?: any): any {
  if (error?.source !== "antigravity" || typeof error.nativeMessage !== "string") return null;
  return [error.nativeMessage, ...(Array.isArray(error.nativeDetails) ? error.nativeDetails : [])].filter(
    (text?: any, index?: any, texts?: any) => typeof text === "string" && text.length > 0 && texts.indexOf(text) === index,
  );
}

export function parseTurnError(error?: any, nativeTextsOverride: any = null): any {
  if (typeof error === "string") {
    const unwrapped: any = tryUnwrapJsonShell(error);
    const rawFallback: any = error.trim() ? error : "此轮执行失败";
    const message: any = unwrapped ? unwrapped.message : rawFallback;
    const httpCode: any = unwrapped?.httpCode ?? null;
    const displayCode: any = stripLeadingDuplicateCode(message, httpCode);
    const errorType: any = unwrapped?.errorType || "";
    const tone: any = classifyErrorTone({}, httpCode, message, [], errorType);
    return { message, details: [], httpCode, displayCode, errorType, tone, verbatim: false };
  }

  const isAntigravity = error?.source === "antigravity";
  const nativeTexts: any = Array.isArray(nativeTextsOverride) ? nativeTextsOverride : nativeTurnErrorTexts(error);
  let rawMessage: any = "";
  let details: any = [];
  let verbatim: any = false;

  if (nativeTexts && nativeTexts.length) {
    rawMessage = nativeTexts[0];
    details = nativeTexts.slice(1);
    verbatim = true;
  } else if (typeof error?.message === "string" && error.message.trim().length > 0) {
    rawMessage = error.message;
  } else if (typeof error?.additionalDetails === "string" && error.additionalDetails.trim()) {
    rawMessage = error.additionalDetails.trim();
  }

  // 非 Antigravity 支持解包 JSON 壳与 Claude `API Error: 4xx/5xx` 前缀；
  // Antigravity 保持逐字原文，仅当自身确实是完整 JSON 对象壳时才解包。
  const unwrapped: any = tryUnwrapJsonShell(rawMessage, { allowPlainPrefixStrip: !isAntigravity });
  let message: any = unwrapped ? unwrapped.message : rawMessage;
  if (unwrapped) verbatim = false;

  const httpCode: any = extractRealUpstreamHttpCode(error, unwrapped?.httpCode ?? null);
  if (!message || !message.trim()) {
    message = httpCode ? `HTTP ${httpCode}` : "此轮执行失败";
  }

  const displayCode: any = stripLeadingDuplicateCode(message, httpCode);
  const errorType: any = unwrapped?.errorType || "";
  const tone: any = classifyErrorTone(error || {}, httpCode, message, details, errorType);
  return {
    message,
    details,
    httpCode,
    displayCode,
    errorType,
    tone,
    verbatim: verbatim || (isAntigravity && !unwrapped),
  };
}

function isBalancedDelimiter(text?: any, openChar?: any, closeChar?: any): any {
  let depth: any = 0;
  for (const ch of text) {
    if (ch === openChar) depth++;
    else if (ch === closeChar) depth--;
  }
  return depth >= 0;
}

function isValidHttpUrl(candidate?: any): any {
  if (!candidate || !/^https?:\/\//iu.test(candidate)) return false;
  try {
    const parsed = new URL(candidate);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function splitUrlToken(raw?: any): any {
  let url: any = raw;
  let trailing: any = "";
  // 逐字符剥离尾标点，确保平衡括号（如 Wikipedia 链接）在剥离末尾句号后仍保留在 URL 中。
  while (url.length > 0 && singleTrailingPunctuation.test(url)) {
    const last: any = url[url.length - 1];
    if (last === ")" && isBalancedDelimiter(url, "(", ")")) break;
    if (last === "]" && isBalancedDelimiter(url, "[", "]")) break;
    if (last === "}" && isBalancedDelimiter(url, "{", "}")) break;
    trailing = last + trailing;
    url = url.slice(0, -1);
  }
  return { url, trailing };
}

// 仅使用 DOM API 构造文本与 `^https?://` 外链，绝不使用 innerHTML。
// 用户要求：当链接位于整段文案末尾时，链接独立换行显示（不和前面句子挤在同一行尾部）；句中链接保持行内，且不丢弃任何尾随标点。
export function turnErrorSignature(error?: any, { nativeTexts = null, canRetry = false, retrying = false }: any = {}): any {
  const parsed: any = parseTurnError(error, nativeTexts);
  return JSON.stringify([parsed.tone, parsed.displayCode, parsed.message, parsed.details, parsed.verbatim, !!canRetry, !!retrying]);
}

function isEmptyInputContinuationTurn(turn?: any, hasPendingNewSendDisplay: any = false): any {
  if (!turn || turn.remoteSentDisplayOnly) return false;
  // 历史分页未展开完整 items 的摘要轮次不能推定为无 userMessage。
  if (turn.itemsComplete === false) return false;
  const items: any = Array.isArray(turn.items) ? turn.items : [];
  if (items.some((item: any) => item?.type === "userMessage")) return false;
  // 纯时间线事件轮次（例如单独压缩或模型变更）不是原位重试续跑。
  if (items.length > 0 && items.every((item: any) => timelineOnlyItemTypes.has(item?.type))) return false;
  // 刚点击发送新消息时，turn/started 可能先于 userMessage 到达；若有待接替新发送占位则不误判为空输入重试。
  if (items.length === 0 && turn.status === "inProgress" && hasPendingNewSendDisplay) return false;
  return true;
}

function turnHasVisibleBodyItems(turn?: any): any {
  const items: any = Array.isArray(turn?.items) ? turn.items : [];
  return items.some((item: any) => item && !["error"].includes(item.type));
}

// Codex 原位重试链收敛（纯函数、刷新稳定）：
// 1) 失败轮次之后紧跟空输入续跑轮次且续跑正在进行、已产出正文或已再次失败 -> 隐藏前置失败错误；
// 2) 若续跑刚启动即被用户中断且无任何输出或错误 -> 保留前置失败错误，避免错误无声消失；
// 3) 连续多次空输入重试均失败 -> 折叠前置失败错误，仅保留最新 1 条错误与重试按钮，绝不堆叠多条报错。
export function computeRetryChainState(sortedTurns?: any, backend: any = "codex"): any {
  const suppressedErrorTurnIds = new Set<any>();
  const hiddenTurnIds = new Set<any>();
  const continuationTurnIds = new Set<any>();
  if (backend !== "codex" || !Array.isArray(sortedTurns) || sortedTurns.length < 2) {
    return { suppressedErrorTurnIds, hiddenTurnIds, continuationTurnIds };
  }

  const hasPendingNewSendDisplay: any = sortedTurns.some((turn: any) => turn?.remoteSentDisplayOnly === true);

  for (let i: any = 0; i < sortedTurns.length - 1; i++) {
    const current: any = sortedTurns[i];
    const next: any = sortedTurns[i + 1];
    if (!current?.id || !next?.id) continue;
    const currentFailedRetryable: any = (current.status === "failed" || !!current.error) && isRetryableTurnError(current.error);
    if (!currentFailedRetryable) continue;
    if (!isEmptyInputContinuationTurn(next, hasPendingNewSendDisplay)) continue;
    // 续跑若刚启动即被中断且未产出任何正文或新错误，不隐藏前置错误，让用户仍能看到失败原因。
    if (next.status === "interrupted" && !next.error && !turnHasVisibleBodyItems(next)) continue;

    suppressedErrorTurnIds.add(current.id);
    continuationTurnIds.add(next.id);
    // 如果前置失败轮次本身也是没有 userMessage/正文 的空输入续跑失败轮次，整个空壳一并折叠避免留下空白高度。
    if (isEmptyInputContinuationTurn(current, false) && !turnHasVisibleBodyItems(current)) {
      hiddenTurnIds.add(current.id);
    }
  }

  return { suppressedErrorTurnIds, hiddenTurnIds, continuationTurnIds };
}
