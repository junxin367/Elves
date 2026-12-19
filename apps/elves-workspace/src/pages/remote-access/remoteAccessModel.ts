// 远程会话配置页纯逻辑、校验与本机 API 适配层（零 DOM 依赖，可供 React 页面与 Node 单测直接复用）。
// 用户要求：远程会话配置保留在 Elves 本机 Harness 中，不放进独立代理管理器；
// 仅允许 Elves 本机客户端经由回环独占接口 /api/desktop/remote-access/* 管理，网页、PWA 与 Android 端一律受阻。

import { formatDateTime, formatTimeOnly } from "../../../../../assets/harness/format.js";

export const REMOTE_ACCESS_API_PREFIX = "/api/desktop/remote-access";
export const REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE = "远程会话管理仅可在 Elves 本机客户端使用";

// 禁止远程会话占用本地代理端口（45221）与 Elves 本机入口保留端口（45223）；
// 与后端 crates/elves-core/src/settings.rs 校验规则及 AGENTS.md 端口约束保持一致。
export const RESERVED_REMOTE_PORTS = [45221, 45223] as const;

export const DEFAULT_REMOTE_PORT = 45222;
export const DEFAULT_FRP_SERVER_PORT = 7000;
export const MIN_REMOTE_PORT = 1;
export const MAX_REMOTE_PORT = 65535;
export const MIN_DEVICE_SESSION_HOURS = 1;
export const MAX_DEVICE_SESSION_HOURS = 720;
export const DEFAULT_LIMITED_DEVICE_SESSION_HOURS = 168;
export const ACCESS_KEY_MIN_LENGTH = 8;
export const ACCESS_KEY_MAX_LENGTH = 64;
export const FIXED_TUNNEL_NAME_MIN_LENGTH = 3;
export const FIXED_TUNNEL_NAME_MAX_LENGTH = 63;

export const FAST_POLL_INTERVAL_MS = 500;
export const NORMAL_POLL_INTERVAL_MS = 5000;

export const SERVICE_WAITING_GUIDANCE = "Codex 会话服务正在准备；公网入口仍可测试和切换，远程网页会在服务连接后就绪。";

// 用户要求：公网入口主链路固定按 frp / zrok 顺序展示（frp 在前、zrok 在后），查看表单不改变运行中主链路。
export type PrimaryProvider = "frp" | "zrok";
export const PRIMARY_PROVIDER_ORDER: readonly PrimaryProvider[] = ["frp", "zrok"] as const;

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const FIXED_TUNNEL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/;
export const ACCESS_KEY_PATTERN = /^[\x21-\x7e]{8,64}$/;

export interface RemoteAccessSettings {
  enabled: boolean;
  ngrokEnabled: boolean;
  bindHost: string;
  port: number;
  zrokSetupValue: string;
  deviceSessionHours: number;
  // 按 6072e9be6 恢复（LP-0662）：旧位置 assets/harness/features/remote-access.js:21-30
  // 仅作为后端配置透传字段保留默认值（不在远程会话页渲染开关），防止提交 saveSettings 时重置服务端策略。
  readOnly: boolean;
  allowApprovals: boolean;
}

export interface FrpConfig {
  serverAddr: string;
  serverPort: number;
  remotePort: number;
  publicOrigin: string;
  httpsMode: "provider";
}

export interface RemoteAccessDevice {
  id: string;
  name: string;
  createdAtMs: number;
  expiresAtMs: number;
  lastSeenAtMs: number;
}

export interface ZrokStatus {
  state?: string;
  running?: boolean;
  connected?: boolean;
  processId?: number | null;
  installed?: boolean;
  bound?: boolean;
  fixedName?: string;
  version?: string | null;
  downloadedBytes?: number;
  downloadTotalBytes?: number;
  downloadPercent?: number;
  target?: string;
  publicUrl?: string;
  managedVersion?: string;
  error?: string | null;
  checkedAtMs?: number | null;
  retryAtMs?: number | null;
}

export interface FrpStatus {
  state?: string;
  running?: boolean;
  config?: Partial<FrpConfig> | null;
  configMatchesActive?: boolean;
  tokenConfigured?: boolean;
  httpsConfigured?: boolean;
  version?: string | null;
  downloadedBytes?: number;
  downloadTotalBytes?: number | null;
  downloadPercent?: number | null;
  error?: string | null;
}

export interface PrimaryRouteStatus {
  provider?: PrimaryProvider;
  publicUrl?: string | null;
  switching?: boolean;
  error?: string | null;
  frp?: FrpStatus | null;
}

export interface NgrokStatus {
  configured?: boolean;
  state?: string;
  error?: string | null;
}

export interface RemoteAccessStatusResponse {
  status: string;
  message?: string;
  enabled?: boolean;
  running?: boolean;
  serviceConnected?: boolean;
  closing?: boolean;
  error?: string | null;
  addresses?: ReadonlyArray<string>;
  devices?: ReadonlyArray<RemoteAccessDevice>;
  settings?: Partial<RemoteAccessSettings>;
  zrok?: ZrokStatus | null;
  ngrok?: NgrokStatus | null;
  primary?: PrimaryRouteStatus | null;
  accessKeyConfigured?: boolean;
  loginLocked?: boolean;
}

export interface RemoteAccessCredentialsResponse {
  status: string;
  message?: string;
  accessKeyConfigured?: boolean;
  loginLocked?: boolean;
  key?: string;
  ngrokTokenConfigured?: boolean;
  ngrokToken?: string;
  frpToken?: string;
}

export interface RemoteAccessActionResult {
  status: string;
  message?: string;
  error?: string;
  foreground?: boolean;
}

export interface RemoteAccessGenerateKeyResponse extends RemoteAccessActionResult {
  key?: string;
}

export interface RemoteAccessPrimaryRouteResult extends RemoteAccessActionResult {
  httpsReady?: boolean;
  publicUrl?: string;
}

export interface RemoteAccessFieldErrors {
  bindHost?: string;
  port?: string;
  deviceSessionHours?: string;
}

export type RemoteBadgeVariant = "neutral" | "info" | "success" | "warning" | "danger" | "accent";

export interface RemoteStatusBadgeMeta {
  variant: RemoteBadgeVariant;
  label: string;
  title: string;
}

export const DEFAULT_REMOTE_ACCESS_SETTINGS: Readonly<RemoteAccessSettings> = Object.freeze({
  enabled: false,
  ngrokEnabled: false,
  bindHost: "127.0.0.1",
  port: DEFAULT_REMOTE_PORT,
  zrokSetupValue: "",
  deviceSessionHours: 0,
  readOnly: false,
  allowApprovals: true,
});

export const DEFAULT_FRP_CONFIG: Readonly<FrpConfig> = Object.freeze({
  serverAddr: "",
  serverPort: DEFAULT_FRP_SERVER_PORT,
  remotePort: 0,
  publicOrigin: "",
  httpsMode: "provider",
});

export const ALLOWED_REMOTE_ACCESS_ACTIONS = [
  "credentials",
  "status",
  "saveSettings",
  "generateKey",
  "setKey",
  "revoke",
  "downloadZrok",
  "registerZrok",
  "startZrok",
  "testZrok",
  "saveFrp",
  "testPrimaryRoute",
  "applyPrimaryRoute",
  "openFrpDirectory",
  "saveNgrok",
] as const;

export type RemoteAccessApiAction = (typeof ALLOWED_REMOTE_ACCESS_ACTIONS)[number];

const ALLOWED_ACTION_SET: ReadonlySet<string> = new Set(ALLOWED_REMOTE_ACCESS_ACTIONS);

/**
 * 规范化 FRP 服务器地址：支持粘贴带 http:// 或 https://（含端口与路径）的地址，仅提取主机名，
 * 不覆盖单独填写的服务端口，与产品规范及 assets/harness/features/remote-access.js 保持一致。
 */
export function normalizeFrpServerAddress(value: string | null | undefined): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      return trimmed;
    }
    return url.hostname;
  } catch {
    return trimmed;
  }
}

/**
 * 主链路 Tab 切换纯判定（按 6072e9be6 恢复（LP-0659）：旧位置 assets/harness/features/remote-access.js:436-457）：
 * 禁用或重复点击/导航到当前已选中的主链路时忽略变更，不清空当前操作反馈（primaryFeedback）。
 */
export function resolvePrimaryTabChange(
  current: PrimaryProvider,
  next: PrimaryProvider,
  disabled = false,
): { readonly changed: boolean; readonly next: PrimaryProvider; readonly clearFeedback: boolean } {
  if (disabled || current === next) {
    return { changed: false, next: current, clearFeedback: false };
  }
  return { changed: true, next, clearFeedback: true };
}

/**
 * FRP 服务器地址失焦规范化纯判定（按 6072e9be6 恢复（LP-0660）：旧位置 assets/harness/features/remote-access.js:619-626）：
 * 仅在归一化结果与当前输入不同时写回 serverAddr，且绝不清空已有的 primaryFeedback。
 */
export function resolveFrpServerBlur(config: FrpConfig): { readonly changed: boolean; readonly nextConfig: FrpConfig; readonly clearFeedback: false } {
  const normalized = normalizeFrpServerAddress(config.serverAddr);
  if (normalized === config.serverAddr) {
    return { changed: false, nextConfig: config, clearFeedback: false };
  }
  return { changed: true, nextConfig: { ...config, serverAddr: normalized }, clearFeedback: false };
}

/**
 * 计算并校验 FRP 固定公网 Origin：
 * - 自定义 publicOrigin 必须为合法 http/https 根地址（无路径、查询参数、哈希或凭据）；
 * - 留空时按 `http://<serverAddr>:<remotePort>` 自动生成。
 */
export function frpPublicOrigin(config: Partial<FrpConfig> | null | undefined): string {
  try {
    const host = normalizeFrpServerAddress(config?.serverAddr ?? "");
    const port = Number(config?.remotePort);
    if (!/^[a-z0-9][a-z0-9.-]*$/i.test(host) || !Number.isInteger(port) || port < MIN_REMOTE_PORT || port > MAX_REMOTE_PORT) {
      return "";
    }
    const rawOrigin = String(config?.publicOrigin ?? "").trim();
    const url = new URL(rawOrigin || `http://${host}:${port}`);
    return ["http:", "https:"].includes(url.protocol) && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password ? url.origin : "";
  } catch {
    return "";
  }
}

/**
 * 规范化 FRP 表单配置，准备提交给本机 `/api/desktop/remote-access/saveFrp`。
 */
export function normalizeFrpConfig(config: Partial<FrpConfig> | null | undefined): FrpConfig {
  return {
    ...DEFAULT_FRP_CONFIG,
    ...config,
    serverAddr: normalizeFrpServerAddress(config?.serverAddr ?? ""),
    serverPort: Number(config?.serverPort) || 0,
    remotePort: Number(config?.remotePort) || 0,
    publicOrigin: frpPublicOrigin(config),
    httpsMode: "provider",
  };
}

/**
 * 更新 FRP 配置并在未开启自定义公网 Origin 时清空 publicOrigin，使公网地址随服务器地址或远端端口自动推导。
 */
export function patchFrpConfigWithAutoOrigin(config: FrpConfig, patch: Partial<FrpConfig>, customPublicOrigin: boolean): FrpConfig {
  return {
    ...config,
    ...patch,
    ...(customPublicOrigin ? {} : { publicOrigin: "" }),
  };
}

/**
 * 解析并校验监听 IP 地址，判断是否为合法 IPv4 / IPv6 及是否属于本机回环地址（127.x.x.x 或 ::1）。
 */
export function inspectBindHost(rawHost: string | null | undefined): { valid: boolean; loopback: boolean; normalized: string } {
  const normalized = String(rawHost ?? "").trim();
  if (!normalized) {
    return { valid: false, loopback: false, normalized };
  }

  const ipv4Parts = normalized.split(".");
  if (ipv4Parts.length === 4 && ipv4Parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) {
    return { valid: true, loopback: ipv4Parts[0] === "127", normalized };
  }

  if (/^[\da-f:.]+$/i.test(normalized) && normalized.includes(":")) {
    try {
      const url = new URL(`http://[${normalized}]/`);
      return { valid: true, loopback: url.hostname === "[::1]", normalized };
    } catch {
      return { valid: false, loopback: false, normalized };
    }
  }

  return { valid: false, loopback: false, normalized };
}

/**
 * 单独校验远程会话监听端口（1–65535，且禁止占用保留端口 45221 / 45223）。
 */
export function validateRemotePort(port: number): string | null {
  if (!Number.isInteger(port) || port < MIN_REMOTE_PORT || port > MAX_REMOTE_PORT) {
    return "端口必须在 1–65535 之间。";
  }
  if ((RESERVED_REMOTE_PORTS as readonly number[]).includes(port)) {
    return "端口 45221（本地代理）与 45223（Elves 本机入口）为保留端口，请使用其他端口。";
  }
  return null;
}

/**
 * 单独校验设备授权有效期（0 表示长期有效，启用限制时须为 1–720 小时整数）。
 */
export function validateDeviceSessionHours(deviceSessionHours: number): string | null {
  if (
    deviceSessionHours !== 0 &&
    (!Number.isInteger(deviceSessionHours) || deviceSessionHours < MIN_DEVICE_SESSION_HOURS || deviceSessionHours > MAX_DEVICE_SESSION_HOURS)
  ) {
    return "设备授权有效期必须在 1–720 小时之间。";
  }
  return null;
}

/**
 * 单独校验监听 IP 地址（合法 IPv4/IPv6；启用远程会话网页时必须为本机回环地址 127.x.x.x 或 ::1）。
 */
export function validateBindHost(bindHost: string, enabled: boolean): string | null {
  const inspected = inspectBindHost(bindHost);
  if (!inspected.valid) {
    return "请填写有效的监听 IP 地址。";
  }
  if (enabled && !inspected.loopback) {
    return "远程会话网页仅允许监听本机回环地址。";
  }
  return null;
}

/**
 * 返回核心配置卡的字段级校验错误映射，用于行内精确报错（DESIGN.md 第 52 条）。
 */
export function validateRemoteAccessFieldErrors(settings: RemoteAccessSettings): RemoteAccessFieldErrors {
  const errors: RemoteAccessFieldErrors = {};
  const portError = validateRemotePort(settings.port);
  if (portError) errors.port = portError;
  const expiryError = validateDeviceSessionHours(settings.deviceSessionHours);
  if (expiryError) errors.deviceSessionHours = expiryError;
  const bindHostError = validateBindHost(settings.bindHost, settings.enabled);
  if (bindHostError) errors.bindHost = bindHostError;
  return errors;
}

/**
 * 校验远程会话核心配置，严格保持与既有 `remoteAccessValidation` 及后端 `settings.rs` 一致的顺序与规则：
 * 1) 端口必须在 1–65535 之间；
 * 2) 禁止占用保留端口 45221（本地代理）与 45223（Elves 本机入口）；
 * 3) 设备有效期须为 0（长期有效）或 1–720 小时整数；
 * 4) 监听地址须为合法 IPv4/IPv6，启用时必须为本机回环地址（127.x.x.x 或 ::1）。
 */
export function validateRemoteAccessSettings(settings: RemoteAccessSettings): string | null {
  const portError = validateRemotePort(settings.port);
  if (portError) return portError;
  const expiryError = validateDeviceSessionHours(settings.deviceSessionHours);
  if (expiryError) return expiryError;
  const bindHostError = validateBindHost(settings.bindHost, settings.enabled);
  if (bindHostError) return bindHostError;
  return null;
}

/**
 * 校验远程访问密钥：必须为 8–64 位可打印非空格 ASCII 字符（[\x21-\x7e]）。
 */
export function validateAccessKey(key: string): string | null {
  if (typeof key !== "string" || !ACCESS_KEY_PATTERN.test(key)) {
    return "访问密钥需为 8–64 个非空格 ASCII 字符。";
  }
  return null;
}

/**
 * 校验 zrok 固定公网名称：须为 3–63 位小写字母、数字或连字符，且首尾必须是字母或数字。
 */
export function validateFixedTunnelName(name: string): string | null {
  if (
    typeof name !== "string" ||
    name.length < FIXED_TUNNEL_NAME_MIN_LENGTH ||
    name.length > FIXED_TUNNEL_NAME_MAX_LENGTH ||
    !FIXED_TUNNEL_NAME_PATTERN.test(name)
  ) {
    return "固定公网名称需为 3–63 位小写字母、数字或连字符，且首尾必须是字母或数字。";
  }
  return null;
}

/**
 * 校验 FRP 保存入参（服务器地址、Token、服务端口、公网映射端口及公网 Origin）。
 */
export function validateFrpSaveInput(config: FrpConfig, token: string): string | null {
  const normalized = normalizeFrpConfig(config);
  if (!normalized.serverAddr || !token.trim()) {
    return "请填写 FRP 服务器地址和 Token。";
  }
  if (
    !Number.isInteger(normalized.serverPort) ||
    normalized.serverPort < MIN_REMOTE_PORT ||
    normalized.serverPort > MAX_REMOTE_PORT ||
    !Number.isInteger(normalized.remotePort) ||
    normalized.remotePort < MIN_REMOTE_PORT ||
    normalized.remotePort > MAX_REMOTE_PORT
  ) {
    return "服务端口与公网映射端口必须在 1–65535 之间。";
  }
  if (!frpPublicOrigin(config)) {
    return "请填写有效的服务器地址、公网映射端口及公网根地址。";
  }
  return null;
}

export function isZrokEmail(value: string): boolean {
  return EMAIL_PATTERN.test(value.trim());
}

export function isZrokToken(value: string): boolean {
  const trimmed = value.trim();
  return Boolean(trimmed) && !EMAIL_PATTERN.test(trimmed);
}

export function formatByteSizeMb(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  return `${(safe / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 复用 assets/harness/format.js 真源格式化 24 小时制日期时间（YYYY-MM-DD HH:mm:ss），与基线 remote-access.js 口径一致。
 */
export function formatRemoteDateTime(timestampMs: number | null | undefined): string {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "—";
  }
  return formatDateTime(timestampMs, { includeSeconds: true, fallback: "—" });
}

export function formatRemoteTimeOnly(timestampMs: number | null | undefined): string {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "—";
  }
  return formatTimeOnly(timestampMs, { includeSeconds: true, fallback: "—" });
}

export function getZrokBadgeMeta(zrok: ZrokStatus | null | undefined, serviceReady: boolean): RemoteStatusBadgeMeta {
  switch (zrok?.state) {
    case "ready":
      return serviceReady
        ? { variant: "success", label: "可访问", title: "" }
        : { variant: "warning", label: "等待服务就绪", title: "公网已连通，等待 Codex 会话服务连接后即可读取会话。" };
    case "checking":
      return { variant: "warning", label: "正在检查", title: "" };
    case "downloading":
      return { variant: "warning", label: "正在下载", title: "" };
    case "starting":
      return { variant: "warning", label: "正在启动", title: "" };
    case "connecting":
      return { variant: "warning", label: "正在验证", title: "" };
    case "retry_wait":
      return { variant: "warning", label: "等待重试", title: "" };
    case "error":
      return { variant: "danger", label: "异常", title: zrok.error || "连接异常" };
    case "unbound":
      return { variant: "neutral", label: "未绑定", title: "" };
    case "name_required":
      return { variant: "neutral", label: "待设置名称", title: "" };
    case "missing":
      return { variant: "neutral", label: "未安装", title: "" };
    default:
      return { variant: "neutral", label: "已停止", title: "" };
  }
}

export function getFrpBadgeMeta(state: string | null | undefined): RemoteStatusBadgeMeta {
  switch (state) {
    case "ready":
      return { variant: "success", label: "可访问", title: "" };
    case "downloading":
      return { variant: "warning", label: "正在下载", title: "" };
    case "starting":
      return { variant: "warning", label: "正在启动", title: "" };
    case "error":
      return { variant: "danger", label: "异常", title: "FRP 连接异常" };
    default:
      return { variant: "neutral", label: "已停止", title: "" };
  }
}

export function getNgrokBadgeMeta(ngrok: NgrokStatus | null | undefined, ngrokEnabled: boolean, webEnabled: boolean): RemoteStatusBadgeMeta {
  if (!ngrokEnabled) {
    return { variant: "neutral", label: "已停用", title: "" };
  }
  if (!webEnabled) {
    return { variant: "neutral", label: "待网页启用", title: "远程会话网页启用后自动连接第二线路。" };
  }
  switch (ngrok?.state) {
    case "ready":
      return { variant: "success", label: "已连接", title: "" };
    case "starting":
      return { variant: "warning", label: "正在启动", title: "" };
    case "error":
      return { variant: "danger", label: "异常", title: ngrok.error || "ngrok 第二线路异常" };
    default:
      return { variant: "neutral", label: ngrok?.configured ? "已停止" : "待配置", title: "" };
  }
}

export function isRemoteAccessPollingFast(busy: boolean, status: RemoteAccessStatusResponse | null): boolean {
  const frpState = status?.primary?.frp?.state ?? "";
  const zrokState = status?.zrok?.state ?? "";
  return (
    busy ||
    Boolean(status?.primary?.switching) ||
    frpState === "starting" ||
    frpState === "downloading" ||
    zrokState === "checking" ||
    zrokState === "downloading" ||
    zrokState === "starting" ||
    zrokState === "connecting"
  );
}

/* ---------- 本机桌面客户端权限与 API 适配器 ---------- */

export class RemoteAccessPermissionError extends Error {
  readonly code = 403;
  readonly permissionDenied = true;

  constructor(message = REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE) {
    super(message);
    this.name = "RemoteAccessPermissionError";
  }
}

export function isRemoteAccessPermissionError(error: unknown): error is RemoteAccessPermissionError {
  if (error instanceof RemoteAccessPermissionError) return true;
  if (typeof error === "object" && error !== null) {
    const record = error as { permissionDenied?: unknown; code?: unknown };
    return record.permissionDenied === true || record.code === 403;
  }
  return false;
}

export function isLoopbackOriginHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  if (normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]") {
    return true;
  }
  const inspected = inspectBindHost(normalized);
  return inspected.valid && inspected.loopback;
}

export interface DesktopWorkspaceEnvLike {
  __ELVES_CLIENT__?: { open?: unknown } | null;
  window?: {
    __ELVES_CLIENT__?: { open?: unknown } | null;
    location?: { hostname?: string } | null;
  } | null;
  location?: { hostname?: string } | null;
}

/**
 * 检测当前是否运行在 Elves 本机桌面工作区环境：
 * 必须存在本机桌面桥对象（__ELVES_CLIENT__），且若存在页面 location，其主机名必须为本机回环地址，
 * 严禁远程网页、PWA 或 Android 端伪造入口或请求非本机端点。
 */
export function detectDesktopWorkspaceEnvironment(env: DesktopWorkspaceEnvLike = globalThis as unknown as DesktopWorkspaceEnvLike): boolean {
  const bridge = env?.__ELVES_CLIENT__ ?? env?.window?.__ELVES_CLIENT__ ?? null;
  if (!bridge || typeof bridge !== "object") {
    return false;
  }
  const hostname = env?.window?.location?.hostname ?? env?.location?.hostname ?? "";
  if (hostname && !isLoopbackOriginHost(hostname)) {
    return false;
  }
  return true;
}

/**
 * 构造受白名单约束的本机独占接口路径，拒绝任何非法动作名或跨源 URL。
 */
export function buildLocalRemoteAccessEndpoint(action: RemoteAccessApiAction): string {
  if (!ALLOWED_ACTION_SET.has(action)) {
    throw new Error(`不支持的远程会话本机操作：${String(action)}`);
  }
  return `${REMOTE_ACCESS_API_PREFIX}/${encodeURIComponent(action)}`;
}

export type RemoteAccessCommandFn = (action: RemoteAccessApiAction, payload?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

export interface RemoteAccessApiAdapter {
  /** 返回当前宿主是否为 Elves 本机工作区；返回 false 时页面必须渲染权限受阻态且不得发起请求。 */
  isDesktopClient: () => boolean;
  getCredentials: (signal?: AbortSignal) => Promise<RemoteAccessCredentialsResponse>;
  getStatus: (signal?: AbortSignal) => Promise<RemoteAccessStatusResponse>;
  saveSettings: (settings: RemoteAccessSettings, apply?: boolean, signal?: AbortSignal) => Promise<RemoteAccessStatusResponse>;
  generateKey: (signal?: AbortSignal) => Promise<RemoteAccessGenerateKeyResponse>;
  setKey: (key: string, signal?: AbortSignal) => Promise<RemoteAccessCredentialsResponse>;
  revokeDevice: (deviceId: string, signal?: AbortSignal) => Promise<RemoteAccessActionResult>;
  downloadZrok: (signal?: AbortSignal) => Promise<RemoteAccessStatusResponse>;
  registerZrok: (email: string, signal?: AbortSignal) => Promise<RemoteAccessActionResult>;
  startZrok: (payload: { token: string; fixedName: string }, signal?: AbortSignal) => Promise<RemoteAccessStatusResponse>;
  testZrok: (signal?: AbortSignal) => Promise<RemoteAccessActionResult>;
  saveFrp: (payload: { config: FrpConfig; token: string }, signal?: AbortSignal) => Promise<RemoteAccessActionResult>;
  testPrimaryRoute: (provider: PrimaryProvider, signal?: AbortSignal) => Promise<RemoteAccessPrimaryRouteResult>;
  applyPrimaryRoute: (provider: PrimaryProvider, signal?: AbortSignal) => Promise<RemoteAccessPrimaryRouteResult>;
  openFrpDirectory: (signal?: AbortSignal) => Promise<RemoteAccessActionResult>;
  saveNgrok: (token: string, signal?: AbortSignal) => Promise<RemoteAccessActionResult>;
}

export interface CreateRemoteAccessApiAdapterOptions {
  /** 显式覆盖本机客户端判定（默认通过 detectDesktopWorkspaceEnvironment 自动检测） */
  isDesktopClient?: () => boolean;
  /** 可注入自定义 fetch（默认使用 globalThis.fetch），仅允许访问同源 /api/desktop/remote-access/* */
  fetchImpl?: typeof fetch;
}

/**
 * 基于统一 command 执行函数构建完整 `RemoteAccessApiAdapter`（便于测试 Mock 与宿主桥接入）。
 */
export function createRemoteAccessApiAdapterFromCommand(
  command: RemoteAccessCommandFn,
  options: { isDesktopClient?: () => boolean } = {},
): RemoteAccessApiAdapter {
  const checkDesktop = options.isDesktopClient ?? (() => detectDesktopWorkspaceEnvironment());

  const runGuarded = async <T>(action: RemoteAccessApiAction, payload: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> => {
    if (!checkDesktop()) {
      throw new RemoteAccessPermissionError();
    }
    buildLocalRemoteAccessEndpoint(action);
    return (await command(action, payload, signal)) as T;
  };

  const revokeDevice = (deviceId: string, signal?: AbortSignal) => runGuarded<RemoteAccessActionResult>("revoke", { deviceId }, signal);

  return {
    isDesktopClient: checkDesktop,
    getCredentials: signal => runGuarded<RemoteAccessCredentialsResponse>("credentials", {}, signal),
    getStatus: signal => runGuarded<RemoteAccessStatusResponse>("status", {}, signal),
    saveSettings: (settings, apply = true, signal) => runGuarded<RemoteAccessStatusResponse>("saveSettings", { settings, apply }, signal),
    generateKey: signal => runGuarded<RemoteAccessGenerateKeyResponse>("generateKey", {}, signal),
    setKey: (key, signal) => runGuarded<RemoteAccessCredentialsResponse>("setKey", { key }, signal),
    revokeDevice,
    downloadZrok: signal => runGuarded<RemoteAccessStatusResponse>("downloadZrok", {}, signal),
    registerZrok: (email, signal) => runGuarded<RemoteAccessActionResult>("registerZrok", { email }, signal),
    startZrok: (payload, signal) => runGuarded<RemoteAccessStatusResponse>("startZrok", payload, signal),
    testZrok: signal => runGuarded<RemoteAccessActionResult>("testZrok", {}, signal),
    saveFrp: (payload, signal) => runGuarded<RemoteAccessActionResult>("saveFrp", payload, signal),
    testPrimaryRoute: (provider, signal) => runGuarded<RemoteAccessPrimaryRouteResult>("testPrimaryRoute", { provider }, signal),
    applyPrimaryRoute: (provider, signal) => runGuarded<RemoteAccessPrimaryRouteResult>("applyPrimaryRoute", { provider }, signal),
    openFrpDirectory: signal => runGuarded<RemoteAccessActionResult>("openFrpDirectory", {}, signal),
    saveNgrok: (token, signal) => runGuarded<RemoteAccessActionResult>("saveNgrok", { token }, signal),
  };
}

/**
 * 默认本机远程会话 API 适配器：
 * 仅向同源 `/api/desktop/remote-access/{action}` 发送 POST JSON，绝不访问远程非本机端点；
 * 非本机客户端或服务端返回 403 时抛出 `RemoteAccessPermissionError` 驱动页面进入受阻态。
 */
export function createDefaultRemoteAccessApiAdapter(options: CreateRemoteAccessApiAdapterOptions = {}): RemoteAccessApiAdapter {
  const checkDesktop = options.isDesktopClient ?? (() => detectDesktopWorkspaceEnvironment());
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  return createRemoteAccessApiAdapterFromCommand(
    async (action, payload = {}, signal) => {
      const endpoint = buildLocalRemoteAccessEndpoint(action);
      if (typeof fetchFn !== "function") {
        throw new Error("当前运行环境缺少 fetch 实现，无法访问本机远程会话接口。");
      }
      const response = await fetchFn(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal,
      });

      const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (response.status === 403) {
        const message = typeof parsed?.message === "string" && parsed.message ? parsed.message : REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE;
        throw new RemoteAccessPermissionError(message);
      }
      if (!response.ok) {
        const message = typeof parsed?.message === "string" && parsed.message ? parsed.message : `HTTP ${response.status}`;
        throw new Error(message);
      }
      return parsed ?? { status: "ok" };
    },
    { isDesktopClient: checkDesktop },
  );
}
