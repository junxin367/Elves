// 独立代理管理器三页视图：渠道管理（纯上游渠道池 + 四协议一键探测 + 聚合路由）、本地代理（运行状态与请求日志）、会话管理（本地 Codex 会话浏览与删除）。
import {
  ArrowLeft,
  CheckCircle2,
  Copy,
  Download,
  Edit3,
  Eye,
  EyeOff,
  Layers,
  Plus,
  Radar,
  RefreshCw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type {
  AggregateRelayMember,
  AggregateRelayProfile,
  AggregateRelayStrategy,
  DetectedProtocolEndpoint,
  RelayProfile,
  RelayProtocol,
} from "@/relay-types";
import { readProxyRequestCacheTtl, readProxyTokenUsage } from "@/proxy-token-usage";
import { formatProxyBody, readProxyResponseBody } from "@/proxy-response-body";
import {
  formatDateTime,
  formatDurationMs,
  formatExactTokenCount,
  formatTokenCount,
} from "@/lib/format";
import { JsonViewer } from "@/components/JsonViewer";
import { defaultRemoteAccessSettings, type RemoteAccessSettings } from "@/remote-access-types";
import {
  HarnessActionInput,
  HarnessButton,
  HarnessDateTimePicker,
  HarnessIconButton,
  HarnessInput,
  HarnessInputActionButton,
  HarnessSelect,
  confirmAction,
  type HarnessDateTimePreset,
  type HarnessSelectOption,
} from "@/components/harness";
import { Badge as UiBadge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";

export type Status = "ok" | "failed" | "not_implemented" | "not_checked" | string;

export type CommandResult<T> = T & {
  status: Status;
  message: string;
};

export type BackendSettings = {
  codexHomePath: string;
  relayProfilesEnabled: boolean;
  localProxyStartupEnabled: boolean;
  lanProxyEnabled: boolean;
  remoteAccess: RemoteAccessSettings;
  relayProfiles: RelayProfile[];
  activeRelayId: string;
  aggregateRelayProfiles: AggregateRelayProfile[];
  activeAggregateRelayId: string;
  cliWrapperEnabled: boolean;
  cliWrapperBaseUrl: string;
  cliWrapperApiKey: string;
  cliWrapperApiKeyEnv: string;
};

export type SettingsResult = CommandResult<{
  settings: BackendSettings;
  settingsPath: string;
  codexHome: string;
  proxyPort: number;
}>;

export type ProbeRelayProtocolsResult = CommandResult<{
  detectedProtocols: DetectedProtocolEndpoint[];
  detectedAtMs: number;
}>;

export type CcsProviderImport = {
  sourceId: string;
  name: string;
  baseUrl: string;
  apiKey: string;
};

export type CcsProvidersResult = CommandResult<{
  dbPath: string;
  providers: CcsProviderImport[];
}>;

export type LocalSession = {
  id: string;
  title: string;
  cwd: string;
  dbPath: string;
  archived: boolean;
  modelProvider?: string | null;
  updatedAtMs?: number | null;
};

export type LocalSessionsResult = CommandResult<{
  dbPath: string;
  dbPaths: string[];
  projectlessWorkspaceRoot: string;
  sessions: LocalSession[];
}>;

export type LocalProxyStatusResult = CommandResult<{
  enabled: boolean;
  startupEnabled: boolean;
  listening: boolean;
  host: string;
  port: number;
  lanListening: boolean;
  lanAddresses: string[];
  activeTargetType: "single" | "aggregate" | "none" | string;
  activeRelayId: string;
  activeRelayName: string;
  aggregateRelayName: string | null;
  upstreamBaseUrl: string;
  logPath: string;
  latestRequestAtMs: number | null;
  recentCount: number;
  settingsError?: string | null;
}>;

export type ProxyRequestOutcome = "succeeded" | "failed" | "incomplete";
export type ProxyRequestTransport = "http" | "ws";

export type ProxyRequestAttempt = {
  attempt: number;
  model: string;
  transport?: ProxyRequestTransport | null;
  upstreamResponseModel?: string | null;
  statusCode?: number | null;
  outcome?: ProxyRequestOutcome | null;
  errorCode?: string | null;
  error?: string | null;
};

export type LocalProxyLogEntry = {
  id: string;
  state?: "pending" | "completed";
  transport?: ProxyRequestTransport;
  timestampMs: number;
  method: string;
  path: string;
  remoteAddr?: string | null;
  model?: string | null;
  upstreamRequestModel?: string | null;
  upstreamResponseModel?: string | null;
  reasoningTokens?: number | null;
  outputTokens?: number | null;
  reasoningEffort?: string | null;
  reasoningSource?: string | null;
  compactionRequested?: boolean | null;
  serviceTier?: string | null;
  relayId?: string | null;
  relayName?: string | null;
  endpoint?: string | null;
  inboundProtocol?: string | null;
  outboundProtocol?: string | null;
  passthrough?: boolean | null;
  upstreamTransport?: string | null;
  fallbackCount?: number | null;
  responseProtocol?: string | null;
  statusCode?: number | null;
  upstreamStatusCode?: number | null;
  outcome?: ProxyRequestOutcome | null;
  errorCode?: string | null;
  upstreamAttempts?: ProxyRequestAttempt[];
  threadId?: string | null;
  turnId?: string | null;
  firstTokenMs?: number | null;
  durationMs?: number | null;
  stream: boolean;
  requestBytes: number;
  responseBytes?: number | null;
  responseCapturedBytes?: number | null;
  responseTruncated: boolean;
  error?: string | null;
};

export type LocalProxyLogDetail = LocalProxyLogEntry & {
  requestBody: string;
  responseBody: string;
};

export type LocalProxyLogsResult = CommandResult<{
  path: string;
  entries: LocalProxyLogEntry[];
  limit: number;
}>;

export type LocalProxyLogDetailResult = CommandResult<{
  path: string;
  entry: LocalProxyLogDetail | null;
}>;

export type Actions = {
  saveSettingsValue: (
    settings: BackendSettings,
    silent?: boolean,
    requireSuccess?: boolean,
    patch?: Partial<BackendSettings>,
  ) => Promise<void>;
  probeRelayProtocols: (
    profile: RelayProfile,
    model?: string,
  ) => Promise<ProbeRelayProtocolsResult | null>;
  refreshCcsProviders: (silent?: boolean) => Promise<CcsProvidersResult | null>;
  importCcsProviders: () => Promise<void>;
  refreshLocalSessions: () => Promise<LocalSessionsResult | null>;
  deleteLocalSession: (session: LocalSession) => Promise<void>;
  deleteLocalSessionsBatch: (sessions: LocalSession[]) => Promise<void>;
  refreshLocalProxyStatus: () => Promise<LocalProxyStatusResult | null>;
  refreshLocalProxyLogs: () => Promise<LocalProxyLogsResult | null>;
  loadLocalProxyLogDetail: (id: string) => Promise<void>;
  closeLocalProxyLogDetail: () => void;
  clearLocalProxyLogs: () => Promise<void>;
  showMessage: (title: string, message: string, status?: Status) => Promise<void>;
  copyLocalProxyRequest: (text?: string) => Promise<void>;
  copyLocalProxyResponse: (text?: string) => Promise<void>;
  copyLocalProxyAddress: (text: string) => Promise<void>;
};

export const defaultSettings: BackendSettings = {
  codexHomePath: "",
  relayProfilesEnabled: true,
  localProxyStartupEnabled: true,
  lanProxyEnabled: false,
  remoteAccess: defaultRemoteAccessSettings,
  relayProfiles: [],
  activeRelayId: "",
  aggregateRelayProfiles: [],
  activeAggregateRelayId: "",
  cliWrapperEnabled: false,
  cliWrapperBaseUrl: "",
  cliWrapperApiKey: "",
  cliWrapperApiKeyEnv: "CUSTOM_OPENAI_API_KEY",
};

export function normalizeSettings(input?: Partial<BackendSettings> | null): BackendSettings {
  const raw = input ?? {};
  const relayProfiles: RelayProfile[] = Array.isArray(raw.relayProfiles)
    ? raw.relayProfiles.map((item) => ({
        id: String(item.id ?? "").trim(),
        name: String(item.name ?? "").trim(),
        baseUrl: String(item.baseUrl ?? "").trim(),
        apiKey: String(item.apiKey ?? "").trim(),
        enabled: item.enabled !== false,
        weight: Math.max(1, Math.round(Number(item.weight) || 1)),
        userAgent: String(item.userAgent ?? "").trim(),
        detectedProtocols: Array.isArray(item.detectedProtocols) ? item.detectedProtocols : [],
        detectedAtMs: typeof item.detectedAtMs === "number" ? item.detectedAtMs : null,
      }))
    : [];
  const aggregateRelayProfiles: AggregateRelayProfile[] = Array.isArray(raw.aggregateRelayProfiles)
    ? raw.aggregateRelayProfiles.map((group) => ({
        id: String(group.id ?? "").trim(),
        name: String(group.name ?? "").trim(),
        strategy: normalizeStrategy(group.strategy),
        members: Array.isArray(group.members)
          ? group.members.map((m) => ({
              relayId: String(m.relayId ?? "").trim(),
              weight: Math.max(1, Math.round(Number(m.weight) || 1)),
            }))
          : [],
      }))
    : [];
  return {
    codexHomePath: String(raw.codexHomePath ?? ""),
    relayProfilesEnabled: raw.relayProfilesEnabled !== false,
    localProxyStartupEnabled: raw.localProxyStartupEnabled !== false,
    lanProxyEnabled: Boolean(raw.lanProxyEnabled),
    remoteAccess: raw.remoteAccess
      ? { ...defaultRemoteAccessSettings, ...raw.remoteAccess }
      : defaultRemoteAccessSettings,
    relayProfiles,
    activeRelayId: String(raw.activeRelayId ?? "").trim(),
    aggregateRelayProfiles,
    activeAggregateRelayId: String(raw.activeAggregateRelayId ?? "").trim(),
    cliWrapperEnabled: Boolean(raw.cliWrapperEnabled),
    cliWrapperBaseUrl: String(raw.cliWrapperBaseUrl ?? ""),
    cliWrapperApiKey: String(raw.cliWrapperApiKey ?? ""),
    cliWrapperApiKeyEnv: String(raw.cliWrapperApiKeyEnv ?? "CUSTOM_OPENAI_API_KEY") || "CUSTOM_OPENAI_API_KEY",
  };
}

function normalizeStrategy(value: unknown): AggregateRelayStrategy {
  if (
    value === "failover" ||
    value === "conversationRoundRobin" ||
    value === "requestRoundRobin" ||
    value === "weightedRoundRobin"
  ) {
    return value;
  }
  return "failover";
}

// ---------- 公共容器与小组件 ----------

function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <Card className={className}>{children}</Card>;
}

function CardHead({
  title,
  detail,
  actions,
}: {
  title: string;
  detail?: string;
  actions?: ReactNode;
}) {
  return (
    <CardHeader className="panel-head">
      <div className="panel-head-copy">
        <CardTitle>{title}</CardTitle>
        {detail ? <CardDescription>{detail}</CardDescription> : null}
      </div>
      {actions ? <div className="panel-head-actions">{actions}</div> : null}
    </CardHeader>
  );
}

function Toolbar({ children }: { children: ReactNode }) {
  return <div className="toolbar">{children}</div>;
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="metric-item">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function Badge({ status }: { status: "ok" | "archived" | string }) {
  const label = status === "archived" ? "已归档" : "活跃";
  return (
    <UiBadge variant={status === "archived" ? "secondary" : "default"}>
      {label}
    </UiBadge>
  );
}

// ---------- 渠道管理（纯上游渠道池 + 四协议探测 + 聚合路由） ----------

const PROTOCOL_ORDER: RelayProtocol[] = ["responses", "chatCompletions", "anthropic", "gemini"];

function protocolShortLabel(proto?: string | null): string {
  switch (proto) {
    case "responses":
      return "Responses";
    case "chatCompletions":
      return "Chat";
    case "anthropic":
      return "Anthropic";
    case "gemini":
      return "Gemini";
    default:
      return proto || "未知";
  }
}

function aggregateStrategyLabel(strategy: AggregateRelayStrategy): string {
  switch (strategy) {
    case "failover":
      return "故障转移";
    case "conversationRoundRobin":
      return "会话粘性轮询";
    case "requestRoundRobin":
      return "请求轮询";
    case "weightedRoundRobin":
      return "权重轮询";
  }
}

function aggregateStrategyHelp(strategy: AggregateRelayStrategy): string {
  switch (strategy) {
    case "failover":
      return "按成员顺序优先走第一个可用渠道，遇 5xx / 无渠道 / 模型缺失时自动切下一个。";
    case "conversationRoundRobin":
      return "同一会话（thread-id / prompt_cache_key）绑定到同一渠道，提升缓存命中与 WS 增量复用。";
    case "requestRoundRobin":
      return "每次新请求按顺序轮流分发到各启用成员。";
    case "weightedRoundRobin":
      return "按成员权重比例分配请求流量，权重越大承担请求越多。";
  }
}

function createEmptyRelayProfile(existing: RelayProfile[]): RelayProfile {
  const existingIds = new Set(existing.map((p) => p.id));
  let index = existing.length + 1;
  while (existingIds.has(`relay-${index}`)) index++;
  return {
    id: `relay-${index}`,
    name: `上游渠道 ${index}`,
    baseUrl: "",
    apiKey: "",
    enabled: true,
    weight: 1,
    userAgent: "",
    detectedProtocols: [],
    detectedAtMs: null,
  };
}

function createEmptyAggregateProfile(existing: AggregateRelayProfile[]): AggregateRelayProfile {
  const existingIds = new Set(existing.map((g) => g.id));
  let index = existing.length + 1;
  while (existingIds.has(`agg-${index}`)) index++;
  return {
    id: `agg-${index}`,
    name: `聚合路由 ${index}`,
    strategy: "failover",
    members: [],
  };
}

export function RelayScreen({
  settings,
  ccsProviders,
  form,
  onFormChange,
  actions,
}: {
  settings: SettingsResult | null;
  ccsProviders: CcsProvidersResult | null;
  form: BackendSettings;
  onFormChange: (value: BackendSettings) => void;
  actions: Actions;
}) {
  const [editingChannel, setEditingChannel] = useState<{ profile: RelayProfile; isNew: boolean } | null>(null);
  const [editingAggregate, setEditingAggregate] = useState<{ group: AggregateRelayProfile; isNew: boolean } | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);

  const proxyPort = settings?.proxyPort ?? 45221;
  const activeAggregate = form.activeAggregateRelayId
    ? form.aggregateRelayProfiles.find((g) => g.id === form.activeAggregateRelayId) ?? null
    : null;
  const activeSingle = !activeAggregate
    ? form.relayProfiles.find((p) => p.id === form.activeRelayId) ??
      form.relayProfiles.find((p) => p.enabled && p.baseUrl.trim()) ??
      null
    : null;

  const persistPatch = (patch: Partial<BackendSettings>, silent = false) => {
    const next = { ...form, ...patch };
    onFormChange(next);
    void actions.saveSettingsValue(next, silent, false, patch);
  };

  const activateSingle = (relayId: string) => {
    persistPatch({ activeRelayId: relayId, activeAggregateRelayId: "" });
  };

  const activateAggregate = (groupId: string) => {
    persistPatch({ activeAggregateRelayId: groupId });
  };

  const toggleChannelEnabled = (relayId: string, enabled: boolean) => {
    const nextProfiles = form.relayProfiles.map((p) => (p.id === relayId ? { ...p, enabled } : p));
    persistPatch({ relayProfiles: nextProfiles }, true);
  };

  const deleteChannel = async (profile: RelayProfile) => {
    if (
      !(await confirmAction(
        "删除上游渠道",
        `删除上游渠道「${profile.name || profile.id}」？引用该渠道的聚合组成员会同步移除。`,
        "删除渠道",
        true,
      ))
    ) {
      return;
    }
    const nextProfiles = form.relayProfiles.filter((p) => p.id !== profile.id);
    const nextAggregates = form.aggregateRelayProfiles.map((group) => ({
      ...group,
      members: group.members.filter((m) => m.relayId !== profile.id),
    }));
    const nextActiveRelayId =
      form.activeRelayId === profile.id
        ? nextProfiles.find((p) => p.enabled && p.baseUrl.trim())?.id ?? nextProfiles[0]?.id ?? ""
        : form.activeRelayId;
    persistPatch({
      relayProfiles: nextProfiles,
      aggregateRelayProfiles: nextAggregates,
      activeRelayId: nextActiveRelayId,
    });
  };

  const deleteAggregate = async (group: AggregateRelayProfile) => {
    if (
      !(await confirmAction(
        "删除聚合路由组",
        `删除聚合路由组「${group.name || group.id}」？成员渠道本身不会被删除。`,
        "删除路由组",
        true,
      ))
    ) {
      return;
    }
    const nextAggregates = form.aggregateRelayProfiles.filter((g) => g.id !== group.id);
    const nextActiveAggId = form.activeAggregateRelayId === group.id ? "" : form.activeAggregateRelayId;
    persistPatch({
      aggregateRelayProfiles: nextAggregates,
      activeAggregateRelayId: nextActiveAggId,
    });
  };

  const probeChannelAndSave = async (profile: RelayProfile) => {
    if (probingId) return;
    setProbingId(profile.id);
    try {
      const result = await actions.probeRelayProtocols(profile);
      if (result) {
        const nextProfiles = form.relayProfiles.map((item) =>
          item.id === profile.id
            ? {
                ...item,
                detectedProtocols: result.detectedProtocols,
                detectedAtMs: result.detectedAtMs,
              }
            : item,
        );
        persistPatch({ relayProfiles: nextProfiles }, true);
      }
    } finally {
      setProbingId(null);
    }
  };

  if (editingChannel) {
    return (
      <GatewayChannelEditor
        profile={editingChannel.profile}
        isNew={editingChannel.isNew}
        actions={actions}
        onCancel={() => setEditingChannel(null)}
        onSave={async (saved) => {
          const exists = form.relayProfiles.some((p) => p.id === saved.id);
          const nextProfiles = exists
            ? form.relayProfiles.map((p) => (p.id === saved.id ? saved : p))
            : [...form.relayProfiles, saved];
          const shouldAutoActivate =
            !form.activeAggregateRelayId && (!form.activeRelayId || form.relayProfiles.length === 0);
          const patch: Partial<BackendSettings> = {
            relayProfiles: nextProfiles,
            ...(shouldAutoActivate ? { activeRelayId: saved.id } : {}),
          };
          const next = { ...form, ...patch };
          onFormChange(next);
          await actions.saveSettingsValue(next, false, true, patch);
          setEditingChannel(null);
        }}
      />
    );
  }

  if (editingAggregate) {
    return (
      <AggregateGroupEditor
        group={editingAggregate.group}
        isNew={editingAggregate.isNew}
        channels={form.relayProfiles}
        onCancel={() => setEditingAggregate(null)}
        onSave={async (saved) => {
          const exists = form.aggregateRelayProfiles.some((g) => g.id === saved.id);
          const nextGroups = exists
            ? form.aggregateRelayProfiles.map((g) => (g.id === saved.id ? saved : g))
            : [...form.aggregateRelayProfiles, saved];
          const patch: Partial<BackendSettings> = { aggregateRelayProfiles: nextGroups };
          const next = { ...form, ...patch };
          onFormChange(next);
          await actions.saveSettingsValue(next, false, true, patch);
          setEditingAggregate(null);
        }}
      />
    );
  }

  const ccsCount = ccsProviders?.providers.length ?? 0;

  return (
    <>
      {/* 网关总览与本地入口端点卡片：纯代理定位，彻底解耦 CLI 配置文件。 */}
      <Panel>
        <CardHead
          title="多协议网关总览"
          detail="自动识别同协议直通与跨协议 IR 翻译（Responses / Chat / Anthropic / Gemini），出站 GPT 流式自动启用上游 WS 加速"
          actions={
            <>
              <label
                className="proxy-inline-toggle"
                data-tooltip="开启后，127.0.0.1:45221 按当前生效的上游渠道或聚合路由转发请求。"
              >
                <input
                  checked={form.relayProfilesEnabled}
                  onChange={(event) =>
                    persistPatch({ relayProfilesEnabled: event.currentTarget.checked })
                  }
                  type="checkbox"
                />
                <span>启用本地代理</span>
              </label>
              {ccsCount > 0 ? (
                <HarnessButton
                  onClick={() => void actions.importCcsProviders()}
                  size="sm"
                  variant="secondary"
                >
                  <Download aria-hidden="true" />
                  导入 cc-switch（{ccsCount}）
                </HarnessButton>
              ) : null}
            </>
          }
        />
        <CardContent>
          <div className="gateway-overview-grid">
            <div className="gateway-overview-cell">
              <span className="gateway-overview-label">当前生效路由</span>
              <strong className="gateway-overview-value">
                {activeAggregate
                  ? `聚合 · ${activeAggregate.name}`
                  : activeSingle
                    ? activeSingle.name
                    : "尚未配置上游渠道"}
              </strong>
              <small className="gateway-overview-sub">
                {activeAggregate
                  ? `${aggregateStrategyLabel(activeAggregate.strategy)} · ${activeAggregate.members.length} 个成员`
                  : activeSingle
                    ? activeSingle.baseUrl || "未填写 Base URL"
                    : "新建上游渠道并启用后即可开始转发"}
              </small>
            </div>
            <div className="gateway-overview-cell">
              <span className="gateway-overview-label">OpenAI / Codex 入口（HTTP + WS）</span>
              <div className="gateway-endpoint-row">
                <code>{`http://127.0.0.1:${proxyPort}/v1`}</code>
                <button
                  aria-label="复制 OpenAI 本地代理地址"
                  className="proxy-status-address-copy"
                  onClick={() =>
                    void actions.copyLocalProxyAddress(`http://127.0.0.1:${proxyPort}/v1`)
                  }
                  type="button"
                >
                  <Copy aria-hidden="true" />
                </button>
              </div>
              <small className="gateway-overview-sub">支持 /v1/responses（含 WebSocket）、/v1/chat/completions、/v1/models</small>
            </div>
            <div className="gateway-overview-cell">
              <span className="gateway-overview-label">Anthropic / Claude 入口</span>
              <div className="gateway-endpoint-row">
                <code>{`http://127.0.0.1:${proxyPort}`}</code>
                <button
                  aria-label="复制 Anthropic 本地代理地址"
                  className="proxy-status-address-copy"
                  onClick={() =>
                    void actions.copyLocalProxyAddress(`http://127.0.0.1:${proxyPort}`)
                  }
                  type="button"
                >
                  <Copy aria-hidden="true" />
                </button>
              </div>
              <small className="gateway-overview-sub">支持 /v1/messages 与 /v1/messages/count_tokens</small>
            </div>
          </div>
        </CardContent>
      </Panel>

      {/* 上游渠道池 */}
      <Panel>
        <CardHead
          title={`上游渠道池（${form.relayProfiles.length}）`}
          detail="只需填写 Base URL 与 API Key，无需逐模型维护协议列表；点击「探测协议」可一次检测四协议可用性"
          actions={
            <HarnessButton
              onClick={() =>
                setEditingChannel({
                  profile: createEmptyRelayProfile(form.relayProfiles),
                  isNew: true,
                })
              }
              size="sm"
              variant="primary"
            >
              <Plus aria-hidden="true" />
              新建上游渠道
            </HarnessButton>
          }
        />
        <CardContent>
          {form.relayProfiles.length === 0 ? (
            <div className="gateway-empty">
              <p>还没有配置任何上游 API 渠道。</p>
              <HarnessButton
                onClick={() =>
                  setEditingChannel({
                    profile: createEmptyRelayProfile(form.relayProfiles),
                    isNew: true,
                  })
                }
                variant="primary"
              >
                <Plus aria-hidden="true" />
                新建第一个上游渠道
              </HarnessButton>
            </div>
          ) : (
            <div className="gateway-card-list">
              {form.relayProfiles.map((profile) => {
                const isActive = !activeAggregate && activeSingle?.id === profile.id;
                const isProbing = probingId === profile.id;
                const endpointMap = new Map(
                  profile.detectedProtocols.map((item) => [item.protocol, item]),
                );
                return (
                  <div
                    className={`gateway-channel-card ${isActive ? "active" : ""} ${!profile.enabled ? "disabled" : ""}`}
                    key={profile.id}
                  >
                    <div className="gateway-channel-main">
                      <div className="gateway-channel-title-row">
                        <strong>{profile.name || profile.id}</strong>
                        {isActive ? (
                          <span className="gateway-pill active">当前生效</span>
                        ) : null}
                        {!profile.enabled ? (
                          <span className="gateway-pill muted">已停用</span>
                        ) : null}
                        <span className="gateway-pill subtle">权重 {profile.weight}</span>
                      </div>
                      <div className="gateway-channel-url" title={profile.baseUrl}>
                        {profile.baseUrl || "未填写 Base URL"}
                        {profile.apiKey ? " · 已配置 Key" : " · 无 Key"}
                      </div>
                      <div className="gateway-proto-strip" aria-label="协议探测状态">
                        {PROTOCOL_ORDER.map((proto) => {
                          const info = endpointMap.get(proto);
                          const stateClass = !info
                            ? "unknown"
                            : info.supported
                              ? "supported"
                              : "unsupported";
                          const tip = !info
                            ? `${protocolShortLabel(proto)}：尚未探测，运行时自动路由`
                            : info.supported
                              ? `${protocolShortLabel(proto)} 可用 · ${info.baseUrl}${typeof info.latencyMs === "number" ? ` · ${formatDurationMs(info.latencyMs)}` : ""}`
                              : `${protocolShortLabel(proto)} 不可用 · ${info.message || `HTTP ${info.statusCode ?? "?"}`}`;
                          return (
                            <span
                              className={`gateway-proto-badge ${stateClass}`}
                              data-tooltip={tip}
                              key={proto}
                            >
                              {protocolShortLabel(proto)}
                              {info?.supported && typeof info.latencyMs === "number" ? (
                                <small>{formatDurationMs(info.latencyMs)}</small>
                              ) : null}
                            </span>
                          );
                        })}
                        {profile.detectedAtMs ? (
                          <span className="gateway-proto-time">
                            探测于 {formatDateTime(profile.detectedAtMs, { includeYear: false, includeSeconds: false })}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="gateway-channel-actions">
                      <label className="gateway-switch-inline" data-tooltip="停用后不会参与单渠道转发或聚合路由">
                        <input
                          checked={profile.enabled}
                          onChange={(event) =>
                            toggleChannelEnabled(profile.id, event.currentTarget.checked)
                          }
                          type="checkbox"
                        />
                        <span>启用</span>
                      </label>
                      {!isActive ? (
                        <HarnessButton
                          disabled={!profile.enabled || !profile.baseUrl.trim()}
                          onClick={() => activateSingle(profile.id)}
                          size="sm"
                          variant="secondary"
                        >
                          <CheckCircle2 aria-hidden="true" />
                          设为生效
                        </HarnessButton>
                      ) : null}
                      <HarnessButton
                        busyLabel="正在探测协议"
                        disabled={Boolean(probingId && !isProbing) || !profile.baseUrl.trim()}
                        loading={isProbing}
                        onClick={() => void probeChannelAndSave(profile)}
                        size="sm"
                        variant="secondary"
                      >
                        <Radar aria-hidden="true" />
                        探测协议
                      </HarnessButton>
                      <HarnessButton
                        onClick={() => setEditingChannel({ profile: { ...profile }, isNew: false })}
                        size="sm"
                        variant="secondary"
                      >
                        <Edit3 aria-hidden="true" />
                        编辑
                      </HarnessButton>
                      <HarnessIconButton
                        aria-label={`删除渠道 ${profile.name}`}
                        onClick={() => void deleteChannel(profile)}
                        size="sm"
                        title="删除渠道"
                        variant="ghost"
                      >
                        <Trash2 aria-hidden="true" />
                      </HarnessIconButton>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Panel>

      {/* 聚合路由组 */}
      <Panel>
        <CardHead
          title={`聚合路由组（${form.aggregateRelayProfiles.length}）`}
          detail="将多个上游渠道组合为单一路由入口，支持故障转移、会话粘性、请求轮询与权重分配；429 限流原样透传不静默冷却"
          actions={
            <HarnessButton
              disabled={form.relayProfiles.length === 0}
              onClick={() =>
                setEditingAggregate({
                  group: createEmptyAggregateProfile(form.aggregateRelayProfiles),
                  isNew: true,
                })
              }
              size="sm"
              variant="secondary"
            >
              <Layers aria-hidden="true" />
              新建聚合路由
            </HarnessButton>
          }
        />
        <CardContent>
          {form.aggregateRelayProfiles.length === 0 ? (
            <div className="gateway-empty compact">
              <p>暂无聚合路由组。配置 2 个以上上游渠道后，可在此组合容灾或轮询策略。</p>
            </div>
          ) : (
            <div className="gateway-card-list">
              {form.aggregateRelayProfiles.map((group) => {
                const isActive = activeAggregate?.id === group.id;
                const memberDetails = group.members.map((m) => ({
                  ...m,
                  profile: form.relayProfiles.find((p) => p.id === m.relayId) ?? null,
                }));
                const usableCount = memberDetails.filter(
                  (m) => m.profile && m.profile.enabled && m.profile.baseUrl.trim(),
                ).length;
                return (
                  <div
                    className={`gateway-channel-card ${isActive ? "active" : ""}`}
                    key={group.id}
                  >
                    <div className="gateway-channel-main">
                      <div className="gateway-channel-title-row">
                        <strong>{group.name || group.id}</strong>
                        {isActive ? <span className="gateway-pill active">当前生效</span> : null}
                        <span className="gateway-pill subtle">
                          {aggregateStrategyLabel(group.strategy)}
                        </span>
                        <span className="gateway-pill muted">
                          可用 {usableCount} / {group.members.length}
                        </span>
                      </div>
                      <div className="gateway-member-chips">
                        {memberDetails.length === 0 ? (
                          <span className="gateway-overview-sub">尚未选择成员渠道</span>
                        ) : (
                          memberDetails.map((m, idx) => (
                            <span
                              className={`gateway-proto-badge ${m.profile?.enabled ? "supported" : "unsupported"}`}
                              key={`${m.relayId}-${idx}`}
                            >
                              {idx + 1}. {m.profile?.name || m.relayId}
                              {group.strategy === "weightedRoundRobin" ? (
                                <small>×{m.weight}</small>
                              ) : null}
                            </span>
                          ))
                        )}
                      </div>
                    </div>
                    <div className="gateway-channel-actions">
                      {!isActive ? (
                        <HarnessButton
                          disabled={usableCount === 0}
                          onClick={() => activateAggregate(group.id)}
                          size="sm"
                          variant="secondary"
                        >
                          <CheckCircle2 aria-hidden="true" />
                          设为生效
                        </HarnessButton>
                      ) : null}
                      <HarnessButton
                        onClick={() =>
                          setEditingAggregate({
                            group: { ...group, members: group.members.map((m) => ({ ...m })) },
                            isNew: false,
                          })
                        }
                        size="sm"
                        variant="secondary"
                      >
                        <Edit3 aria-hidden="true" />
                        编辑
                      </HarnessButton>
                      <HarnessIconButton
                        aria-label={`删除聚合路由 ${group.name}`}
                        onClick={() => void deleteAggregate(group)}
                        size="sm"
                        title="删除聚合路由"
                        variant="ghost"
                      >
                        <Trash2 aria-hidden="true" />
                      </HarnessIconButton>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Panel>
    </>
  );
}

function GatewayChannelEditor({
  profile: initial,
  isNew,
  actions,
  onCancel,
  onSave,
}: {
  profile: RelayProfile;
  isNew: boolean;
  actions: Actions;
  onCancel: () => void;
  onSave: (profile: RelayProfile) => Promise<void>;
}) {
  const [draft, setDraft] = useState<RelayProfile>(initial);
  const [showKey, setShowKey] = useState(false);
  const [testModel, setTestModel] = useState("");
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState("");

  const handleProbe = async () => {
    if (!draft.baseUrl.trim()) {
      setErrorText("请先填写上游 Base URL 再探测协议。");
      return;
    }
    setErrorText("");
    setProbing(true);
    try {
      const result = await actions.probeRelayProtocols(draft, testModel);
      if (result) {
        setDraft((prev) => ({
          ...prev,
          detectedProtocols: result.detectedProtocols,
          detectedAtMs: result.detectedAtMs,
        }));
      }
    } finally {
      setProbing(false);
    }
  };

  const handleSave = async () => {
    const name = draft.name.trim();
    const baseUrl = draft.baseUrl.trim();
    if (!name) {
      setErrorText("渠道名称不能为空。");
      return;
    }
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      setErrorText("上游 Base URL 必须以 http:// 或 https:// 开头。");
      return;
    }
    setErrorText("");
    setSaving(true);
    try {
      await onSave({
        ...draft,
        name,
        baseUrl,
        apiKey: draft.apiKey.trim(),
        userAgent: draft.userAgent.trim(),
        weight: Math.max(1, Math.round(Number(draft.weight) || 1)),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Panel>
      <CardHead
        title={isNew ? "新建上游渠道" : `编辑渠道 · ${initial.name || initial.id}`}
        detail="只保存连接凭据与协议探测结果，不修改本地 Codex / Claude 配置文件"
        actions={
          <HarnessButton onClick={onCancel} size="sm" variant="secondary">
            <ArrowLeft aria-hidden="true" />
            返回列表
          </HarnessButton>
        }
      />
      <CardContent>
        <div className="gateway-form-grid">
          <div className="gateway-field">
            <Label htmlFor="gw-channel-name">渠道名称 *</Label>
            <HarnessInput
              id="gw-channel-name"
              placeholder="例如：主中转 / OpenRouter / 自建网关"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
            />
          </div>
          <div className="gateway-field">
            <Label htmlFor="gw-channel-weight">默认权重</Label>
            <HarnessInput
              id="gw-channel-weight"
              inputMode="numeric"
              min={1}
              type="number"
              value={draft.weight}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  weight: Math.max(1, Number.parseInt(event.currentTarget.value, 10) || 1),
                })
              }
            />
          </div>
          <div className="gateway-field full">
            <Label htmlFor="gw-channel-url">上游 Base URL *</Label>
            <HarnessInput
              id="gw-channel-url"
              placeholder="https://api.example.com 或 https://api.example.com/v1"
              value={draft.baseUrl}
              onChange={(event) => {
                const nextUrl = event.currentTarget.value;
                // 修改 Base URL 后立即清空旧协议探测缓存，避免旧探测地址劫持流量。
                setDraft({
                  ...draft,
                  baseUrl: nextUrl,
                  detectedProtocols: nextUrl.trim() === draft.baseUrl.trim() ? draft.detectedProtocols : [],
                  detectedAtMs: nextUrl.trim() === draft.baseUrl.trim() ? draft.detectedAtMs : null,
                });
              }}
            />
            <small className="gateway-field-hint">
              自动按目标协议推导完整端点：OpenAI 自动补 /v1、Anthropic 自动去 /v1 拼 /v1/messages、Gemini 自动补 /v1beta。
            </small>
          </div>
          <div className="gateway-field full">
            <Label htmlFor="gw-channel-key">API Key</Label>
            <HarnessActionInput
              id="gw-channel-key"
              placeholder="sk-..."
              type={showKey ? "text" : "password"}
              value={draft.apiKey}
              onChange={(event) => setDraft({ ...draft, apiKey: event.currentTarget.value })}
              actions={
                <HarnessInputActionButton
                  aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                  aria-pressed={showKey}
                  onClick={() => setShowKey((v) => !v)}
                  title={showKey ? "隐藏 API Key" : "显示 API Key"}
                >
                  {showKey ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                </HarnessInputActionButton>
              }
            />
          </div>
          <div className="gateway-field">
            <Label htmlFor="gw-channel-ua">自定义 User-Agent（可选）</Label>
            <HarnessInput
              id="gw-channel-ua"
              placeholder="留空则沿用客户端默认 User-Agent"
              value={draft.userAgent}
              onChange={(event) => setDraft({ ...draft, userAgent: event.currentTarget.value })}
            />
          </div>
          <div className="gateway-field gateway-field-toggle">
            <Label>渠道状态</Label>
            <label className="proxy-inline-toggle">
              <input
                checked={draft.enabled}
                onChange={(event) => setDraft({ ...draft, enabled: event.currentTarget.checked })}
                type="checkbox"
              />
              <span>{draft.enabled ? "已启用（参与路由）" : "已停用（跳过转发）"}</span>
            </label>
          </div>
        </div>

        <div className="gateway-probe-section">
          <div className="gateway-probe-head">
            <div>
              <strong>四协议并发探测</strong>
              <p>并发检测 Responses、Chat Completions、Anthropic 与 Gemini 端点可用性并自动修正 /v1 路径。</p>
            </div>
            <div className="gateway-probe-controls">
              <HarnessInput
                aria-label="可选探测测试模型"
                className="gateway-probe-model-input"
                placeholder="测试模型（留空自动挑选）"
                value={testModel}
                width={200}
                onChange={(event) => setTestModel(event.currentTarget.value)}
              />
              <HarnessButton
                busyLabel="正在探测协议"
                disabled={!draft.baseUrl.trim()}
                loading={probing}
                onClick={() => void handleProbe()}
                variant="secondary"
              >
                <Radar aria-hidden="true" />
                探测协议
              </HarnessButton>
            </div>
          </div>
          {draft.detectedProtocols.length > 0 ? (
            <div className="gateway-probe-table">
              {draft.detectedProtocols.map((item) => (
                <div className="gateway-probe-row" key={item.protocol}>
                  <span className={`gateway-proto-badge ${item.supported ? "supported" : "unsupported"}`}>
                    {protocolShortLabel(item.protocol)}
                  </span>
                  <code className="gateway-probe-url" title={item.baseUrl}>
                    {item.baseUrl}
                  </code>
                  <span className="gateway-probe-latency">
                    {typeof item.latencyMs === "number" ? formatDurationMs(item.latencyMs) : "-"}
                  </span>
                  <span className="gateway-probe-msg" title={item.message}>
                    {item.message || (item.supported ? "可用" : "不可用")}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        {errorText ? (
          <p className="gateway-form-error" role="alert">
            {errorText}
          </p>
        ) : null}

        <div className="gateway-form-footer">
          <HarnessButton onClick={onCancel} variant="secondary">
            取消
          </HarnessButton>
          <HarnessButton busyLabel="正在保存渠道" loading={saving} onClick={() => void handleSave()} variant="primary">
            <Save aria-hidden="true" />
            保存渠道
          </HarnessButton>
        </div>
      </CardContent>
    </Panel>
  );
}

function AggregateGroupEditor({
  group: initial,
  isNew,
  channels,
  onCancel,
  onSave,
}: {
  group: AggregateRelayProfile;
  isNew: boolean;
  channels: RelayProfile[];
  onCancel: () => void;
  onSave: (group: AggregateRelayProfile) => Promise<void>;
}) {
  const [draft, setDraft] = useState<AggregateRelayProfile>(initial);
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState("");

  const toggleMember = (relayId: string, checked: boolean) => {
    setDraft((prev) => {
      if (checked) {
        if (prev.members.some((m) => m.relayId === relayId)) return prev;
        const ch = channels.find((c) => c.id === relayId);
        return {
          ...prev,
          members: [...prev.members, { relayId, weight: ch?.weight ?? 1 }],
        };
      }
      return {
        ...prev,
        members: prev.members.filter((m) => m.relayId !== relayId),
      };
    });
  };

  const updateMemberWeight = (relayId: string, weight: number) => {
    setDraft((prev) => ({
      ...prev,
      members: prev.members.map((m) =>
        m.relayId === relayId ? { ...m, weight: Math.max(1, weight) } : m,
      ),
    }));
  };

  const moveMember = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= draft.members.length) return;
    setDraft((prev) => {
      const next = [...prev.members];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return { ...prev, members: next };
    });
  };

  const handleSave = async () => {
    const name = draft.name.trim();
    if (!name) {
      setErrorText("聚合路由组名称不能为空。");
      return;
    }
    if (draft.members.length === 0) {
      setErrorText("请至少选择一个上游渠道作为成员。");
      return;
    }
    setErrorText("");
    setSaving(true);
    try {
      await onSave({ ...draft, name });
    } finally {
      setSaving(false);
    }
  };

  const strategyOptions = useMemo<Array<{ value: AggregateRelayStrategy; label: string }>>(
    () => [
      { value: "failover", label: "故障转移（Failover）" },
      { value: "conversationRoundRobin", label: "会话粘性轮询" },
      { value: "requestRoundRobin", label: "请求轮询" },
      { value: "weightedRoundRobin", label: "权重轮询" },
    ],
    [],
  );

  return (
    <Panel>
      <CardHead
        title={isNew ? "新建聚合路由组" : `编辑聚合路由 · ${initial.name || initial.id}`}
        detail="组合多个上游渠道，按选定策略进行分发与故障转移"
        actions={
          <HarnessButton onClick={onCancel} size="sm" variant="secondary">
            <ArrowLeft aria-hidden="true" />
            返回列表
          </HarnessButton>
        }
      />
      <CardContent>
        <div className="gateway-form-grid">
          <div className="gateway-field">
            <Label htmlFor="gw-agg-name">路由组名称 *</Label>
            <HarnessInput
              id="gw-agg-name"
              placeholder="例如：主力容灾池 / 均衡分发组"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
            />
          </div>
          <div className="gateway-field">
            <span className="text-sm font-medium leading-none">调度策略</span>
            <HarnessSelect<AggregateRelayStrategy>
              id="gw-agg-strategy"
              ariaLabel="选择聚合调度策略"
              options={strategyOptions}
              value={draft.strategy}
              onChange={(strategy) => setDraft({ ...draft, strategy })}
            />
            <small className="gateway-field-hint">{aggregateStrategyHelp(draft.strategy)}</small>
          </div>
        </div>

        <div className="gateway-probe-section">
          <div className="gateway-probe-head">
            <div>
              <strong>选择成员渠道（{draft.members.length} 个已选）</strong>
              <p>故障转移模式下按下方已选顺序依次尝试；勾选或调整顺序后保存即生效。</p>
            </div>
          </div>
          <div className="gateway-member-selector">
            {channels.map((ch) => {
              const memberIdx = draft.members.findIndex((m) => m.relayId === ch.id);
              const member: AggregateRelayMember | null =
                memberIdx >= 0 ? draft.members[memberIdx] : null;
              return (
                <div className="gateway-member-row" key={ch.id}>
                  <label className="gateway-member-check">
                    <input
                      checked={Boolean(member)}
                      onChange={(event) => toggleMember(ch.id, event.currentTarget.checked)}
                      type="checkbox"
                    />
                    <span className="gateway-member-info">
                      <strong>{ch.name || ch.id}</strong>
                      <small>{ch.baseUrl || "未配置地址"}{!ch.enabled ? "（已停用）" : ""}</small>
                    </span>
                  </label>
                  {member ? (
                    <div className="gateway-member-controls">
                      {draft.strategy === "weightedRoundRobin" ? (
                        <label className="gateway-weight-inline">
                          <span>权重</span>
                          <HarnessInput
                            aria-label={`${ch.name || ch.id} 权重`}
                            compact
                            min={1}
                            size="sm"
                            type="number"
                            value={member.weight}
                            width={68}
                            onChange={(event) =>
                              updateMemberWeight(
                                ch.id,
                                Number.parseInt(event.currentTarget.value, 10) || 1,
                              )
                            }
                          />
                        </label>
                      ) : null}
                      <HarnessButton
                        disabled={memberIdx <= 0}
                        onClick={() => moveMember(memberIdx, -1)}
                        size="sm"
                        variant="secondary"
                      >
                        上移
                      </HarnessButton>
                      <HarnessButton
                        disabled={memberIdx >= draft.members.length - 1}
                        onClick={() => moveMember(memberIdx, 1)}
                        size="sm"
                        variant="secondary"
                      >
                        下移
                      </HarnessButton>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>

        {errorText ? (
          <p className="gateway-form-error" role="alert">
            {errorText}
          </p>
        ) : null}

        <div className="gateway-form-footer">
          <HarnessButton onClick={onCancel} variant="secondary">
            取消
          </HarnessButton>
          <HarnessButton busyLabel="正在保存聚合路由" loading={saving} onClick={() => void handleSave()} variant="primary">
            <Save aria-hidden="true" />
            保存聚合路由
          </HarnessButton>
        </div>
      </CardContent>
    </Panel>
  );
}

// ---------- 本地代理（状态与请求日志） ----------

const LOCAL_PROXY_LOG_PAGE_SIZE = 20;

export function LocalProxyScreen({
  status,
  logs,
  logsError,
  detail,
  selectedId,
  loadingDetailId,
  form,
  onFormChange,
  actions,
}: {
  status: LocalProxyStatusResult | null;
  logs: LocalProxyLogsResult | null;
  logsError: string | null;
  detail: LocalProxyLogDetailResult | null;
  selectedId: string | null;
  loadingDetailId: string | null;
  form: BackendSettings;
  onFormChange: (value: BackendSettings) => void;
  actions: Actions;
}) {
  const selectedEntry = detail?.entry && detail.entry.id === selectedId ? detail.entry : null;
  const entries = logs?.entries ?? [];
  const [page, setPage] = useState(1);
  const [modelFilter, setModelFilter] = useState("");
  const [logFilter, setLogFilter] = useState<"high" | "">("");

  const modelOptions = useMemo(
    () =>
      Array.from(new Set(entries.map(proxyLogDisplayModel).filter((m): m is string => Boolean(m))))
        .sort((a, b) => a.localeCompare(b)),
    [entries],
  );
  const modelFilteredEntries = useMemo(
    () => entries.filter((entry) => (!modelFilter || proxyLogDisplayModel(entry) === modelFilter)),
    [entries, modelFilter],
  );
  const requestRatio = useMemo(
    () => calculateRequestRatio(modelFilteredEntries),
    [modelFilteredEntries],
  );
  const modelSpeeds = useMemo(() => calculateProxyModelSpeeds(entries), [entries]);
  const filteredEntries = useMemo(
    () =>
      modelFilteredEntries.filter(
        (entry) => !(logFilter === "high" && classifyHighReasoningRequest(entry) !== "high"),
      ),
    [modelFilteredEntries, logFilter],
  );
  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / LOCAL_PROXY_LOG_PAGE_SIZE));
  const lanListening = status?.listening === true && status.lanListening === true;
  const lanAddress = lanListening ? (status?.lanAddresses?.[0]?.trim() ?? "") : "";
  const lanProxyBaseUrl = lanAddress && status ? `http://${lanAddress}:${status.port}/v1` : "";
  const lanPendingText = !status
    ? "正在读取状态"
    : !status.listening
      ? status.startupEnabled
        ? "启动后生效"
        : "开启随 Elves 启动后生效"
      : !status.lanListening
        ? "等待代理同步或重启"
        : "未检测到局域网 IPv4";

  const toggleProxyOption = (patch: Partial<BackendSettings>) => {
    const next = { ...form, ...patch };
    onFormChange(next);
    void actions.saveSettingsValue(next, false, false, patch);
  };

  const visibleEntries = useMemo(
    () => filteredEntries.slice((page - 1) * LOCAL_PROXY_LOG_PAGE_SIZE, page * LOCAL_PROXY_LOG_PAGE_SIZE),
    [filteredEntries, page],
  );

  useEffect(() => {
    setPage(1);
  }, [modelFilter, logFilter]);

  useEffect(() => {
    setPage((current) => Math.min(Math.max(current, 1), totalPages));
  }, [totalPages]);

  useEffect(() => {
    if (modelFilter && !modelOptions.includes(modelFilter)) setModelFilter("");
  }, [modelFilter, modelOptions]);

  const modelSelectOptions = useMemo<HarnessSelectOption[]>(
    () => [
      { value: "", label: "全部模型" },
      ...modelOptions.map((model) => ({ value: model, label: model })),
    ],
    [modelOptions],
  );

  return (
    <>
      <Panel>
        <CardHead
          title="本地代理状态"
          detail="当前监听端口、路由目标与最近代理活动"
          actions={
            <>
              <label
                className="proxy-inline-toggle"
                data-tooltip="开启后，Elves 启动时会同步拉起独立本地代理进程。"
              >
                <input
                  checked={form.localProxyStartupEnabled}
                  onChange={(event) =>
                    toggleProxyOption({ localProxyStartupEnabled: event.currentTarget.checked })
                  }
                  type="checkbox"
                />
                <span>随 Elves 启动</span>
              </label>
              <label
                className="proxy-inline-toggle"
                data-tooltip="开启后允许同局域网设备访问模型代理端点（Responses / Chat / Anthropic / Models）。"
              >
                <input
                  checked={form.lanProxyEnabled}
                  onChange={(event) =>
                    toggleProxyOption({ lanProxyEnabled: event.currentTarget.checked })
                  }
                  type="checkbox"
                />
                <span>局域网代理</span>
              </label>
              <HarnessButton
                onClick={() => {
                  void Promise.all([
                    actions.refreshLocalProxyStatus(),
                    actions.refreshLocalProxyLogs(),
                  ]);
                }}
                size="sm"
                variant="primary"
              >
                <RefreshCw aria-hidden="true" />
                刷新
              </HarnessButton>
            </>
          }
        />
        <CardContent>
          <div className="proxy-status-strip">
            <div className={`proxy-status-cell proxy-status-state ${localProxyState(status)}`}>
              <span className="proxy-status-dot" />
              <div className="proxy-status-state-content">
                <strong>{localProxyStateLabel(status)}</strong>
                <div className="proxy-status-address-list">
                  <div className="proxy-status-address-row">
                    <span className="proxy-status-address-label">本机</span>
                    <code className="proxy-status-address-value">
                      {status ? `${status.host}:${status.port}` : "尚未读取监听地址"}
                    </code>
                  </div>
                  {form.lanProxyEnabled ? (
                    lanProxyBaseUrl ? (
                      <div className="proxy-status-address-row lan">
                        <span className="proxy-status-address-label">局域网</span>
                        <code className="proxy-status-address-value">
                          {lanAddress}:{status?.port}
                        </code>
                        <button
                          aria-label="复制局域网代理地址"
                          className="proxy-status-address-copy"
                          data-tooltip={`复制 ${lanProxyBaseUrl}`}
                          onClick={() => void actions.copyLocalProxyAddress(lanProxyBaseUrl)}
                          type="button"
                        >
                          <Copy aria-hidden="true" />
                        </button>
                      </div>
                    ) : (
                      <div className="proxy-status-address-row lan pending">
                        <span className="proxy-status-address-label">局域网</span>
                        <span className="proxy-status-address-value">{lanPendingText}</span>
                      </div>
                    )
                  ) : null}
                  {status && (status.settingsError || (status.enabled && !status.listening)) && status.message ? (
                    <small className="proxy-status-reason" title={status.message}>
                      {status.message}
                    </small>
                  ) : null}
                </div>
              </div>
            </div>
            <div className="proxy-status-cell">
              <span>当前路由</span>
              <strong>{status?.activeRelayName ?? "未读取"}</strong>
            </div>
            <div className="proxy-status-cell">
              <span>最近记录</span>
              <strong>{status?.latestRequestAtMs ? formatTime(status.latestRequestAtMs) : "暂无"}</strong>
            </div>
          </div>
        </CardContent>
      </Panel>

      <section className="proxy-speed-section" aria-labelledby="proxy-speed-title">
        <h3 id="proxy-speed-title">模型速率</h3>
        <div className="proxy-speed-grid" aria-label="本地请求模型速率">
          {modelSpeeds.map((speed, index) => (
            <div className="proxy-speed-model" key={speed?.model ?? `empty-${index}`}>
              {speed ? (
                <>
                  <strong className="proxy-speed-name" title={speed.model}>{speed.model}</strong>
                  <div className="proxy-speed-values">
                    <div>
                      <span data-tooltip="最近一条有输出 token 和耗时的成功请求">最近有效请求</span>
                      <strong>{formatProxyTokenRate(speed.latestRate)} <small>tok/s</small></strong>
                    </div>
                    <div>
                      <span data-tooltip="当前日志范围内的输出 token 总数除以请求总耗时">平均速率</span>
                      <strong>{formatProxyTokenRate(speed.averageRate)} <small>tok/s</small></strong>
                    </div>
                  </div>
                </>
              ) : (
                <span className="proxy-speed-placeholder">{index === 0 ? "暂无请求模型" : ""}</span>
              )}
            </div>
          ))}
        </div>
      </section>

      <Panel>
        <CardHead
          title={`请求日志（${filteredEntries.length}）`}
          detail={logs?.path ?? "记录命中渠道、协议流向、上游传输方式与完整请求/返回正文"}
          actions={
            <div className="proxy-log-filters" aria-label="请求日志筛选">
              <HarnessSelect
                id="proxy-log-model-filter"
                ariaLabel="按模型筛选"
                className="proxy-log-filter-select"
                modelMenu
                options={modelSelectOptions}
                searchLabel="搜索日志模型"
                searchMode="auto"
                searchPlaceholder="搜索模型名称…"
                size="sm"
                value={modelFilter}
                onChange={(next) => setModelFilter(next)}
              />
              <div aria-label="请求高推理比例" className="proxy-iq-ratio">
                <button
                  aria-pressed={logFilter === "high"}
                  className={`proxy-iq-ratio-item high ${logFilter === "high" ? "active" : ""}`}
                  onClick={() => setLogFilter((current) => (current === "high" ? "" : "high"))}
                  type="button"
                >
                  高 <strong>{requestRatio.highPercent}%</strong>
                </button>
              </div>
            </div>
          }
        />
        <CardContent>
          {logsError ? (
            <div className="mb-3 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm" role="alert">
              <p>{logs ? "刷新失败，当前显示上次成功读取的数据。" : "日志读取失败，请重试。"}</p>
              <p className="mt-1 break-words text-muted-foreground">{logsError}</p>
            </div>
          ) : null}
          <div className="proxy-log-table">
            {filteredEntries.length ? (
              <>
                <div className="proxy-log-row proxy-log-head">
                  <span>模型与路由</span>
                  <span>时间</span>
                  <span>推理</span>
                  <span>状态</span>
                  <span className="proxy-log-latency">
                    <span>首字</span>
                    <span>|</span>
                    <span>耗时</span>
                  </span>
                  <span>操作</span>
                </div>
                {visibleEntries.map((entry) => (
                  <div
                    className={`proxy-log-row ${selectedId === entry.id ? "active" : ""}`}
                    key={entry.id}
                  >
                    <span className="proxy-log-main">
                      <strong className="proxy-log-model-title">
                        <span>{proxyLogDisplayModel(entry) || "未知模型"}</span>
                        {upstreamResponseModelMismatch(entry) ? (
                          <span
                            className="proxy-upstream-model-mismatch"
                            title={`上游响应模型：${entry.upstreamResponseModel}`}
                          >
                            （实际：{entry.upstreamResponseModel}）
                          </span>
                        ) : null}
                        <span className={`gateway-transport-tag ${entry.upstreamTransport || "http"}`}>
                          {formatUpstreamTransportLabel(entry)}
                        </span>
                        {typeof entry.fallbackCount === "number" && entry.fallbackCount > 0 ? (
                          <span className="gateway-fallback-tag">
                            切换 {entry.fallbackCount} 次
                          </span>
                        ) : null}
                      </strong>
                      <small>{formatGatewayRouteSummary(entry)}</small>
                    </span>
                    <span className="proxy-log-time">{formatRequestLogListTime(entry.timestampMs)}</span>
                    <span className="proxy-log-reasoning">
                      <strong>{entry.reasoningEffort || "无推理"}</strong>
                      <small className="proxy-log-reasoning-tokens">
                        <span>
                          Reason Tok{" "}
                          <span
                            className={`proxy-reasoning-token ${reasoningTokenTone(entry.reasoningTokens)}`}
                            title={
                              typeof entry.reasoningTokens === "number"
                                ? `${formatExactTokenCount(entry.reasoningTokens)} Token`
                                : undefined
                            }
                          >
                            {formatReasoningTokens(entry.reasoningTokens)}
                          </span>
                        </span>
                      </small>
                    </span>
                    <span className="proxy-log-status" title={entry.error || entry.errorCode || undefined}>
                      <strong className={localProxyStatusCodeClass(entry)}>
                        {formatLocalProxyStatusCode(entry)}
                      </strong>
                      {localProxyFailureReason(entry) ? (
                        <small>{localProxyFailureReason(entry)}</small>
                      ) : null}
                    </span>
                    <span
                      className="proxy-log-duration proxy-log-latency"
                      data-tooltip={formatRequestLatencyTitle(entry)}
                    >
                      <span className={isSlowRequestDuration(entry.firstTokenMs) ? "slow" : undefined}>
                        {formatOptionalRequestDurationMs(entry.firstTokenMs)}
                      </span>
                      <span>|</span>
                      <span className={isSlowRequestDuration(entry.durationMs) ? "slow" : undefined}>
                        {formatOptionalRequestDurationMs(entry.durationMs)}
                      </span>
                    </span>
                    <HarnessButton
                      busyLabel="正在读取日志详情"
                      loading={loadingDetailId === entry.id}
                      size="sm"
                      variant={selectedId === entry.id ? "primary" : "secondary"}
                      onClick={() => void actions.loadLocalProxyLogDetail(entry.id)}
                    >
                      查看
                    </HarnessButton>
                  </div>
                ))}
              </>
            ) : (
              <div className="empty">
                {entries.length
                  ? "没有符合筛选条件的请求日志。"
                  : logsError
                    ? "日志暂时不可用，请刷新重试。"
                    : "暂无代理请求日志。启用本地代理并指向 127.0.0.1:45221 后，请求会记录在这里。"}
              </div>
            )}
          </div>
          <div className="proxy-log-footer">
            <div className="proxy-log-pagination" aria-label="请求日志分页">
              <HarnessButton disabled={page <= 1} onClick={() => setPage(1)} size="sm" variant="secondary">
                首页
              </HarnessButton>
              <HarnessButton
                disabled={page <= 1}
                onClick={() => setPage((c) => Math.max(1, c - 1))}
                size="sm"
                variant="secondary"
              >
                上一页
              </HarnessButton>
              <span>{`第 ${page} / ${totalPages} 页`}</span>
              <HarnessButton
                disabled={page >= totalPages}
                onClick={() => setPage((c) => Math.min(totalPages, c + 1))}
                size="sm"
                variant="secondary"
              >
                下一页
              </HarnessButton>
            </div>
            <Toolbar>
              <HarnessButton onClick={() => void actions.refreshLocalProxyLogs()} variant="primary">
                <RefreshCw aria-hidden="true" />
                刷新日志
              </HarnessButton>
              <HarnessButton variant="secondary" onClick={() => void actions.clearLocalProxyLogs()}>
                <Trash2 aria-hidden="true" />
                清空日志
              </HarnessButton>
            </Toolbar>
          </div>
        </CardContent>
      </Panel>

      {selectedEntry ? (
        <LocalProxyLogDetailDialog
          entry={selectedEntry}
          onClose={actions.closeLocalProxyLogDetail}
          onCopyRequest={actions.copyLocalProxyRequest}
          onCopyResponse={actions.copyLocalProxyResponse}
        />
      ) : null}
    </>
  );
}

export function LocalProxyLogDetailDialog({
  entry,
  onClose,
  onCopyRequest,
  onCopyResponse,
}: {
  entry: LocalProxyLogDetail;
  onClose: () => void;
  onCopyRequest: (text?: string) => Promise<void>;
  onCopyResponse: (text?: string) => Promise<void>;
}) {
  const [responseFormat, setResponseFormat] = useState<"summary" | "raw">("summary");
  useEffect(() => {
    setResponseFormat("summary");
  }, [entry.id]);

  const formattedRequestViewBody = formatProxyBody(entry.requestBody);
  const responseBodyView = useMemo(
    () => readProxyResponseBody(entry.responseBody),
    [entry.responseBody],
  );
  const formattedResponseViewBody = responseBodyView.formatted;
  const displayedResponseBody = responseBodyView.summary
    ? responseFormat === "raw"
      ? entry.responseBody
      : responseBodyView.summary
    : formattedResponseViewBody;

  const tokenUsage = useMemo(
    () => readProxyTokenUsage(formattedResponseViewBody),
    [formattedResponseViewBody],
  );
  const requestCacheTtl = useMemo(
    () => readProxyRequestCacheTtl(formattedRequestViewBody),
    [formattedRequestViewBody],
  );
  const cacheTtl = tokenUsage.cacheTtl ?? requestCacheTtl;
  const cacheTtlText = cacheTtl
    ? { "5m": "5 分钟", "1h": "1 小时", mixed: "5 分钟 + 1 小时" }[cacheTtl]
    : "未知";

  const tokenMetrics = [
    { label: "输入", value: tokenUsage.input, hint: "包含缓存命中和缓存写入的输入总量" },
    { label: "输出", value: tokenUsage.output, hint: "响应报告的输出总量，推理 Token 不重复相加" },
    { label: "总计", value: tokenUsage.total, hint: "优先使用响应总量；未提供时由输入与输出相加" },
    { label: "缓存命中", value: tokenUsage.cached, hint: "从缓存读取的输入 Token，已包含在输入总量中" },
    { label: "缓存写入", value: tokenUsage.cacheWrite, hint: "写入缓存的输入 Token，已包含在输入总量中" },
    { label: "推理", value: tokenUsage.reasoning, hint: "响应 usage 报告的推理用量" },
  ];

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return createPortal(
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="proxy-log-detail-title"
      onClick={onClose}
    >
      <div
        className="modal-card proxy-log-detail-modal"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-head proxy-log-detail-head">
          <div className="proxy-detail-title-block">
            <div className="proxy-detail-title-row">
              <h2 id="proxy-log-detail-title">请求详情</h2>
              <span className={localProxyStatusCodeClass(entry)}>
                {formatLocalProxyStatusCode(entry)}
              </span>
              <span className="proxy-detail-endpoint" data-tooltip={entry.endpoint || entry.path}>
                {entry.endpoint || entry.path}
              </span>
            </div>
          </div>
          <HarnessIconButton onClick={onClose} size="sm" title="关闭请求详情" variant="ghost">
            <X aria-hidden="true" />
          </HarnessIconButton>
        </div>
        <div className="proxy-detail-summary">
          <div className="proxy-detail-head">
            <div>
              <strong className="proxy-detail-model-title">
                {proxyLogDisplayModel(entry) || "未知模型"}
                {upstreamResponseModelMismatch(entry) ? (
                  <span className="proxy-upstream-model-mismatch">
                    （实际响应模型：{entry.upstreamResponseModel}）
                  </span>
                ) : null}
              </strong>
              <span>{`${formatTime(entry.timestampMs)} · ${formatGatewayRouteSummary(entry)}`}</span>
            </div>
          </div>
          <div className="proxy-detail-meta">
            <span>请求 {formatBytes(entry.requestBytes)}</span>
            <span>返回 {formatOptionalBytes(entry.responseBytes)}</span>
            <span>{entry.stream ? "流式" : "非流式"}</span>
            {isClaudeModel(entry.upstreamRequestModel || entry.upstreamResponseModel || proxyLogDisplayModel(entry)) ? (
              <span>缓存 {cacheTtlText}</span>
            ) : null}
            {entry.responseTruncated ? <span>返回内容已截断</span> : null}
          </div>
          <div className="proxy-detail-audit" aria-label="网关路由审计">
            <span>命中渠道：{entry.relayName || entry.relayId || "未记录"}</span>
            <span>入站协议：{protocolShortLabel(entry.inboundProtocol)}</span>
            <span>出站协议：{protocolShortLabel(entry.outboundProtocol || entry.responseProtocol)}</span>
            <span>
              模式：
              {entry.passthrough === true
                ? "同协议直通透传"
                : entry.passthrough === false
                  ? "跨协议自动翻译"
                  : "未记录"}
            </span>
            <span>上游传输：{formatUpstreamTransportLabel(entry)}</span>
            <span>协议/渠道回退：{entry.fallbackCount ?? 0} 次</span>
            <span>入站传输：{entry.transport === "ws" ? "WebSocket" : "HTTP"}</span>
            <span>响应码：{entry.statusCode ?? "未记录"}</span>
            {localProxyFailureReason(entry) ? (
              <span className="proxy-detail-failure" title={entry.error || undefined}>
                原因：{localProxyFailureReason(entry)}
                {entry.errorCode ? `（${entry.errorCode}）` : ""}
              </span>
            ) : null}
          </div>
        </div>
        <section className="proxy-detail-usage" aria-label="Token 用量">
          <strong title="当前返回的 Token 用量">Token</strong>
          <dl className="proxy-detail-usage-list">
            {tokenMetrics.map(({ label, value, hint }) => (
              <div className="proxy-detail-usage-item" key={label} title={hint}>
                <dt>{label}</dt>
                <dd
                  data-missing={value === null || undefined}
                  title={value === null ? undefined : `${formatExactTokenCount(value)} Token`}
                >
                  {value === null ? "未提供" : formatTokenCount(value)}
                </dd>
                {label === "缓存命中" && tokenUsage.cacheHitRate !== null ? (
                  <small title="缓存命中率：缓存读取 Token ÷ 输入 Token">
                    （{(tokenUsage.cacheHitRate * 100).toFixed(2)}%）
                  </small>
                ) : null}
              </div>
            ))}
          </dl>
        </section>
        <div className="proxy-log-detail">
          <div className="proxy-detail-grid">
            <div className="proxy-detail-pane">
              <div className="proxy-detail-pane-head">
                <span>完整请求</span>
                <HarnessButton
                  aria-label="复制请求"
                  className="proxy-detail-copy-button"
                  size="sm"
                  variant="secondary"
                  onClick={() => void onCopyRequest(formattedRequestViewBody)}
                >
                  <Copy aria-hidden="true" />
                  复制
                </HarnessButton>
              </div>
              <JsonViewer text={formattedRequestViewBody} label="请求 JSON 查看器" onCopy={onCopyRequest} />
            </div>
            <div className="proxy-detail-pane">
              <div className="proxy-detail-pane-head">
                <span>完整返回</span>
                {responseBodyView.summary ? (
                  <span className="proxy-detail-response-tabs" role="group" aria-label="返回展示方式">
                    <HarnessButton
                      aria-pressed={responseFormat === "summary"}
                      className={`proxy-detail-copy-button proxy-detail-view-button ${responseFormat === "summary" ? "active" : ""}`}
                      onClick={() => setResponseFormat("summary")}
                      size="sm"
                      variant={responseFormat === "summary" ? "primary" : "secondary"}
                    >
                      汇总
                    </HarnessButton>
                    <HarnessButton
                      aria-pressed={responseFormat === "raw"}
                      className={`proxy-detail-copy-button proxy-detail-view-button ${responseFormat === "raw" ? "active" : ""}`}
                      onClick={() => setResponseFormat("raw")}
                      size="sm"
                      variant={responseFormat === "raw" ? "primary" : "secondary"}
                    >
                      原始事件
                    </HarnessButton>
                  </span>
                ) : null}
                <HarnessButton
                  aria-label="复制返回"
                  className="proxy-detail-copy-button"
                  size="sm"
                  variant="secondary"
                  onClick={() => void onCopyResponse(displayedResponseBody)}
                >
                  <Copy aria-hidden="true" />
                  复制
                </HarnessButton>
              </div>
              <JsonViewer text={displayedResponseBody} label="返回 JSON 查看器" onCopy={onCopyResponse} />
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------- 会话管理（仅保留浏览、筛选与单个/批量删除） ----------

export function SessionsScreen({
  sessions,
  actions,
}: {
  sessions: LocalSessionsResult | null;
  actions: Actions;
}) {
  const items = sessions?.sessions ?? [];
  const projectlessWorkspaceRoot = sessions?.projectlessWorkspaceRoot ?? "";
  const activeCount = items.filter((item) => !item.archived).length;
  const archivedCount = items.length - activeCount;

  const [projectFilter, setProjectFilter] = useState<string>("");
  const [startMs, setStartMs] = useState<number | null>(null);
  const [endMs, setEndMs] = useState<number | null>(null);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [localSessionPage, setLocalSessionPage] = useState(1);

  const projectOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      const projectKey = sessionProjectKey(item.cwd, projectlessWorkspaceRoot);
      if (projectKey) counts.set(projectKey, (counts.get(projectKey) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => sessionProjectLabel(a.value).localeCompare(sessionProjectLabel(b.value)));
  }, [items, projectlessWorkspaceRoot]);

  const endCutoffMs = endMs === null ? null : endMs + 24 * 60 * 60 * 1000 - 1;
  const hasTimeFilter = startMs !== null || endMs !== null;

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      if (projectFilter && sessionProjectKey(item.cwd, projectlessWorkspaceRoot) !== projectFilter) return false;
      const updated = item.updatedAtMs ?? 0;
      if (startMs !== null && !(updated >= startMs)) return false;
      if (endCutoffMs !== null && !(updated > 0 && updated <= endCutoffMs)) return false;
      return true;
    });
  }, [items, projectFilter, startMs, endCutoffMs, projectlessWorkspaceRoot]);

  const localSessionPageSize = 100;
  const localSessionTotalPages = Math.max(1, Math.ceil(filteredItems.length / localSessionPageSize));
  const currentLocalSessionPage = Math.min(localSessionPage, localSessionTotalPages);
  const visibleSessionItems = useMemo(() => {
    const start = (currentLocalSessionPage - 1) * localSessionPageSize;
    return filteredItems.slice(start, start + localSessionPageSize);
  }, [currentLocalSessionPage, filteredItems]);

  const hasFilter = Boolean(projectFilter) || hasTimeFilter;
  const batchDeleteDisabled = !hasFilter || batchDeleting || filteredItems.length === 0;

  const onBatchDelete = async () => {
    if (batchDeleteDisabled) return;
    setBatchDeleting(true);
    try {
      await actions.deleteLocalSessionsBatch(filteredItems);
      setProjectFilter("");
      setStartMs(null);
      setEndMs(null);
      setLocalSessionPage(1);
    } finally {
      setBatchDeleting(false);
    }
  };

  const projectSelectOptions = useMemo<HarnessSelectOption[]>(() => {
    const totalCount = projectOptions.reduce((sum, item) => sum + item.count, 0);
    return [
      { value: "", label: `全部项目（${totalCount}）` },
      ...projectOptions.map((item) => {
        const displayName = sessionProjectLabel(item.value);
        const fullPath = item.value === CONVERSATION_PROJECT_KEY ? projectlessWorkspaceRoot : item.value;
        return {
          value: item.value,
          label: `${displayName}（${item.count}）`,
          description: fullPath,
          searchText: `${displayName} ${fullPath}`,
        };
      }),
    ];
  }, [projectOptions, projectlessWorkspaceRoot]);

  const timeRangePresets = useMemo<HarnessDateTimePreset[]>(
    () => [
      { label: "最近 1 周", resolve: () => ({ start: daysAgoStartMs(7), end: startOfDayMs(new Date()) }) },
      { label: "最近 2 周", resolve: () => ({ start: daysAgoStartMs(14), end: startOfDayMs(new Date()) }) },
      { label: "最近 1 月", resolve: () => ({ start: daysAgoStartMs(30), end: startOfDayMs(new Date()) }) },
      { label: "1 周前（更早）", resolve: () => ({ start: null, end: daysAgoStartMs(7) }) },
      { label: "2 周前（更早）", resolve: () => ({ start: null, end: daysAgoStartMs(14) }) },
      { label: "1 月前（更早）", resolve: () => ({ start: null, end: daysAgoStartMs(30) }) },
    ],
    [],
  );

  return (
    <>
      <Panel>
        <CardHead title="会话管理" detail="浏览本机 Codex 会话，按项目和时间筛选后删除" />
        <CardContent>
          <div className="metric-list session-summary-grid">
            <Metric label="会话总数" value={`${items.length} 个`} />
            <Metric label="未归档" value={`${activeCount} 个`} />
            <Metric label="已归档" value={`${archivedCount} 个`} />
          </div>
          <HarnessButton onClick={() => void actions.refreshLocalSessions()} variant="primary">
            <RefreshCw aria-hidden="true" />
            刷新会话
          </HarnessButton>
        </CardContent>
      </Panel>

      <Panel>
        <CardHead
          title="会话列表"
          detail={
            items.length
              ? "按更新时间倒序显示；可按项目和时间筛选后批量删除"
              : "点击刷新会话读取本机 Codex 会话"
          }
        />
        <CardContent>
          {items.length ? (
            <>
              <div className="session-filter-bar">
                <div className="session-filter-field">
                  <span className="session-filter-label">项目</span>
                  <HarnessSelect
                    id="session-project-filter"
                    ariaLabel="按项目筛选会话"
                    focusSearch
                    options={projectSelectOptions}
                    popupAutoWidth
                    popupEmptyText="无匹配项目"
                    popupMaxWidth={460}
                    popupWidth={300}
                    searchLabel="搜索项目"
                    searchMode="on"
                    searchPlaceholder="搜索项目路径…"
                    value={projectFilter}
                    onChange={(next) => {
                      setProjectFilter(next);
                      setLocalSessionPage(1);
                    }}
                  />
                </div>
                <div className="session-filter-field">
                  <span className="session-filter-label">时间范围（按更新时间）</span>
                  <HarnessDateTimePicker
                    id="session-time-range-filter"
                    ariaLabel="按更新时间范围筛选会话"
                    className="session-date-picker-host"
                    endMs={endMs}
                    mode="date-range"
                    placeholder="全部时间"
                    presets={timeRangePresets}
                    startMs={startMs}
                    triggerMode="trigger"
                    onRangeChange={(nextStart, nextEnd) => {
                      setStartMs(nextStart);
                      setEndMs(nextEnd);
                      setLocalSessionPage(1);
                    }}
                  />
                </div>
                <HarnessButton
                  busyLabel="正在批量删除会话"
                  className="session-filter-delete"
                  disabled={!hasFilter || filteredItems.length === 0}
                  loading={batchDeleting}
                  variant="danger"
                  onClick={() => void onBatchDelete()}
                >
                  <Trash2 aria-hidden="true" />
                  {`批量删除${hasFilter ? `（${filteredItems.length}）` : ""}`}
                </HarnessButton>
              </div>
              <div className="session-filter-summary">
                {hasFilter
                  ? `匹配 ${filteredItems.length} 个会话（共 ${items.length} 个）`
                  : `共 ${items.length} 个会话；选择项目或时间范围后可批量删除`}
              </div>
              {filteredItems.length ? (
                <>
                  <div className="session-list">
                    {visibleSessionItems.map((session) => (
                      <div className="session-row" key={session.id}>
                        <div className="session-main">
                          <strong>{session.title || "未命名会话"}</strong>
                          <span>{session.id}</span>
                          <small data-tooltip={session.cwd || undefined}>
                            {sessionProjectLabel(
                              sessionProjectKey(session.cwd, projectlessWorkspaceRoot),
                            ) || "未记录项目路径"}
                          </small>
                        </div>
                        <div className="session-meta">
                          <Badge status={session.archived ? "archived" : "ok"} />
                          <span>{session.modelProvider || "provider 未记录"}</span>
                          <span>{formatTime(session.updatedAtMs ?? 0)}</span>
                        </div>
                        <HarnessButton variant="secondary" onClick={() => void actions.deleteLocalSession(session)}>
                          <Trash2 aria-hidden="true" />
                          删除
                        </HarnessButton>
                      </div>
                    ))}
                  </div>
                  {localSessionTotalPages > 1 ? (
                    <div className="session-pagination" aria-label="本地会话分页">
                      <span>{`每页 ${localSessionPageSize} 条 · 第 ${currentLocalSessionPage} / ${localSessionTotalPages} 页`}</span>
                      <HarnessButton
                        disabled={currentLocalSessionPage <= 1}
                        onClick={() => setLocalSessionPage(1)}
                        size="sm"
                        variant="secondary"
                      >
                        首页
                      </HarnessButton>
                      <HarnessButton
                        disabled={currentLocalSessionPage <= 1}
                        onClick={() => setLocalSessionPage((c) => Math.max(1, c - 1))}
                        size="sm"
                        variant="secondary"
                      >
                        上一页
                      </HarnessButton>
                      <HarnessButton
                        disabled={currentLocalSessionPage >= localSessionTotalPages}
                        onClick={() => setLocalSessionPage((c) => Math.min(localSessionTotalPages, c + 1))}
                        size="sm"
                        variant="secondary"
                      >
                        下一页
                      </HarnessButton>
                    </div>
                  ) : null}
                </>
              ) : (
                <div className="empty">没有符合筛选条件的会话。</div>
              )}
            </>
          ) : (
            <div className="empty">未读取到本地会话，或当前 SQLite 会话库不存在。</div>
          )}
        </CardContent>
      </Panel>
    </>
  );
}

// ---------- 会话筛选辅助函数（原 SelectMenu / SessionProjectSelect / SessionTimeRangePicker 已废弃并统一由 Harness 公共组件承载） ----------

const CONVERSATION_PROJECT_KEY = "__codex_conversation__";
const CONVERSATION_PROJECT_LABEL = "无项目任务";

function sessionProjectKey(path: string, projectlessWorkspaceRoot: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  return isCodexConversationProjectPath(trimmed, projectlessWorkspaceRoot)
    ? CONVERSATION_PROJECT_KEY
    : trimmed;
}

function sessionProjectLabel(pathOrKey: string): string {
  if (pathOrKey === CONVERSATION_PROJECT_KEY) return CONVERSATION_PROJECT_LABEL;
  const trimmed = pathOrKey.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : pathOrKey;
}

function isCodexConversationProjectPath(path: string, workspaceRoot: string): boolean {
  const normalize = (value: string) => {
    const slashed = value.trim().replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "");
    const prefix = slashed.startsWith("//") ? "//" : slashed.startsWith("/") ? "/" : "";
    const parts: string[] = [];
    for (const part of slashed.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    return prefix + parts.join("/");
  };
  let root = normalize(workspaceRoot);
  let cwd = normalize(path);
  if (!root || !cwd) return false;
  if (/^(?:[a-z]:|\/\/)/i.test(root)) {
    root = root.toLowerCase();
    cwd = cwd.toLowerCase();
  }
  return cwd === root || cwd.startsWith(root.endsWith("/") ? root : `${root}/`);
}

function startOfDayMs(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function daysAgoStartMs(days: number): number {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return startOfDayMs(d);
}

// ---------- 日志辅助与格式化函数 ----------

function formatTime(value: number): string {
  return formatDateTime(value);
}

function formatRequestLogListTime(value: number): string {
  return formatDateTime(value, { includeYear: false });
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatOptionalBytes(bytes?: number | null): string {
  return typeof bytes === "number" ? formatBytes(bytes) : "-";
}

function formatOptionalRequestDurationMs(ms?: number | null): string {
  return typeof ms === "number" && Number.isFinite(ms) ? formatDurationMs(ms) : "-";
}

function isSlowRequestDuration(ms?: number | null): boolean {
  return typeof ms === "number" && ms >= 15_000;
}

function formatRequestLatencyTitle(entry: LocalProxyLogEntry): string {
  return `首字 ${formatOptionalRequestDurationMs(entry.firstTokenMs)} · 总耗时 ${formatOptionalRequestDurationMs(entry.durationMs)}`;
}

function formatReasoningTokens(value?: number | null): string {
  return typeof value === "number" ? formatTokenCount(value) : "-";
}

function reasoningTokenTone(value?: number | null): string {
  if (typeof value !== "number") return "unknown";
  if (value >= 1000) return "high";
  if (value > 0) return "normal";
  return "zero";
}

function proxyLogDisplayModel(entry: LocalProxyLogEntry): string {
  return (entry.model || entry.upstreamRequestModel || entry.upstreamResponseModel || "").trim();
}

function upstreamResponseModelMismatch(entry: LocalProxyLogEntry): boolean {
  const req = (entry.model || entry.upstreamRequestModel || "").trim().toLowerCase();
  const resp = (entry.upstreamResponseModel || "").trim().toLowerCase();
  if (!req || !resp) return false;
  return req !== resp && !resp.startsWith(`${req}-`);
}

function isClaudeModel(model: string): boolean {
  return model.trim().toLowerCase().includes("claude");
}

function formatUpstreamTransportLabel(entry: LocalProxyLogEntry): string {
  switch (entry.upstreamTransport) {
    case "ws_delta":
      return "WS 增量";
    case "ws":
      return "WS";
    case "http":
      return "HTTP";
    default:
      return entry.transport === "ws" ? "WS" : "HTTP";
  }
}

function formatGatewayRouteSummary(entry: LocalProxyLogEntry): string {
  const parts: string[] = [];
  if (entry.relayName) parts.push(entry.relayName);
  const inbound = entry.inboundProtocol ? protocolShortLabel(entry.inboundProtocol) : null;
  const outbound = protocolShortLabel(entry.outboundProtocol || entry.responseProtocol);
  if (inbound) {
    const mode = entry.passthrough === true ? "透传" : entry.passthrough === false ? "翻译" : "";
    parts.push(`${inbound} → ${outbound}${mode ? `（${mode}）` : ""}`);
  } else if (outbound && outbound !== "未知") {
    parts.push(outbound);
  }
  return parts.join(" · ") || entry.path;
}

function localProxyState(status: LocalProxyStatusResult | null): string {
  if (!status) return "idle";
  if (status.settingsError) return "failed";
  if (status.listening) return "running";
  if (status.enabled) return "stopped";
  return "idle";
}

function localProxyStateLabel(status: LocalProxyStatusResult | null): string {
  if (!status) return "正在读取";
  if (status.settingsError) return "配置读取失败";
  if (status.listening) return status.lanListening ? "运行中（局域网）" : "运行中";
  if (!status.enabled) return "未启用";
  return status.startupEnabled ? "未运行" : "已暂停自动启动";
}

function localProxyStatusCodeClass(entry: LocalProxyLogEntry): string {
  if (entry.state === "pending") return "status-pending";
  const code = entry.statusCode ?? 0;
  if (code >= 200 && code < 300 && entry.outcome !== "failed") return "status-ok";
  return "status-failed";
}

function formatLocalProxyStatusCode(entry: LocalProxyLogEntry): string {
  if (entry.state === "pending") return "进行中";
  if (typeof entry.statusCode === "number") return String(entry.statusCode);
  return entry.outcome === "failed" ? "失败" : "-";
}

function localProxyFailureReason(entry: LocalProxyLogEntry): string {
  if (entry.error?.trim()) return entry.error.trim().slice(0, 80);
  if (entry.outcome === "failed") return entry.errorCode || "请求失败";
  return "";
}

function classifyHighReasoningRequest(entry: LocalProxyLogEntry): "high" | "other" {
  const effort = (entry.reasoningEffort || "").toLowerCase();
  if (effort === "high" || effort === "xhigh" || effort === "max" || effort === "ultra") {
    return "high";
  }
  return "other";
}

function calculateRequestRatio(entries: LocalProxyLogEntry[]): { highPercent: number } {
  if (!entries.length) return { highPercent: 0 };
  const high = entries.filter((e) => classifyHighReasoningRequest(e) === "high").length;
  return { highPercent: Math.round((high / entries.length) * 100) };
}

type ProxyModelSpeed = {
  model: string;
  latestRate: number;
  averageRate: number;
};

function calculateProxyModelSpeeds(entries: LocalProxyLogEntry[]): Array<ProxyModelSpeed | null> {
  const byModel = new Map<string, { latestRate: number; tokens: number; ms: number }>();
  for (const entry of entries) {
    const model = proxyLogDisplayModel(entry);
    if (!model) continue;
    if (
      typeof entry.outputTokens !== "number" ||
      entry.outputTokens <= 0 ||
      typeof entry.durationMs !== "number" ||
      entry.durationMs <= 0
    ) {
      continue;
    }
    const rate = (entry.outputTokens * 1000) / entry.durationMs;
    const prev = byModel.get(model);
    if (!prev) {
      byModel.set(model, { latestRate: rate, tokens: entry.outputTokens, ms: entry.durationMs });
    } else {
      prev.tokens += entry.outputTokens;
      prev.ms += entry.durationMs;
    }
  }
  const result: Array<ProxyModelSpeed | null> = Array.from(byModel.entries())
    .slice(0, 4)
    .map(([model, agg]) => ({
      model,
      latestRate: agg.latestRate,
      averageRate: (agg.tokens * 1000) / agg.ms,
    }));
  while (result.length < 4) result.push(null);
  return result;
}

function formatProxyTokenRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return "-";
  return rate >= 100 ? String(Math.round(rate)) : rate.toFixed(1);
}
