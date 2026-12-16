// 独立代理管理器三页视图：渠道管理（纯上游渠道池 + 四协议一键探测 + 聚合路由）、本地代理（运行状态与请求日志）、上下文压缩（本地分层压缩、独立压缩模型与自定义提示词）。
import {
  ArrowLeft,
  CheckCircle2,
  Copy,
  Download,
  Edit3,
  Eye,
  EyeOff,
  FileText,
  Layers,
  Plus,
  Radar,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import {
  ActionInput,
  ActionInputButton,
  Badge,
  Button,
  Checkbox,
  ContainerDialog,
  DialogBackdrop,
  DialogClose,
  DialogPopup,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogViewport,
  Input,
  Segmented,
  Select,
  StateBlock,
  Switch,
  Textarea,
  UnitInput,
  type SelectOption,
} from "@elves/ui";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
import {
  focusDialogOnMount,
  requestConfirm,
  shouldDeferEscapeToTooltip,
} from "@/lib/manager-runtime";
import { JsonViewer } from "@/components/JsonViewer";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";

/** 透传保留远程会话配置，代理管理器不编辑该区块，保存设置时必须原样保留不得丢失。 */
export type RemoteAccessSettings = {
  enabled: boolean;
  ngrokEnabled: boolean;
  bindHost: string;
  port: number;
  zrokSetupValue: string;
  deviceSessionHours: number;
  readOnly: boolean;
  allowApprovals: boolean;
};

const defaultRemoteAccessSettings: RemoteAccessSettings = {
  enabled: false,
  ngrokEnabled: false,
  bindHost: "127.0.0.1",
  port: 45222,
  zrokSetupValue: "",
  deviceSessionHours: 0,
  readOnly: false,
  allowApprovals: true,
};

export type Status = "ok" | "failed" | "not_implemented" | "not_checked" | string;

export type CommandResult<T> = T & {
  status: Status;
  message: string;
};

export type LayeredCompactionModelFamily = "gpt" | "claude" | "other";
export type LayeredCompactionModelUsage = "cacheMiss" | "default";
export type LayeredCompactionModels = Record<LayeredCompactionModelFamily, string>;

export type ProxyToggleKey =
  | "localProxyStartupEnabled"
  | "relayProfilesEnabled"
  | "lanProxyEnabled";

/** 透传保留本机 Harness 配置（含 desktopPort），代理管理器保存设置时必须原样保留不得丢失或重置。 */
export type HarnessSettings = {
  desktopPort?: number;
  [key: string]: unknown;
};

export type BackendSettings = {
  harness?: HarnessSettings;
  codexHomePath: string;
  relayProfilesEnabled: boolean;
  localProxyStartupEnabled: boolean;
  lanProxyEnabled: boolean;
  remoteAccess: RemoteAccessSettings;
  layeredCompactionEnabled: boolean;
  layeredCompactionRetainRecentRoundEnabled: boolean;
  layeredCompactionRetainTokens: number;
  layeredCompactionPromptOverride: string;
  layeredCompactionModelOverrideEnabled: boolean;
  layeredCompactionModelUsage: LayeredCompactionModelUsage;
  layeredCompactionModels: LayeredCompactionModels;
  /** 旧版单一压缩模型配置，仅用于读取迁移。 */
  layeredCompactionModel: string;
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
  layeredCompactionDefaultPrompt?: string;
}>;

export type ProbeRelayProtocolsResult = CommandResult<{
  detectedProtocols: DetectedProtocolEndpoint[];
  detectedAtMs: number;
}>;

export type ActiveRelayModelsResult = CommandResult<{
  activeRouteName: string;
  models: string[];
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
  independentCompactionModel?: string | null;
  independentCompactionUsage?: LayeredCompactionModelUsage | null;
  reasoningTokens?: number | null;
  outputTokens?: number | null;
  reasoningEffort?: string | null;
  reasoningSource?: string | null;
  compactionRequested?: boolean | null;
  layeredCompactionTriggered?: boolean | null;
  layeredCompactionRetainTokens?: number | null;
  layeredCompactionRetainedItems?: number | null;
  layeredCompactionRetainedChars?: number | null;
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
  layeredCompactionBeforeResponseBody?: string | null;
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
  refreshActiveRelayModels: (forceRefresh?: boolean) => Promise<ActiveRelayModelsResult | null>;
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

export const COMPACTION_MIN_RETAIN_TOKENS = 20000;
export const COMPACTION_MAX_RETAIN_TOKENS = 64000;

export const defaultSettings: BackendSettings = {
  codexHomePath: "",
  relayProfilesEnabled: true,
  localProxyStartupEnabled: true,
  lanProxyEnabled: false,
  remoteAccess: defaultRemoteAccessSettings,
  layeredCompactionEnabled: false,
  layeredCompactionRetainRecentRoundEnabled: false,
  layeredCompactionRetainTokens: COMPACTION_MIN_RETAIN_TOKENS,
  layeredCompactionPromptOverride: "",
  layeredCompactionModelOverrideEnabled: false,
  layeredCompactionModelUsage: "cacheMiss",
  layeredCompactionModels: {
    gpt: "",
    claude: "",
    other: "",
  },
  layeredCompactionModel: "",
  relayProfiles: [],
  activeRelayId: "",
  aggregateRelayProfiles: [],
  activeAggregateRelayId: "",
  cliWrapperEnabled: false,
  cliWrapperBaseUrl: "",
  cliWrapperApiKey: "",
  cliWrapperApiKeyEnv: "CUSTOM_OPENAI_API_KEY",
};

function clampCompactionRetainTokens(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return COMPACTION_MIN_RETAIN_TOKENS;
  return Math.min(COMPACTION_MAX_RETAIN_TOKENS, Math.max(COMPACTION_MIN_RETAIN_TOKENS, Math.round(num)));
}

function normalizeLayeredCompactionModels(raw?: Partial<BackendSettings> | null): LayeredCompactionModels {
  const normalized: LayeredCompactionModels = {
    gpt: String(raw?.layeredCompactionModels?.gpt ?? "").trim(),
    claude: String(raw?.layeredCompactionModels?.claude ?? "").trim(),
    other: String(raw?.layeredCompactionModels?.other ?? "").trim(),
  };
  if (normalized.gpt || normalized.claude || normalized.other) return normalized;
  const legacy = String(raw?.layeredCompactionModel ?? "").trim();
  if (legacy) {
    return { gpt: legacy, claude: legacy, other: legacy };
  }
  return normalized;
}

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
  const harness: HarnessSettings | undefined =
    raw.harness && typeof raw.harness === "object" && !Array.isArray(raw.harness)
      ? { ...raw.harness }
      : undefined;
  return {
    ...(harness ? { harness } : {}),
    codexHomePath: String(raw.codexHomePath ?? ""),
    relayProfilesEnabled: raw.relayProfilesEnabled !== false,
    localProxyStartupEnabled: raw.localProxyStartupEnabled !== false,
    lanProxyEnabled: Boolean(raw.lanProxyEnabled),
    remoteAccess: raw.remoteAccess
      ? { ...defaultRemoteAccessSettings, ...raw.remoteAccess }
      : defaultRemoteAccessSettings,
    layeredCompactionEnabled: Boolean(raw.layeredCompactionEnabled),
    layeredCompactionRetainRecentRoundEnabled: Boolean(raw.layeredCompactionRetainRecentRoundEnabled),
    layeredCompactionRetainTokens: clampCompactionRetainTokens(raw.layeredCompactionRetainTokens),
    layeredCompactionPromptOverride: String(raw.layeredCompactionPromptOverride ?? ""),
    layeredCompactionModelOverrideEnabled: Boolean(raw.layeredCompactionModelOverrideEnabled),
    layeredCompactionModelUsage: raw.layeredCompactionModelUsage === "default" ? "default" : "cacheMiss",
    layeredCompactionModels: normalizeLayeredCompactionModels(raw),
    layeredCompactionModel: "",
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

function parsePositiveWeight(raw: string): { value: number | null; error: string } {
  const cleaned = raw.trim();
  if (!cleaned) {
    return { value: null, error: "权重不能为空，请输入大于或等于 1 的整数。" };
  }
  if (!/^\d+$/.test(cleaned)) {
    return { value: null, error: "权重仅支持正整数（>= 1）。" };
  }
  const parsed = Number(cleaned);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return { value: null, error: "权重必须大于或等于 1。" };
  }
  return { value: parsed, error: "" };
}

export function RelayScreen({
  settings,
  ccsProviders,
  form,
  onFormChange,
  onDirtyChange,
  actions,
}: {
  settings: SettingsResult | null;
  ccsProviders: CcsProvidersResult | null;
  form: BackendSettings;
  onFormChange: (value: BackendSettings) => void;
  onDirtyChange?: (dirty: boolean) => void;
  actions: Actions;
}) {
  const [editingChannel, setEditingChannel] = useState<{ profile: RelayProfile; isNew: boolean } | null>(null);
  const [editingAggregate, setEditingAggregate] = useState<{ group: AggregateRelayProfile; isNew: boolean } | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  // 用 ref 持有最新 form，避免异步确认框或协议探测返回后用旧闭包覆写并发期间的其他配置改动。
  const formRef = useRef(form);
  formRef.current = form;

  const isInEditor = Boolean(editingChannel || editingAggregate);
  useEffect(() => {
    if (!isInEditor) onDirtyChange?.(false);
  }, [isInEditor, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  const proxyPort = settings?.proxyPort ?? 45221;
  const activeAggregate = form.activeAggregateRelayId
    ? form.aggregateRelayProfiles.find((g) => g.id === form.activeAggregateRelayId) ?? null
    : null;
  const activeSingle = !activeAggregate
    ? form.relayProfiles.find((p) => p.id === form.activeRelayId) ??
      form.relayProfiles.find((p) => p.enabled && p.baseUrl.trim()) ??
      null
    : null;

  const persistLatestPatch = (
    buildPatch: (latest: BackendSettings) => Partial<BackendSettings> | null,
    silent = false,
  ) => {
    const latest = formRef.current;
    const patch = buildPatch(latest);
    if (!patch) return;
    const next = { ...latest, ...patch };
    onFormChange(next);
    void actions.saveSettingsValue(next, silent, false, patch);
  };

  const activateSingle = (relayId: string) => {
    persistLatestPatch(() => ({ activeRelayId: relayId, activeAggregateRelayId: "" }));
  };

  const activateAggregate = (groupId: string) => {
    persistLatestPatch(() => ({ activeAggregateRelayId: groupId }));
  };

  const toggleChannelEnabled = (relayId: string, enabled: boolean) => {
    persistLatestPatch(
      (latest) => ({
        relayProfiles: latest.relayProfiles.map((p) => (p.id === relayId ? { ...p, enabled } : p)),
      }),
      true,
    );
  };

  const deleteChannel = async (profile: RelayProfile) => {
    if (
      !(await requestConfirm(
        "删除上游渠道",
        `将删除「${profile.name || profile.id}」，聚合组中的相关成员会同步移除。`,
        "删除渠道",
        true,
      ))
    ) {
      return;
    }
    persistLatestPatch((latest) => {
      if (!latest.relayProfiles.some((p) => p.id === profile.id)) return null;
      const nextProfiles = latest.relayProfiles.filter((p) => p.id !== profile.id);
      const nextAggregates = latest.aggregateRelayProfiles.map((group) => ({
        ...group,
        members: group.members.filter((m) => m.relayId !== profile.id),
      }));
      const nextActiveRelayId =
        latest.activeRelayId === profile.id
          ? nextProfiles.find((p) => p.enabled && p.baseUrl.trim())?.id ?? nextProfiles[0]?.id ?? ""
          : latest.activeRelayId;
      return {
        relayProfiles: nextProfiles,
        aggregateRelayProfiles: nextAggregates,
        activeRelayId: nextActiveRelayId,
      };
    });
  };

  const deleteAggregate = async (group: AggregateRelayProfile) => {
    if (
      !(await requestConfirm(
        "删除聚合路由组",
        `将删除「${group.name || group.id}」，成员渠道不受影响。`,
        "删除路由组",
        true,
      ))
    ) {
      return;
    }
    persistLatestPatch((latest) => {
      if (!latest.aggregateRelayProfiles.some((g) => g.id === group.id)) return null;
      const nextAggregates = latest.aggregateRelayProfiles.filter((g) => g.id !== group.id);
      const nextActiveAggId = latest.activeAggregateRelayId === group.id ? "" : latest.activeAggregateRelayId;
      return {
        aggregateRelayProfiles: nextAggregates,
        activeAggregateRelayId: nextActiveAggId,
      };
    });
  };

  const probeChannelAndSave = async (profile: RelayProfile) => {
    if (probingId) return;
    setProbingId(profile.id);
    try {
      const result = await actions.probeRelayProtocols(profile);
      if (result) {
        persistLatestPatch((latest) => {
          const target = latest.relayProfiles.find((item) => item.id === profile.id);
          // 探测期间若目标渠道已被删除或修改了 Base URL，放弃合并旧地址的探测结果。
          if (!target || target.baseUrl.trim() !== profile.baseUrl.trim()) return null;
          return {
            relayProfiles: latest.relayProfiles.map((item) =>
              item.id === profile.id
                ? {
                    ...item,
                    detectedProtocols: result.detectedProtocols,
                    detectedAtMs: result.detectedAtMs,
                  }
                : item,
            ),
          };
        }, true);
      }
    } finally {
      setProbingId(null);
    }
  };

  if (editingChannel) {
    return (
      <GatewayChannelEditor
        key={editingChannel.isNew ? `new-${editingChannel.profile.id}` : editingChannel.profile.id}
        profile={editingChannel.profile}
        isNew={editingChannel.isNew}
        actions={actions}
        onDirtyChange={onDirtyChange}
        onCancel={() => {
          onDirtyChange?.(false);
          setEditingChannel(null);
        }}
        onSave={async (saved) => {
          const latest = formRef.current;
          const exists = latest.relayProfiles.some((p) => p.id === saved.id);
          const nextProfiles = exists
            ? latest.relayProfiles.map((p) => (p.id === saved.id ? saved : p))
            : [...latest.relayProfiles, saved];
          const shouldAutoActivate =
            !latest.activeAggregateRelayId && (!latest.activeRelayId || latest.relayProfiles.length === 0);
          const patch: Partial<BackendSettings> = {
            relayProfiles: nextProfiles,
            ...(shouldAutoActivate ? { activeRelayId: saved.id } : {}),
          };
          const next = { ...latest, ...patch };
          onFormChange(next);
          await actions.saveSettingsValue(next, false, true, patch);
          onDirtyChange?.(false);
          setEditingChannel(null);
        }}
      />
    );
  }

  if (editingAggregate) {
    return (
      <AggregateGroupEditor
        key={editingAggregate.isNew ? `new-${editingAggregate.group.id}` : editingAggregate.group.id}
        group={editingAggregate.group}
        isNew={editingAggregate.isNew}
        channels={form.relayProfiles}
        onDirtyChange={onDirtyChange}
        onCancel={() => {
          onDirtyChange?.(false);
          setEditingAggregate(null);
        }}
        onSave={async (saved) => {
          const latest = formRef.current;
          const exists = latest.aggregateRelayProfiles.some((g) => g.id === saved.id);
          const nextGroups = exists
            ? latest.aggregateRelayProfiles.map((g) => (g.id === saved.id ? saved : g))
            : [...latest.aggregateRelayProfiles, saved];
          const patch: Partial<BackendSettings> = { aggregateRelayProfiles: nextGroups };
          const next = { ...latest, ...patch };
          onFormChange(next);
          await actions.saveSettingsValue(next, false, true, patch);
          onDirtyChange?.(false);
          setEditingAggregate(null);
        }}
      />
    );
  }

  const ccsCount = ccsProviders?.providers.length ?? 0;

  return (
    <>
      {/* 网关总览与本地入口端点卡片：纯代理定位，彻底解耦 CLI 配置文件；“启用本地代理”总开关已按用户要求迁至「本地代理」页“局域网代理”左侧。 */}
      <Panel>
        <CardHead
          title="多协议网关总览"
          detail="自动识别同协议直通与跨协议 IR 翻译（Responses / Chat / Anthropic / Gemini），出站 GPT 流式自动启用上游 WS 加速"
          actions={
            ccsCount > 0 ? (
              <Button
                leadingIcon={<Download className="h-[1em] w-[1em]" aria-hidden="true" />}
                onClick={() => void actions.importCcsProviders()}
                size="sm"
                variant="secondary"
              >
                导入 cc-switch（{ccsCount}）
              </Button>
            ) : undefined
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
            <Button
              leadingIcon={<Plus className="h-[1em] w-[1em]" aria-hidden="true" />}
              onClick={() =>
                setEditingChannel({
                  profile: createEmptyRelayProfile(form.relayProfiles),
                  isNew: true,
                })
              }
              size="sm"
              variant="primary"
            >
              新建上游渠道
            </Button>
          }
        />
        <CardContent>
          {form.relayProfiles.length === 0 ? (
            <StateBlock
              kind="empty"
              density="default"
              title="还没有配置上游 API 渠道"
              description="添加上游 Base URL 与 API Key 后，本地多协议网关即可开始自动路由与协议翻译。"
              actions={
                <Button
                  leadingIcon={<Plus className="h-[1em] w-[1em]" aria-hidden="true" />}
                  onClick={() =>
                    setEditingChannel({
                      profile: createEmptyRelayProfile(form.relayProfiles),
                      isNew: true,
                    })
                  }
                  size="sm"
                  variant="primary"
                >
                  新建第一个上游渠道
                </Button>
              }
            />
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
                          <Badge size="sm" variant="accent" dot>当前生效</Badge>
                        ) : null}
                        {!profile.enabled ? (
                          <Badge size="sm" variant="neutral">已停用</Badge>
                        ) : null}
                        <Badge size="sm" variant="neutral">权重 {profile.weight}</Badge>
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
                        <Switch
                          aria-label={`启用渠道 ${profile.name || profile.id}`}
                          checked={profile.enabled}
                          onCheckedChange={(checked) =>
                            toggleChannelEnabled(profile.id, checked)
                          }
                        />
                        <span>启用</span>
                      </label>
                      {!isActive ? (
                        <Button
                          disabled={!profile.enabled || !profile.baseUrl.trim()}
                          leadingIcon={<CheckCircle2 className="h-[1em] w-[1em]" aria-hidden="true" />}
                          onClick={() => activateSingle(profile.id)}
                          size="sm"
                          variant="secondary"
                        >
                          设为生效
                        </Button>
                      ) : null}
                      <Button
                        aria-label={isProbing ? "正在探测协议" : undefined}
                        disabled={Boolean(probingId && !isProbing) || !profile.baseUrl.trim()}
                        leadingIcon={<Radar className="h-[1em] w-[1em]" aria-hidden="true" />}
                        loading={isProbing}
                        onClick={() => void probeChannelAndSave(profile)}
                        size="sm"
                        variant="secondary"
                      >
                        探测协议
                      </Button>
                      <Button
                        leadingIcon={<Edit3 className="h-[1em] w-[1em]" aria-hidden="true" />}
                        onClick={() => setEditingChannel({ profile: { ...profile }, isNew: false })}
                        size="sm"
                        variant="secondary"
                      >
                        编辑
                      </Button>
                      <Button
                        aria-label={`删除渠道 ${profile.name}`}
                        className="text-[16px]"
                        data-tooltip="删除渠道"
                        iconOnly
                        onClick={() => void deleteChannel(profile)}
                        size="sm"
                        variant="ghost"
                      >
                        <Trash2 size={16} aria-hidden="true" />
                      </Button>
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
            <Button
              disabled={form.relayProfiles.length === 0}
              leadingIcon={<Layers className="h-[1em] w-[1em]" aria-hidden="true" />}
              onClick={() =>
                setEditingAggregate({
                  group: createEmptyAggregateProfile(form.aggregateRelayProfiles),
                  isNew: true,
                })
              }
              size="sm"
              variant="secondary"
            >
              新建聚合路由
            </Button>
          }
        />
        <CardContent>
          {form.aggregateRelayProfiles.length === 0 ? (
            <StateBlock
              kind="empty"
              density="compact"
              title="暂无聚合路由组"
              description="配置 2 个以上上游渠道后，可在此组合容灾或轮询策略。"
            />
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
                        {isActive ? (
                          <Badge size="sm" variant="accent" dot>当前生效</Badge>
                        ) : null}
                        <Badge size="sm" variant="info">
                          {aggregateStrategyLabel(group.strategy)}
                        </Badge>
                        <Badge size="sm" variant="neutral">
                          可用 {usableCount} / {group.members.length}
                        </Badge>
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
                        <Button
                          disabled={usableCount === 0}
                          leadingIcon={<CheckCircle2 className="h-[1em] w-[1em]" aria-hidden="true" />}
                          onClick={() => activateAggregate(group.id)}
                          size="sm"
                          variant="secondary"
                        >
                          设为生效
                        </Button>
                      ) : null}
                      <Button
                        leadingIcon={<Edit3 className="h-[1em] w-[1em]" aria-hidden="true" />}
                        onClick={() =>
                          setEditingAggregate({
                            group: { ...group, members: group.members.map((m) => ({ ...m })) },
                            isNew: false,
                          })
                        }
                        size="sm"
                        variant="secondary"
                      >
                        编辑
                      </Button>
                      <Button
                        aria-label={`删除聚合路由 ${group.name}`}
                        className="text-[16px]"
                        data-tooltip="删除聚合路由"
                        iconOnly
                        onClick={() => void deleteAggregate(group)}
                        size="sm"
                        variant="ghost"
                      >
                        <Trash2 size={16} aria-hidden="true" />
                      </Button>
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
  onDirtyChange,
  onCancel,
  onSave,
}: {
  profile: RelayProfile;
  isNew: boolean;
  actions: Actions;
  onDirtyChange?: (dirty: boolean) => void;
  onCancel: () => void;
  onSave: (profile: RelayProfile) => Promise<void>;
}) {
  const [draft, setDraft] = useState<RelayProfile>(initial);
  const [weightInput, setWeightInput] = useState(String(initial.weight));
  const [weightError, setWeightError] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [testModel, setTestModel] = useState("");
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState("");
  const mountedRef = useRef(true);
  const probeGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      probeGenRef.current++;
    };
  }, []);

  const isDirty = useMemo(
    () =>
      draft.name !== initial.name ||
      draft.baseUrl !== initial.baseUrl ||
      draft.apiKey !== initial.apiKey ||
      draft.userAgent !== initial.userAgent ||
      draft.enabled !== initial.enabled ||
      weightInput !== String(initial.weight) ||
      JSON.stringify(draft.detectedProtocols) !== JSON.stringify(initial.detectedProtocols),
    [draft, initial, weightInput],
  );

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  const handleCancel = async () => {
    if (saving) return;
    if (
      isDirty &&
      !(await requestConfirm(
        "放弃渠道编辑",
        "当前渠道表单有尚未保存的修改，返回列表会放弃这些修改，继续？",
        "放弃修改",
        false,
      ))
    ) {
      return;
    }
    onCancel();
  };

  const commitWeightInput = () => {
    const { value, error } = parsePositiveWeight(weightInput);
    if (value === null) {
      setWeightError(error);
      return;
    }
    setWeightError("");
    setWeightInput(String(value));
    setDraft((prev) => (prev.weight === value ? prev : { ...prev, weight: value }));
  };

  const handleProbe = async () => {
    const probedBaseUrl = draft.baseUrl.trim();
    if (!probedBaseUrl) {
      setErrorText("请先填写上游 Base URL 再探测协议。");
      return;
    }
    // 记录探测代数与发起时的 Base URL，异步返回时核对未卸载、代数一致且地址未变。
    const probeGen = ++probeGenRef.current;
    setErrorText("");
    setProbing(true);
    try {
      const result = await actions.probeRelayProtocols(draft, testModel);
      if (!mountedRef.current || probeGenRef.current !== probeGen) return;
      if (result) {
        setDraft((prev) => {
          if (prev.baseUrl.trim() !== probedBaseUrl) return prev;
          return {
            ...prev,
            detectedProtocols: result.detectedProtocols,
            detectedAtMs: result.detectedAtMs,
          };
        });
      }
    } finally {
      if (mountedRef.current && probeGenRef.current === probeGen) {
        setProbing(false);
      }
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
    const parsedWeight = parsePositiveWeight(weightInput);
    if (parsedWeight.value === null) {
      setWeightError(parsedWeight.error);
      setErrorText(parsedWeight.error);
      return;
    }
    setWeightError("");
    setWeightInput(String(parsedWeight.value));
    setErrorText("");
    setSaving(true);
    try {
      await onSave({
        ...draft,
        name,
        baseUrl,
        apiKey: draft.apiKey.trim(),
        userAgent: draft.userAgent.trim(),
        weight: parsedWeight.value,
      });
    } catch {
      // 写盘/同步错误已由 saveSettingsValue 经顶部通知展示，保留当前编辑草稿并避免 Unhandled Rejection。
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
          <Button
            disabled={saving}
            leadingIcon={<ArrowLeft className="h-[1em] w-[1em]" aria-hidden="true" />}
            onClick={() => void handleCancel()}
            size="sm"
            variant="secondary"
          >
            返回列表
          </Button>
        }
      />
      <CardContent>
        <div className="gateway-form-grid">
          <div className="gateway-field">
            <Label htmlFor="gw-channel-name">渠道名称 *</Label>
            <Input
              id="gw-channel-name"
              placeholder="例如：主中转 / OpenRouter / 自建网关"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
            />
          </div>
          <div className="gateway-field">
            <Label htmlFor="gw-channel-weight">默认权重</Label>
            <Input
              aria-describedby={weightError ? "gw-channel-weight-error" : undefined}
              id="gw-channel-weight"
              inputMode="numeric"
              invalid={Boolean(weightError)}
              placeholder=">= 1 的整数"
              type="text"
              value={weightInput}
              onBlur={commitWeightInput}
              onChange={(event) => {
                const nextText = event.currentTarget.value;
                setWeightInput(nextText);
                if (weightError) {
                  const checked = parsePositiveWeight(nextText);
                  if (checked.value !== null) setWeightError("");
                }
              }}
            />
            {weightError ? (
              <small className="gateway-inline-error" id="gw-channel-weight-error" role="alert">
                {weightError}
              </small>
            ) : null}
          </div>
          <div className="gateway-field full">
            <Label htmlFor="gw-channel-url">上游 Base URL *</Label>
            <Input
              id="gw-channel-url"
              placeholder="https://api.example.com 或 https://api.example.com/v1"
              value={draft.baseUrl}
              onChange={(event) => {
                const nextUrl = event.currentTarget.value;
                const urlChanged = nextUrl.trim() !== draft.baseUrl.trim();
                if (urlChanged) {
                  // 修改 Base URL 后作废在途探测代数并清空旧协议探测缓存，避免旧探测地址污染新配置。
                  probeGenRef.current++;
                  setProbing(false);
                }
                setDraft({
                  ...draft,
                  baseUrl: nextUrl,
                  detectedProtocols: urlChanged ? [] : draft.detectedProtocols,
                  detectedAtMs: urlChanged ? null : draft.detectedAtMs,
                });
              }}
            />
            <small className="gateway-field-hint">
              自动按目标协议推导完整端点：OpenAI 自动补 /v1、Anthropic 自动去 /v1 拼 /v1/messages、Gemini 自动补 /v1beta。
            </small>
          </div>
          <div className="gateway-field full">
            <Label htmlFor="gw-channel-key">API Key</Label>
            <ActionInput
              id="gw-channel-key"
              placeholder="sk-..."
              type={showKey ? "text" : "password"}
              value={draft.apiKey}
              onChange={(event) => setDraft({ ...draft, apiKey: event.currentTarget.value })}
              actions={
                <ActionInputButton
                  aria-pressed={showKey}
                  className="[&>svg]:h-4 [&>svg]:w-4"
                  data-tooltip={showKey ? "隐藏 API Key" : "显示 API Key"}
                  label={showKey ? "隐藏 API Key" : "显示 API Key"}
                  onClick={() => setShowKey((v) => !v)}
                  title=""
                >
                  {showKey ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                </ActionInputButton>
              }
            />
          </div>
          <div className="gateway-field">
            <Label htmlFor="gw-channel-ua">自定义 User-Agent（可选）</Label>
            <Input
              id="gw-channel-ua"
              placeholder="留空则沿用客户端默认 User-Agent"
              value={draft.userAgent}
              onChange={(event) => setDraft({ ...draft, userAgent: event.currentTarget.value })}
            />
          </div>
          <div className="gateway-field gateway-field-toggle">
            <Label>渠道状态</Label>
            <label className="proxy-inline-toggle">
              <Switch
                aria-label="渠道启用状态"
                checked={draft.enabled}
                onCheckedChange={(checked) => setDraft({ ...draft, enabled: checked })}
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
              <Input
                aria-label="可选探测测试模型"
                placeholder="测试模型（留空自动挑选）"
                value={testModel}
                widthPreset="200"
                onChange={(event) => setTestModel(event.currentTarget.value)}
              />
              <Button
                aria-label={probing ? "正在探测协议" : undefined}
                disabled={!draft.baseUrl.trim()}
                leadingIcon={<Radar className="h-[1em] w-[1em]" aria-hidden="true" />}
                loading={probing}
                onClick={() => void handleProbe()}
                variant="secondary"
              >
                探测协议
              </Button>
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
          <Button disabled={saving} onClick={() => void handleCancel()} variant="secondary">
            取消
          </Button>
          <Button
            aria-label={saving ? "正在保存渠道" : undefined}
            leadingIcon={<Save className="h-[1em] w-[1em]" aria-hidden="true" />}
            loading={saving}
            onClick={() => void handleSave()}
            variant="primary"
          >
            保存渠道
          </Button>
        </div>
      </CardContent>
    </Panel>
  );
}

function AggregateGroupEditor({
  group: initial,
  isNew,
  channels,
  onDirtyChange,
  onCancel,
  onSave,
}: {
  group: AggregateRelayProfile;
  isNew: boolean;
  channels: RelayProfile[];
  onDirtyChange?: (dirty: boolean) => void;
  onCancel: () => void;
  onSave: (group: AggregateRelayProfile) => Promise<void>;
}) {
  const [draft, setDraft] = useState<AggregateRelayProfile>(initial);
  const [memberWeightInputs, setMemberWeightInputs] = useState<Record<string, string>>(() =>
    Object.fromEntries(initial.members.map((m) => [m.relayId, String(m.weight)])),
  );
  const [memberWeightErrors, setMemberWeightErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState("");

  const isDirty = useMemo(() => {
    if (draft.name !== initial.name || draft.strategy !== initial.strategy) return true;
    if (JSON.stringify(draft.members) !== JSON.stringify(initial.members)) return true;
    if (draft.strategy !== "weightedRoundRobin") return false;
    return draft.members.some((m) => {
      const text = memberWeightInputs[m.relayId];
      return text !== undefined && text !== String(m.weight);
    });
  }, [draft, initial, memberWeightInputs]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  const handleCancel = async () => {
    if (saving) return;
    if (
      isDirty &&
      !(await requestConfirm(
        "放弃聚合路由编辑",
        "当前聚合路由组有尚未保存的修改，返回列表会放弃这些修改，继续？",
        "放弃修改",
        false,
      ))
    ) {
      return;
    }
    onCancel();
  };

  const toggleMember = (relayId: string, checked: boolean) => {
    if (checked) {
      const ch = channels.find((c) => c.id === relayId);
      const defaultWeight = Math.max(1, ch?.weight ?? 1);
      setMemberWeightInputs((prev) => ({ ...prev, [relayId]: String(defaultWeight) }));
      setMemberWeightErrors((prev) => {
        if (!prev[relayId]) return prev;
        const next = { ...prev };
        delete next[relayId];
        return next;
      });
    } else {
      setMemberWeightInputs((prev) => {
        if (!(relayId in prev)) return prev;
        const next = { ...prev };
        delete next[relayId];
        return next;
      });
      setMemberWeightErrors((prev) => {
        if (!(relayId in prev)) return prev;
        const next = { ...prev };
        delete next[relayId];
        return next;
      });
    }
    setDraft((prev) => {
      if (checked) {
        if (prev.members.some((m) => m.relayId === relayId)) return prev;
        const ch = channels.find((c) => c.id === relayId);
        return {
          ...prev,
          members: [...prev.members, { relayId, weight: Math.max(1, ch?.weight ?? 1) }],
        };
      }
      return {
        ...prev,
        members: prev.members.filter((m) => m.relayId !== relayId),
      };
    });
  };

  const commitMemberWeight = (relayId: string) => {
    const raw = memberWeightInputs[relayId] ?? "";
    const parsed = parsePositiveWeight(raw);
    if (parsed.value === null) {
      setMemberWeightErrors((prev) => ({ ...prev, [relayId]: parsed.error }));
      return;
    }
    const validWeight = parsed.value;
    setMemberWeightErrors((prev) => {
      if (!prev[relayId]) return prev;
      const next = { ...prev };
      delete next[relayId];
      return next;
    });
    setMemberWeightInputs((prev) => ({ ...prev, [relayId]: String(validWeight) }));
    setDraft((prev) => ({
      ...prev,
      members: prev.members.map((m) =>
        m.relayId === relayId ? { ...m, weight: validWeight } : m,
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
    let validatedMembers: AggregateRelayMember[] = draft.members;
    if (draft.strategy === "weightedRoundRobin") {
      const nextWeightErrors: Record<string, string> = {};
      validatedMembers = [];
      for (const member of draft.members) {
        const raw = memberWeightInputs[member.relayId] ?? String(member.weight);
        const parsed = parsePositiveWeight(raw);
        if (parsed.value === null) {
          nextWeightErrors[member.relayId] = parsed.error;
          validatedMembers.push(member);
        } else {
          validatedMembers.push({ ...member, weight: parsed.value });
        }
      }
      if (Object.keys(nextWeightErrors).length > 0) {
        setMemberWeightErrors(nextWeightErrors);
        setErrorText("成员权重必须为大于或等于 1 的整数。");
        return;
      }
      setMemberWeightErrors({});
      setMemberWeightInputs(
        Object.fromEntries(validatedMembers.map((m) => [m.relayId, String(m.weight)])),
      );
    } else {
      setMemberWeightErrors({});
    }
    setErrorText("");
    setSaving(true);
    try {
      await onSave({ ...draft, name, members: validatedMembers });
    } catch {
      // 错误已由 saveSettingsValue 经顶部通知展示，保留当前草稿并避免 Unhandled Rejection。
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
          <Button
            disabled={saving}
            leadingIcon={<ArrowLeft className="h-[1em] w-[1em]" aria-hidden="true" />}
            onClick={() => void handleCancel()}
            size="sm"
            variant="secondary"
          >
            返回列表
          </Button>
        }
      />
      <CardContent>
        <div className="gateway-form-grid">
          <div className="gateway-field">
            <Label htmlFor="gw-agg-name">路由组名称 *</Label>
            <Input
              id="gw-agg-name"
              placeholder="例如：主力容灾池 / 均衡分发组"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
            />
          </div>
          <div className="gateway-field">
            <span className="text-sm font-medium leading-none">调度策略</span>
            <Select<AggregateRelayStrategy>
              id="gw-agg-strategy"
              ariaLabel="选择聚合调度策略"
              menuWidth="trigger"
              options={strategyOptions}
              value={draft.strategy}
              width="full"
              onValueChange={(strategy) => {
                setDraft((prev) => ({ ...prev, strategy }));
                if (strategy !== "weightedRoundRobin") {
                  // 切离权重轮询时将非法权重文本复位为当前合法成员权重并清错，避免隐藏字段阻塞保存。
                  setMemberWeightInputs((prev) => {
                    let changed = false;
                    const next = { ...prev };
                    for (const member of draft.members) {
                      const raw = prev[member.relayId];
                      if (raw !== undefined && parsePositiveWeight(raw).value === null) {
                        next[member.relayId] = String(member.weight);
                        changed = true;
                      }
                    }
                    return changed ? next : prev;
                  });
                  setMemberWeightErrors({});
                  setErrorText((prev) =>
                    prev === "成员权重必须为大于或等于 1 的整数。" ? "" : prev,
                  );
                }
              }}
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
              const memberWeightError = member ? memberWeightErrors[ch.id] : "";
              const memberWeightText = member ? (memberWeightInputs[ch.id] ?? String(member.weight)) : "";
              return (
                <div className="gateway-member-row" key={ch.id}>
                  <label className="gateway-member-check">
                    <Checkbox
                      aria-label={`选择成员渠道 ${ch.name || ch.id}`}
                      checked={Boolean(member)}
                      onCheckedChange={(checked) => toggleMember(ch.id, checked)}
                    />
                    <span className="gateway-member-info">
                      <strong>{ch.name || ch.id}</strong>
                      <small>{ch.baseUrl || "未配置地址"}{!ch.enabled ? "（已停用）" : ""}</small>
                    </span>
                  </label>
                  {member ? (
                    <div className="gateway-member-controls">
                      {draft.strategy === "weightedRoundRobin" ? (
                        <div className="gateway-weight-cell">
                          <label className="gateway-weight-inline">
                            <span>权重</span>
                            <Input
                              aria-label={`${ch.name || ch.id} 权重`}
                              compact
                              inputMode="numeric"
                              invalid={Boolean(memberWeightError)}
                              size="sm"
                              style={{ width: "calc(68 * var(--ui-narrow-unit, 1px))" }}
                              type="text"
                              value={memberWeightText}
                              widthPreset="full"
                              onBlur={() => commitMemberWeight(ch.id)}
                              onChange={(event) => {
                                const nextText = event.currentTarget.value;
                                setMemberWeightInputs((prev) => ({ ...prev, [ch.id]: nextText }));
                                if (memberWeightError && parsePositiveWeight(nextText).value !== null) {
                                  setMemberWeightErrors((prev) => {
                                    const next = { ...prev };
                                    delete next[ch.id];
                                    return next;
                                  });
                                }
                              }}
                            />
                          </label>
                          {memberWeightError ? (
                            <small className="gateway-inline-error" role="alert">
                              {memberWeightError}
                            </small>
                          ) : null}
                        </div>
                      ) : null}
                      <Button
                        disabled={memberIdx <= 0}
                        onClick={() => moveMember(memberIdx, -1)}
                        size="sm"
                        variant="secondary"
                      >
                        上移
                      </Button>
                      <Button
                        disabled={memberIdx >= draft.members.length - 1}
                        onClick={() => moveMember(memberIdx, 1)}
                        size="sm"
                        variant="secondary"
                      >
                        下移
                      </Button>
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
          <Button disabled={saving} onClick={() => void handleCancel()} variant="secondary">
            取消
          </Button>
          <Button
            aria-label={saving ? "正在保存聚合路由" : undefined}
            leadingIcon={<Save className="h-[1em] w-[1em]" aria-hidden="true" />}
            loading={saving}
            onClick={() => void handleSave()}
            variant="primary"
          >
            保存聚合路由
          </Button>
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
  pendingProxyToggles,
  savingProxyConfig = false,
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
  pendingProxyToggles?: Partial<Record<ProxyToggleKey, boolean>>;
  savingProxyConfig?: boolean;
  onFormChange: (value: BackendSettings) => void;
  actions: Actions;
}) {
  const selectedEntry = detail?.entry && detail.entry.id === selectedId ? detail.entry : null;
  const entries = logs?.entries ?? [];
  const [page, setPage] = useState(1);
  const [modelFilter, setModelFilter] = useState("");
  const [logFilter, setLogFilter] = useState<"high" | "">("");
  const formRef = useRef(form);
  formRef.current = form;
  const toggleLockRef = useRef(false);
  const detailTriggerRef = useRef<HTMLButtonElement | null>(null);

  // 按内容签名稳定缓存模型筛选列表，确保 10 秒轮询在模型集合未变化时保持引用不变，避免展开中的下拉菜单重建闪烁。
  const modelOptionsKey = useMemo(() => {
    const unique = Array.from(
      new Set(entries.map(proxyLogDisplayModel).filter((m): m is string => Boolean(m))),
    ).sort((a, b) => a.localeCompare(b));
    return JSON.stringify(unique);
  }, [entries]);
  const modelOptions = useMemo<string[]>(
    () => JSON.parse(modelOptionsKey) as string[],
    [modelOptionsKey],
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
    // 同步锁拦截三开关同帧连点竞态，并受 savingProxyConfig（含顶栏启动代理互斥态）约束。
    if (savingProxyConfig || toggleLockRef.current) return;
    toggleLockRef.current = true;
    const next = { ...formRef.current, ...patch };
    onFormChange(next);
    void actions.saveSettingsValue(next, false, false, patch).finally(() => {
      toggleLockRef.current = false;
    });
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

  const modelSelectOptions = useMemo<SelectOption[]>(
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
                <Switch
                  aria-label="随 Elves 启动"
                  checked={form.localProxyStartupEnabled}
                  disabled={savingProxyConfig}
                  loading={Boolean(pendingProxyToggles?.localProxyStartupEnabled)}
                  onCheckedChange={(checked) =>
                    toggleProxyOption({ localProxyStartupEnabled: checked })
                  }
                />
                <span>随 Elves 启动</span>
              </label>
              {/* 用户要求将“启用本地代理”开关从渠道管理页调整到本页“局域网代理”左侧，统一采用 @elves/ui Switch。 */}
              <label
                className="proxy-inline-toggle"
                data-tooltip="开启后，127.0.0.1:45221 按当前生效的上游渠道或聚合路由转发请求。"
              >
                <Switch
                  aria-label="启用本地代理"
                  checked={form.relayProfilesEnabled}
                  disabled={savingProxyConfig}
                  loading={Boolean(pendingProxyToggles?.relayProfilesEnabled)}
                  onCheckedChange={(checked) =>
                    toggleProxyOption({ relayProfilesEnabled: checked })
                  }
                />
                <span>启用本地代理</span>
              </label>
              <label
                className="proxy-inline-toggle"
                data-tooltip="开启后允许同局域网设备访问模型代理端点（Responses / Chat / Anthropic / Models）。"
              >
                <Switch
                  aria-label="局域网代理"
                  checked={form.lanProxyEnabled}
                  disabled={savingProxyConfig}
                  loading={Boolean(pendingProxyToggles?.lanProxyEnabled)}
                  onCheckedChange={(checked) =>
                    toggleProxyOption({ lanProxyEnabled: checked })
                  }
                />
                <span>局域网代理</span>
              </label>
              <Button
                leadingIcon={<RefreshCw className="h-[1em] w-[1em]" aria-hidden="true" />}
                onClick={() => {
                  void Promise.all([
                    actions.refreshLocalProxyStatus(),
                    actions.refreshLocalProxyLogs(),
                  ]);
                }}
                size="sm"
                variant="primary"
              >
                刷新
              </Button>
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
              <Select
                id="proxy-log-model-filter"
                ariaLabel="按模型筛选"
                className="proxy-log-filter-select"
                menuWidth={320}
                options={modelSelectOptions}
                searchLabel="搜索日志模型"
                searchMode="auto"
                searchPlaceholder="搜索模型名称…"
                size="sm"
                value={modelFilter}
                width="full"
                onValueChange={(next) => setModelFilter(next)}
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
            <StateBlock
              className="mb-3"
              density="compact"
              kind="error"
              title={logs ? "刷新失败，当前显示上次成功读取的数据" : "日志读取失败，请重试"}
              description={logsError}
            />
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
                        {entry.layeredCompactionTriggered ? (
                          <Badge size="sm" variant="info">
                            分层压缩
                          </Badge>
                        ) : entry.compactionRequested ? (
                          <Badge size="sm" variant="neutral">
                            上下文压缩
                          </Badge>
                        ) : null}
                        {entry.independentCompactionModel ? (
                          <Badge
                            data-tooltip={`本次压缩由独立模型 ${entry.independentCompactionModel} 执行`}
                            size="sm"
                            variant="accent"
                          >
                            压缩模型 · {entry.independentCompactionModel}
                          </Badge>
                        ) : null}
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
                    <Button
                      aria-label={loadingDetailId === entry.id ? "正在读取日志详情" : undefined}
                      loading={loadingDetailId === entry.id}
                      size="sm"
                      variant={selectedId === entry.id ? "primary" : "secondary"}
                      onClick={(event) => {
                        // 记住触发按钮引用，详情异步加载导致按钮短暂 disabled 后仍可在弹窗关闭时准确恢复焦点。
                        detailTriggerRef.current = event.currentTarget;
                        void actions.loadLocalProxyLogDetail(entry.id);
                      }}
                    >
                      查看
                    </Button>
                  </div>
                ))}
              </>
            ) : (
              <StateBlock
                density="default"
                kind={entries.length ? "no-results" : logsError ? "error" : "empty"}
                title={
                  entries.length
                    ? "没有符合筛选条件的请求日志"
                    : logsError
                      ? "日志暂时不可用"
                      : "暂无代理请求日志"
                }
                description={
                  entries.length
                    ? "调整当前模型或推理筛选条件后重试。"
                    : logsError
                      ? "请刷新重试，或检查本地代理运行状态。"
                      : "启用本地代理并指向 127.0.0.1:45221 后，请求会记录在这里。"
                }
                actions={
                  entries.length ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setModelFilter("");
                        setLogFilter("");
                        setPage(1);
                      }}
                    >
                      清除筛选条件
                    </Button>
                  ) : logsError ? (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => void actions.refreshLocalProxyLogs()}
                    >
                      重试读取
                    </Button>
                  ) : undefined
                }
              />
            )}
          </div>
          <div className="proxy-log-footer">
            <div className="proxy-log-pagination" aria-label="请求日志分页">
              <Button disabled={page <= 1} onClick={() => setPage(1)} size="sm" variant="secondary">
                首页
              </Button>
              <Button
                disabled={page <= 1}
                onClick={() => setPage((c) => Math.max(1, c - 1))}
                size="sm"
                variant="secondary"
              >
                上一页
              </Button>
              <span>{`第 ${page} / ${totalPages} 页`}</span>
              <Button
                disabled={page >= totalPages}
                onClick={() => setPage((c) => Math.min(totalPages, c + 1))}
                size="sm"
                variant="secondary"
              >
                下一页
              </Button>
            </div>
            <Toolbar>
              <Button
                leadingIcon={<RefreshCw className="h-[1em] w-[1em]" aria-hidden="true" />}
                onClick={() => void actions.refreshLocalProxyLogs()}
                variant="primary"
              >
                刷新日志
              </Button>
              <Button
                leadingIcon={<Trash2 className="h-[1em] w-[1em]" aria-hidden="true" />}
                variant="secondary"
                onClick={() => void actions.clearLocalProxyLogs()}
              >
                清空日志
              </Button>
            </Toolbar>
          </div>
        </CardContent>
      </Panel>

      {selectedEntry ? (
        <LocalProxyLogDetailDialog
          entry={selectedEntry}
          returnFocus={detailTriggerRef}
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
  returnFocus,
  onClose,
  onCopyRequest,
  onCopyResponse,
}: {
  entry: LocalProxyLogDetail;
  returnFocus?: { readonly current: HTMLElement | null } | HTMLElement | null;
  onClose: () => void;
  onCopyRequest: (text?: string) => Promise<void>;
  onCopyResponse: (text?: string) => Promise<void>;
}) {
  const [responseView, setResponseView] = useState<"full" | "precompaction">("full");
  const [responseFormat, setResponseFormat] = useState<"summary" | "raw">("summary");
  useEffect(() => {
    setResponseView("full");
    setResponseFormat("summary");
  }, [entry.id]);

  const layeredCompactionBeforeBody = entry.layeredCompactionBeforeResponseBody?.trim() || "";
  const hasLayeredCompactionView = Boolean(
    entry.layeredCompactionTriggered && layeredCompactionBeforeBody,
  );
  const activeResponseBody =
    hasLayeredCompactionView && responseView === "precompaction"
      ? layeredCompactionBeforeBody
      : entry.responseBody;

  const formattedRequestViewBody = formatProxyBody(entry.requestBody);
  const responseBodyView = useMemo(
    () => readProxyResponseBody(activeResponseBody),
    [activeResponseBody],
  );
  const formattedResponseViewBody = responseBodyView.formatted;
  const displayedResponseBody = responseBodyView.summary
    ? responseFormat === "raw"
      ? activeResponseBody
      : responseBodyView.summary
    : formattedResponseViewBody;

  const tokenUsage = useMemo(
    () => readProxyTokenUsage(readProxyResponseBody(entry.responseBody).formatted),
    [entry.responseBody],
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

  return (
    <DialogRoot
      open
      disablePointerDismissal={false}
      onOpenChange={(nextOpen, eventDetails) => {
        if (nextOpen) return;
        if (shouldDeferEscapeToTooltip(eventDetails)) {
          eventDetails.cancel();
          return;
        }
        onClose();
      }}
    >
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport>
          <DialogPopup
            ref={focusDialogOnMount}
            aria-labelledby="proxy-log-detail-title"
            finalFocus={() => {
              const target =
                returnFocus && typeof returnFocus === "object" && "current" in returnFocus
                  ? returnFocus.current
                  : returnFocus;
              return target && target.isConnected ? target : true;
            }}
            className="flex w-[min(560px,calc(100vw-32px))] max-h-[min(84dvh,720px)] flex-col overflow-hidden proxy-log-detail-modal"
          >
            <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-[18px] py-3.5 proxy-log-detail-head">
              <div className="min-w-0 flex-1">
                <div className="proxy-detail-title-block">
                  <div className="proxy-detail-title-row">
                    <DialogTitle id="proxy-log-detail-title" className="m-0 text-[15px] font-semibold leading-[1.35] text-fg">
                      请求详情
                    </DialogTitle>
                    <span className={localProxyStatusCodeClass(entry)}>
                      {formatLocalProxyStatusCode(entry)}
                    </span>
                    <span className="proxy-detail-endpoint" data-tooltip={entry.endpoint || entry.path}>
                      {entry.endpoint || entry.path}
                    </span>
                  </div>
                </div>
              </div>
              <DialogClose
                render={
                  <Button
                    aria-label="关闭请求详情"
                    className="text-[16px]"
                    data-tooltip="关闭请求详情"
                    iconOnly
                    size="sm"
                    variant="ghost"
                  />
                }
              >
                <X size={16} aria-hidden="true" />
              </DialogClose>
            </header>
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-[18px] py-4 proxy-log-detail-body">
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
            {entry.independentCompactionModel ? (
              <span>
                独立压缩模型：{entry.independentCompactionModel}
                {entry.independentCompactionUsage === "default"
                  ? "（默认使用）"
                  : entry.independentCompactionUsage === "cacheMiss"
                    ? "（缓存失效时使用）"
                    : ""}
              </span>
            ) : null}
            {entry.layeredCompactionTriggered ? (
              <span>
                分层保留：
                {typeof entry.layeredCompactionRetainedItems === "number"
                  ? `${entry.layeredCompactionRetainedItems} 项`
                  : "已启用"}
                {typeof entry.layeredCompactionRetainedChars === "number"
                  ? ` · ${entry.layeredCompactionRetainedChars.toLocaleString()} 字符`
                  : ""}
                {typeof entry.layeredCompactionRetainTokens === "number"
                  ? `（目标 ${entry.layeredCompactionRetainTokens.toLocaleString()} token）`
                  : ""}
              </span>
            ) : null}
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
                <div className="proxy-detail-pane-actions">
                  <Button
                    aria-label="复制请求"
                    leadingIcon={<Copy className="h-[1em] w-[1em]" aria-hidden="true" />}
                    size="sm"
                    variant="secondary"
                    onClick={() => void onCopyRequest(formattedRequestViewBody)}
                  >
                    复制
                  </Button>
                </div>
              </div>
              <JsonViewer text={formattedRequestViewBody} label="请求 JSON 查看器" onCopy={onCopyRequest} />
            </div>
            <div className="proxy-detail-pane">
              <div className="proxy-detail-pane-head">
                <span>完整返回</span>
                <div className="proxy-detail-pane-actions">
                  {hasLayeredCompactionView ? (
                    <Segmented
                      ariaLabel="分层压缩前后对比"
                      options={[
                        { value: "full", label: "最终返回" },
                        { value: "precompaction", label: "压缩前摘要" },
                      ]}
                      size="sm"
                      value={responseView}
                      onValueChange={setResponseView}
                    />
                  ) : null}
                  {responseBodyView.summary ? (
                    <Segmented
                      ariaLabel="返回展示方式"
                      options={[
                        { value: "summary", label: "汇总" },
                        { value: "raw", label: "原始事件" },
                      ]}
                      size="sm"
                      value={responseFormat}
                      onValueChange={setResponseFormat}
                    />
                  ) : null}
                  <Button
                    aria-label="复制返回"
                    leadingIcon={<Copy className="h-[1em] w-[1em]" aria-hidden="true" />}
                    size="sm"
                    variant="secondary"
                    onClick={() => void onCopyResponse(displayedResponseBody)}
                  >
                    复制
                  </Button>
                </div>
              </div>
              <JsonViewer text={displayedResponseBody} label="返回 JSON 查看器" onCopy={onCopyResponse} />
            </div>
          </div>
        </div>
            </div>
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}

// ---------- 上下文压缩（恢复旧代理管理器自定义上下文压缩，全面采用 @elves/ui 公共组件） ----------

const COMPACTION_MODEL_FAMILIES: ReadonlyArray<{
  value: LayeredCompactionModelFamily;
  label: string;
  hint: string;
}> = [
  { value: "gpt", label: "GPT 系列", hint: "会话模型为 GPT / o 系列 / Codex 时使用" },
  { value: "claude", label: "Claude 系列", hint: "会话模型为 Claude 系列时使用" },
  { value: "other", label: "其他模型", hint: "DeepSeek / GLM / Gemini / Kimi 等其他模型时使用" },
];

const COMPACTION_CUSTOM_MODEL_OPTION = "__custom_compaction_model__";

function parseStrictRetainTokens(raw: string): { value: number | null; error: string } {
  // 允许粘贴带空白与千分位逗号的整数（如 "64,000"），拒绝小数、科学计数法（如 "3e4"）及越界值，不静默改数落盘。
  const cleaned = raw.trim().replace(/,/g, "");
  if (!cleaned) {
    return {
      value: null,
      error: `请输入 ${COMPACTION_MIN_RETAIN_TOKENS.toLocaleString()}–${COMPACTION_MAX_RETAIN_TOKENS.toLocaleString()} 之间的整数。`,
    };
  }
  if (!/^\d+$/.test(cleaned)) {
    return {
      value: null,
      error: "仅支持输入整数（可包含千分位逗号），不支持小数或科学计数法。",
    };
  }
  const parsed = Number(cleaned);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < COMPACTION_MIN_RETAIN_TOKENS ||
    parsed > COMPACTION_MAX_RETAIN_TOKENS
  ) {
    return {
      value: null,
      error: `保留目标须在 ${COMPACTION_MIN_RETAIN_TOKENS.toLocaleString()}–${COMPACTION_MAX_RETAIN_TOKENS.toLocaleString()} token 之间。`,
    };
  }
  return { value: parsed, error: "" };
}

function readPersistedPromptOverride(failure: unknown): string | null {
  if (!failure || typeof failure !== "object") return null;
  const payload = (failure as { payload?: unknown }).payload;
  if (!payload || typeof payload !== "object") return null;
  const persistedSettings = (payload as { settings?: unknown }).settings;
  if (!persistedSettings || typeof persistedSettings !== "object" || Array.isArray(persistedSettings)) {
    return null;
  }
  const value = (persistedSettings as Record<string, unknown>).layeredCompactionPromptOverride;
  return typeof value === "string" ? value : null;
}

export function CompactionScreen({
  settings,
  activeRelayModels,
  loadingRelayModels,
  relayModelsError,
  form,
  onFormChange: _onFormChange,
  onDirtyChange,
  actions,
}: {
  settings: SettingsResult | null;
  activeRelayModels: ActiveRelayModelsResult | null;
  loadingRelayModels: boolean;
  relayModelsError?: string | null;
  form: BackendSettings;
  onFormChange?: (value: BackendSettings) => void;
  onDirtyChange?: (dirty: boolean) => void;
  actions: Actions;
}) {
  const [retainTokensInput, setRetainTokensInput] = useState(
    String(form.layeredCompactionRetainTokens),
  );
  const [retainTokensError, setRetainTokensError] = useState("");
  const [promptDraft, setPromptDraft] = useState(form.layeredCompactionPromptOverride);
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [showDefaultPrompt, setShowDefaultPrompt] = useState(false);
  const [customMode, setCustomMode] = useState<Record<LayeredCompactionModelFamily, boolean>>({
    gpt: false,
    claude: false,
    other: false,
  });
  const [modelDrafts, setModelDrafts] = useState<LayeredCompactionModels>({
    ...form.layeredCompactionModels,
  });
  const [focusedFamily, setFocusedFamily] = useState<LayeredCompactionModelFamily | null>(null);
  const formRef = useRef(form);
  formRef.current = form;
  const focusedFamilyRef = useRef<LayeredCompactionModelFamily | null>(null);
  focusedFamilyRef.current = focusedFamily;
  const retainTokensInputRef = useRef(retainTokensInput);
  retainTokensInputRef.current = retainTokensInput;
  const promptDraftRef = useRef(promptDraft);
  promptDraftRef.current = promptDraft;
  const modelDraftsRef = useRef<LayeredCompactionModels>(modelDrafts);
  modelDraftsRef.current = modelDrafts;
  const prevSavedRetainTokensRef = useRef(form.layeredCompactionRetainTokens);
  const prevSavedPromptRef = useRef(form.layeredCompactionPromptOverride);
  const prevSavedModelsRef = useRef<LayeredCompactionModels>({ ...form.layeredCompactionModels });
  const prevChannelModelsCountRef = useRef<number>(activeRelayModels?.models?.length ?? 0);

  // 仅在保留目标非脏（或等价于新落盘值）时同步外部更新，避免轮询或写盘失败冲掉用户草稿。
  useEffect(() => {
    const prevSaved = prevSavedRetainTokensRef.current;
    const nextSaved = form.layeredCompactionRetainTokens;
    prevSavedRetainTokensRef.current = nextSaved;
    if (prevSaved === nextSaved) return;
    const normalizedDraft = retainTokensInputRef.current.trim().replace(/,/g, "");
    if (normalizedDraft === String(prevSaved) || normalizedDraft === String(nextSaved)) {
      setRetainTokensInput(String(nextSaved));
      setRetainTokensError("");
    }
  }, [form.layeredCompactionRetainTokens]);

  // 隐藏保留目标输入框时复位未提交输入与错误，避免不可见字段阻塞切页确认。
  useEffect(() => {
    if (!form.layeredCompactionEnabled || !form.layeredCompactionRetainRecentRoundEnabled) {
      setRetainTokensInput(String(formRef.current.layeredCompactionRetainTokens));
      setRetainTokensError("");
    }
  }, [form.layeredCompactionEnabled, form.layeredCompactionRetainRecentRoundEnabled]);

  // 仅在提示词草稿非脏（或归一化后等价于新落盘值）时同步外部更新，避免打断正在编辑的草稿。
  useEffect(() => {
    const prevSaved = prevSavedPromptRef.current;
    const nextSaved = form.layeredCompactionPromptOverride;
    prevSavedPromptRef.current = nextSaved;
    if (prevSaved === nextSaved) return;
    const currentDraft = promptDraftRef.current;
    const currentNormalized = currentDraft.trim() ? currentDraft : "";
    if (currentDraft === prevSaved || currentNormalized === nextSaved) {
      setPromptDraft(nextSaved);
    }
  }, [form.layeredCompactionPromptOverride]);

  // 按家族增量同步外部已保存模型值：仅在对应家族草稿非脏且未聚焦时覆盖，避免保存失败或并发编辑被冲掉。
  useEffect(() => {
    const prev = prevSavedModelsRef.current;
    const next = form.layeredCompactionModels;
    const changedFamilies = COMPACTION_MODEL_FAMILIES.map((f) => f.value).filter(
      (family) => prev[family] !== next[family],
    );
    if (changedFamilies.length > 0) {
      setModelDrafts((current) => {
        let changed = false;
        const updated = { ...current };
        for (const family of changedFamilies) {
          const currentDraft = current[family];
          const isClean = currentDraft === prev[family] || currentDraft.trim() === next[family];
          if (isClean && focusedFamilyRef.current !== family && updated[family] !== next[family]) {
            updated[family] = next[family];
            changed = true;
          }
        }
        return changed ? updated : current;
      });
    }
    prevSavedModelsRef.current = { ...next };
  }, [
    form.layeredCompactionModels.gpt,
    form.layeredCompactionModels.claude,
    form.layeredCompactionModels.other,
  ]);

  useEffect(() => {
    if (!form.layeredCompactionEnabled || !form.layeredCompactionModelOverrideEnabled) {
      setModelDrafts({ ...formRef.current.layeredCompactionModels });
    }
  }, [form.layeredCompactionEnabled, form.layeredCompactionModelOverrideEnabled]);

  const channelModelsKey = useMemo(
    () => JSON.stringify(activeRelayModels?.models ?? []),
    [activeRelayModels?.models],
  );
  const channelModels = useMemo<string[]>(
    () => JSON.parse(channelModelsKey) as string[],
    [channelModelsKey],
  );

  // 首次进入页面时 /v1/models 异步返回：若某家族手动输入框正聚焦或已有未提交修改，
  // 立即锁定 customMode[family]=true，确保输入框绝不在同帧被卸载丢焦。
  useEffect(() => {
    const prevCount = prevChannelModelsCountRef.current;
    prevChannelModelsCountRef.current = channelModels.length;
    if (prevCount === 0 && channelModels.length > 0) {
      setCustomMode((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const { value: family } of COMPACTION_MODEL_FAMILIES) {
          const isFocused = focusedFamilyRef.current === family;
          const isModified =
            modelDraftsRef.current[family] !== (formRef.current.layeredCompactionModels[family] || "");
          if ((isFocused || isModified) && !next[family]) {
            next[family] = true;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [channelModels.length]);

  const activeRouteName = useMemo(() => {
    if (activeRelayModels?.activeRouteName) return activeRelayModels.activeRouteName;
    const agg = form.aggregateRelayProfiles.find((g) => g.id === form.activeAggregateRelayId);
    if (agg) return `聚合 · ${agg.name}`;
    const single =
      form.relayProfiles.find((p) => p.id === form.activeRelayId) ??
      form.relayProfiles.find((p) => p.enabled && p.baseUrl.trim());
    return single?.name || "";
  }, [activeRelayModels?.activeRouteName, form]);

  // 不在落盘确认前乐观修改 form，改为直接提交 saveSettingsValue 并由后端落盘响应推进状态，
  // 确保写盘失败或版本冲突时完整保留 retainTokensInput、promptDraft 与 modelDrafts。
  const persistPatch = (patch: Partial<BackendSettings>, silent = false) => {
    const next = { ...formRef.current, ...patch };
    void actions.saveSettingsValue(next, silent, false, patch);
  };

  const commitRetainTokens = (): boolean => {
    const { value, error } = parseStrictRetainTokens(retainTokensInput);
    if (value === null) {
      setRetainTokensError(error);
      return false;
    }
    setRetainTokensError("");
    setRetainTokensInput(String(value));
    if (value !== formRef.current.layeredCompactionRetainTokens) {
      persistPatch({ layeredCompactionRetainTokens: value });
    }
    return true;
  };

  const saveFamilyModel = (family: LayeredCompactionModelFamily, nextModel: string) => {
    const trimmed = nextModel.trim();
    const latestModels = formRef.current.layeredCompactionModels;
    if (trimmed === latestModels[family]) return;
    persistPatch({
      layeredCompactionModels: {
        ...latestModels,
        [family]: trimmed,
      },
      layeredCompactionModel: "",
    });
  };

  const commitFamilyModel = (family: LayeredCompactionModelFamily, rawValue: string) => {
    const trimmed = rawValue.trim();
    // 失焦后始终回显去首尾空白的受控文本，避免值未变时输入框残留空白。
    setModelDrafts((prev) => (prev[family] === trimmed ? prev : { ...prev, [family]: trimmed }));
    // 清空或输入了渠道列表内已存在的模型名时，自动复位 customMode 使下拉与实际选择一致。
    if (!trimmed || channelModels.includes(trimmed)) {
      setCustomMode((prev) => (prev[family] ? { ...prev, [family]: false } : prev));
    }
    saveFamilyModel(family, trimmed);
  };

  const defaultPrompt = settings?.layeredCompactionDefaultPrompt?.trim() || "";
  const promptTrimmed = promptDraft.trim();
  const savedPromptTrimmed = form.layeredCompactionPromptOverride.trim();
  const promptDirty = promptDraft !== form.layeredCompactionPromptOverride;
  const usingCustomPrompt = Boolean(savedPromptTrimmed);

  const retainVisible =
    form.layeredCompactionEnabled && form.layeredCompactionRetainRecentRoundEnabled;
  const retainTokensDirty =
    retainVisible &&
    (Boolean(retainTokensError) ||
      retainTokensInput.trim().replace(/,/g, "") !== String(form.layeredCompactionRetainTokens));
  const modelsVisible =
    form.layeredCompactionEnabled && form.layeredCompactionModelOverrideEnabled;
  const familyModelsDirty =
    modelsVisible &&
    COMPACTION_MODEL_FAMILIES.some(
      ({ value: family }) => modelDrafts[family] !== form.layeredCompactionModels[family],
    );
  const pageDirty = promptDirty || retainTokensDirty || familyModelsDirty;

  useEffect(() => {
    onDirtyChange?.(pageDirty);
  }, [pageDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  const savePromptOverride = async () => {
    if (savingPrompt) return;
    setSavingPrompt(true);
    const normalized = promptTrimmed ? promptDraft : "";
    const patch: Partial<BackendSettings> = { layeredCompactionPromptOverride: normalized };
    const next = { ...formRef.current, ...patch };
    try {
      // 不在落盘确认前乐观改写 form，写盘失败或版本冲突时完整保留 promptDraft。
      await actions.saveSettingsValue(next, false, true, patch);
      // 显式同步归一化结果（如纯空白输入保存后归一为 ""），防止 form 未变造成脏态卡死。
      setPromptDraft(normalized);
    } catch (failure) {
      // 当“配置已落盘但代理同步失败”（后端返回 status="failed" + 已保存 settings）时，
      // 若落盘后的 layeredCompactionPromptOverride === normalized，同步草稿为 normalized，避免纯空白输入导致脏态卡死。
      const persistedPrompt = readPersistedPromptOverride(failure);
      if (persistedPrompt !== null && persistedPrompt === normalized) {
        setPromptDraft(normalized);
      }
    } finally {
      setSavingPrompt(false);
    }
  };

  const resetPromptToDefault = async () => {
    if (savingPrompt || (!usingCustomPrompt && !promptDraft)) return;
    if (
      !(await requestConfirm(
        "恢复默认压缩提示词",
        "清空当前自定义提示词并恢复使用 Elves 内置默认上下文压缩提示词？",
        "恢复默认",
        false,
      ))
    ) {
      return;
    }
    // 若已保存值本就为空，仅清空本地未保存草稿，不触发冗余写盘。
    if (formRef.current.layeredCompactionPromptOverride === "") {
      setPromptDraft("");
      return;
    }
    setSavingPrompt(true);
    const patch: Partial<BackendSettings> = { layeredCompactionPromptOverride: "" };
    const next = { ...formRef.current, ...patch };
    try {
      await actions.saveSettingsValue(next, false, true, patch);
      setPromptDraft("");
    } catch (failure) {
      if (readPersistedPromptOverride(failure) === "") {
        setPromptDraft("");
      }
    } finally {
      setSavingPrompt(false);
    }
  };

  const loadDefaultPromptToEditor = async () => {
    if (savingPrompt) return;
    if (
      promptDirty &&
      promptTrimmed &&
      promptDraft !== defaultPrompt &&
      !(await requestConfirm(
        "覆盖当前未保存草稿",
        "编辑器中已有尚未保存的自定义提示词，载入内置默认提示词会覆盖当前草稿，继续？",
        "继续载入",
        false,
      ))
    ) {
      return;
    }
    setPromptDraft(defaultPrompt);
    setShowDefaultPrompt(false);
  };

  const selectOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: "使用会话原模型（不覆盖）" },
      ...channelModels.map((model) => ({ value: model, label: model })),
      { value: COMPACTION_CUSTOM_MODEL_OPTION, label: "手动输入自定义模型名称…" },
    ],
    [channelModels],
  );

  const compactionEnabled = form.layeredCompactionEnabled;

  return (
    <>
      {/* 卡片 1：本地上下文压缩总开关与最近一轮保留策略 */}
      <Panel>
        <CardHead
          title="本地上下文压缩"
          detail="通过本地协议代理接管摘要生成与格式校验，支持保留最近一轮原始记录，避免长对话压缩后丢失近期工具配对与指代"
          actions={
            <>
              <Badge
                dot={compactionEnabled}
                size="sm"
                variant={compactionEnabled ? "success" : "neutral"}
              >
                {compactionEnabled ? "已启用" : "未启用"}
              </Badge>
              <label
                className="proxy-inline-toggle"
                data-tooltip="开启后，本地代理拦截传统 Codex 压缩及跨协议压缩请求，应用自定义提示词、摘要校验与可选分层保留。"
              >
                <Switch
                  aria-label="启用本地上下文压缩"
                  checked={compactionEnabled}
                  onCheckedChange={(checked) =>
                    persistPatch({ layeredCompactionEnabled: checked })
                  }
                />
                <span>启用本地上下文压缩</span>
              </label>
            </>
          }
        />
        <CardContent>
          <div className="compaction-option-list">
            <div className={`compaction-option-row ${compactionEnabled ? "" : "disabled"}`}>
              <div className="compaction-option-copy">
                <strong>保留最近一轮原始记录</strong>
                <small>
                  压缩时额外保留最近一轮用户、助手和工具调用原始记录，并在下一轮发往上游时自动还原展开。
                </small>
              </div>
              <div className="compaction-option-control">
                <Switch
                  aria-label="保留最近一轮原始记录"
                  checked={form.layeredCompactionRetainRecentRoundEnabled}
                  disabled={!compactionEnabled}
                  onCheckedChange={(checked) =>
                    persistPatch({ layeredCompactionRetainRecentRoundEnabled: checked })
                  }
                />
              </div>
            </div>

            {retainVisible ? (
              <div className="compaction-option-row">
                <div className="compaction-option-copy">
                  <strong>保留目标</strong>
                  <small>
                    范围 {COMPACTION_MIN_RETAIN_TOKENS.toLocaleString()}–
                    {COMPACTION_MAX_RETAIN_TOKENS.toLocaleString()} token，用于控制补回原始记录的长度上限。
                  </small>
                </div>
                <div className="compaction-option-control compaction-option-control--stack">
                  <UnitInput
                    aria-describedby={retainTokensError ? "compaction-retain-tokens-error" : undefined}
                    aria-label="保留最近一轮目标 token 数"
                    inputMode="numeric"
                    invalid={Boolean(retainTokensError)}
                    type="text"
                    unit="token"
                    value={retainTokensInput}
                    width={176}
                    onBlur={() => {
                      commitRetainTokens();
                    }}
                    onChange={(event) => {
                      const nextText = event.currentTarget.value;
                      setRetainTokensInput(nextText);
                      if (retainTokensError) {
                        const checked = parseStrictRetainTokens(nextText);
                        if (checked.value !== null) setRetainTokensError("");
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        if (commitRetainTokens()) {
                          event.currentTarget.blur();
                        }
                      }
                    }}
                  />
                  {retainTokensError ? (
                    <small
                      className="compaction-inline-error"
                      id="compaction-retain-tokens-error"
                      role="alert"
                    >
                      {retainTokensError}
                    </small>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </CardContent>
      </Panel>

      {/* 卡片 2：按模型家族配置独立压缩模型与生效策略 */}
      <Panel>
        <CardHead
          title="独立压缩模型"
          detail="独立压缩模型只用于本地代理压缩；原生 Remote Compaction V2 仍使用会话原模型；独立模型出错时自动回退会话原模型"
          actions={
            <label
              className="proxy-inline-toggle"
              data-tooltip="开启后，可为不同模型家族指定更轻量或高性价比的独立模型执行上下文压缩摘要。"
            >
              <Switch
                aria-label="使用独立压缩模型"
                checked={form.layeredCompactionModelOverrideEnabled}
                disabled={!compactionEnabled}
                onCheckedChange={(checked) =>
                  persistPatch({ layeredCompactionModelOverrideEnabled: checked })
                }
              />
              <span>使用独立压缩模型</span>
            </label>
          }
        />
        <CardContent>
          {!compactionEnabled ? (
            <StateBlock
              density="compact"
              kind="empty"
              title="尚未启用本地上下文压缩"
              description="先开启上方「启用本地上下文压缩」总开关，再配置独立压缩模型与生效方式。"
            />
          ) : !form.layeredCompactionModelOverrideEnabled ? (
            <StateBlock
              density="compact"
              kind="empty"
              title="当前使用会话原模型执行压缩"
              description="开启右上角「使用独立压缩模型」后，可按 GPT / Claude / 其他家族分别指定独立摘要模型。"
            />
          ) : (
            <div className="compaction-option-list">
              <div className="compaction-option-row">
                <div className="compaction-option-copy">
                  <strong>生效方式</strong>
                  <small>
                    {form.layeredCompactionModelUsage === "default"
                      ? "每次本地上下文压缩都优先使用独立压缩模型。"
                      : "仅在当前会话的提示词缓存租约已过期或未知时使用独立压缩模型，缓存仍有效时继续沿用原模型复用缓存。"}
                  </small>
                </div>
                <div className="compaction-option-control">
                  <Segmented
                    ariaLabel="独立压缩模型生效方式"
                    options={[
                      { value: "cacheMiss", label: "缓存失效时使用" },
                      { value: "default", label: "默认使用" },
                    ]}
                    value={form.layeredCompactionModelUsage}
                    onValueChange={(usage) => persistPatch({ layeredCompactionModelUsage: usage })}
                  />
                </div>
              </div>

              <div className="compaction-route-bar">
                <div className="compaction-route-bar-meta">
                  <span>当前生效路由：</span>
                  <strong>{activeRouteName || "尚未配置可用上游渠道"}</strong>
                  <Badge
                    size="sm"
                    variant={
                      loadingRelayModels
                        ? "neutral"
                        : relayModelsError
                          ? "danger"
                          : channelModels.length
                            ? "info"
                            : "neutral"
                    }
                  >
                    {loadingRelayModels
                      ? "正在拉取模型…"
                      : relayModelsError
                        ? "拉取模型失败"
                        : channelModels.length
                          ? `已读取 ${channelModels.length} 个模型`
                          : "未拉取到模型列表，可直接手填"}
                  </Badge>
                </div>
                <Button
                  aria-label={loadingRelayModels ? "正在刷新渠道模型" : undefined}
                  leadingIcon={<RefreshCw className="h-[1em] w-[1em]" aria-hidden="true" />}
                  loading={loadingRelayModels}
                  size="sm"
                  variant="secondary"
                  onClick={() => void actions.refreshActiveRelayModels(true)}
                >
                  刷新渠道模型
                </Button>
              </div>
              {relayModelsError && !loadingRelayModels ? (
                <p className="compaction-route-error" role="alert">
                  {relayModelsError}
                </p>
              ) : null}

              <div className="compaction-family-grid">
                {COMPACTION_MODEL_FAMILIES.map(({ value: family, label, hint }) => {
                  const currentValue = form.layeredCompactionModels[family] || "";
                  const draftValue = modelDrafts[family] ?? "";
                  const effectiveDraftValue = draftValue.trim();
                  const inChannelList = Boolean(
                    effectiveDraftValue && channelModels.includes(effectiveDraftValue),
                  );
                  const keepCustomForFocus = focusedFamily === family;
                  const effectiveCustomMode = customMode[family] || keepCustomForFocus;
                  const showCustomInput =
                    effectiveCustomMode ||
                    (Boolean(effectiveDraftValue) && !inChannelList) ||
                    channelModels.length === 0;
                  const selectValue = !effectiveDraftValue
                    ? effectiveCustomMode
                      ? COMPACTION_CUSTOM_MODEL_OPTION
                      : ""
                    : inChannelList && !effectiveCustomMode
                      ? effectiveDraftValue
                      : COMPACTION_CUSTOM_MODEL_OPTION;

                  return (
                    <div className="compaction-family-field" key={family}>
                      <div className="compaction-family-label">
                        <span>{label}</span>
                        {currentValue ? (
                          <Badge size="sm" variant="accent">
                            已覆盖
                          </Badge>
                        ) : (
                          <Badge size="sm" variant="neutral">
                            跟随原模型
                          </Badge>
                        )}
                      </div>
                      <span className="gateway-field-hint">{hint}</span>
                      {channelModels.length > 0 ? (
                        <Select
                          ariaLabel={`${label}独立压缩模型`}
                          menuWidth={320}
                          options={selectOptions}
                          searchLabel={`搜索 ${label} 独立压缩模型`}
                          searchMode="auto"
                          searchPlaceholder="搜索模型名称…"
                          value={selectValue}
                          width="full"
                          onValueChange={(next) => {
                            if (next === COMPACTION_CUSTOM_MODEL_OPTION) {
                              setCustomMode((prev) => ({ ...prev, [family]: true }));
                              return;
                            }
                            setCustomMode((prev) => ({ ...prev, [family]: false }));
                            setModelDrafts((prev) => ({ ...prev, [family]: next.trim() }));
                            saveFamilyModel(family, next);
                          }}
                        />
                      ) : null}
                      {showCustomInput ? (
                        <Input
                          aria-label={`手动输入${label}独立压缩模型`}
                          placeholder="留空表示使用会话原模型，例如 gpt-5.4-mini"
                          value={draftValue}
                          onFocus={() => {
                            setFocusedFamily(family);
                          }}
                          onChange={(event) => {
                            const nextText = event.currentTarget.value;
                            setModelDrafts((prev) => ({ ...prev, [family]: nextText }));
                          }}
                          onBlur={(event) => {
                            setFocusedFamily((current) => (current === family ? null : current));
                            commitFamilyModel(family, event.currentTarget.value);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.currentTarget.blur();
                            }
                          }}
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </CardContent>
      </Panel>

      {/* 卡片 3：自定义上下文压缩提示词 */}
      <Panel>
        <CardHead
          title="自定义压缩提示词"
          detail="留空时自动使用 Elves 内置默认交接提示词；本地代理会自动附加固定交接前缀与 <summary></summary> 输出格式约束"
          actions={
            <>
              <Badge size="sm" variant={usingCustomPrompt ? "accent" : "neutral"}>
                {usingCustomPrompt ? "已自定义" : "使用内置默认"}
              </Badge>
              {defaultPrompt ? (
                <Button
                  leadingIcon={<FileText className="h-[1em] w-[1em]" aria-hidden="true" />}
                  size="sm"
                  variant="secondary"
                  onClick={() => setShowDefaultPrompt(true)}
                >
                  查看默认提示词
                </Button>
              ) : null}
              <Button
                disabled={savingPrompt || (!usingCustomPrompt && !promptDraft)}
                leadingIcon={<RotateCcw className="h-[1em] w-[1em]" aria-hidden="true" />}
                size="sm"
                variant="secondary"
                onClick={() => void resetPromptToDefault()}
              >
                恢复默认
              </Button>
              <Button
                aria-label={savingPrompt ? "正在保存提示词" : undefined}
                disabled={!promptDirty}
                leadingIcon={<Save className="h-[1em] w-[1em]" aria-hidden="true" />}
                loading={savingPrompt}
                size="sm"
                variant="primary"
                onClick={() => void savePromptOverride()}
              >
                保存提示词
              </Button>
            </>
          }
        />
        <CardContent>
          <div className="compaction-prompt-stack">
            <Textarea
              aria-label="自定义上下文压缩提示词"
              className="compaction-prompt-textarea"
              mono
              placeholder="留空表示使用 Elves 内置默认上下文压缩提示词；填写后仅在开启「启用本地上下文压缩」时生效。"
              readOnly={savingPrompt}
              rows={11}
              value={promptDraft}
              onChange={(event) => setPromptDraft(event.currentTarget.value)}
            />
            <div className="compaction-prompt-foot">
              <span>
                {promptDirty
                  ? "提示词有未保存修改，点击右上角「保存提示词」生效。"
                  : usingCustomPrompt
                    ? `当前已保存自定义提示词（${savedPromptTrimmed.length} 字符），留空保存即可恢复默认。`
                    : "当前未设置覆盖，压缩时将使用 Elves 内置默认提示词。"}
              </span>
              {!compactionEnabled ? (
                <span>提示：请开启「启用本地上下文压缩」总开关，上述提示词才会在压缩时生效。</span>
              ) : null}
            </div>
          </div>
        </CardContent>
      </Panel>

      {showDefaultPrompt ? (
        <ContainerDialog
          open
          className="compaction-default-prompt-modal"
          closeLabel="关闭默认提示词弹窗"
          closeOnBackdropClick
          title="Elves 内置默认上下文压缩提示词"
          footer={
            <>
              <Button
                disabled={savingPrompt}
                size="sm"
                variant="secondary"
                onClick={() => void loadDefaultPromptToEditor()}
              >
                载入到编辑器作为起点
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => setShowDefaultPrompt(false)}
              >
                关闭
              </Button>
            </>
          }
          onOpenChange={(nextOpen, eventDetails) => {
            if (nextOpen) return;
            if (shouldDeferEscapeToTooltip(eventDetails)) {
              eventDetails.cancel();
              return;
            }
            setShowDefaultPrompt(false);
          }}
        >
          <pre className="compaction-default-prompt-pre">{defaultPrompt}</pre>
        </ContainerDialog>
      ) : null}
    </>
  );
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
  const code = entry.errorCode || "";
  if (code.endsWith("_summary_tag_missing")) return "摘要缺少 <summary> 标记";
  if (code.endsWith("_summary_empty")) return "摘要内容为空";
  if (code.endsWith("_no_terminal_response")) return "未收到完整上游响应";
  if (code.endsWith("_not_completed")) return "上游响应未完成";
  if (code.endsWith("_tool_call_output")) return "压缩结果包含工具调用";
  if (entry.error?.trim()) return entry.error.trim().slice(0, 80);
  if (entry.outcome === "failed") return code || "请求失败";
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
