import { ActionInput, ActionInputButton, Badge, Button, Icon, Input, cn } from "@elves/ui";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";
import { SecretActionInput } from "./SecretActionInput";
import {
  type FrpConfig,
  type PrimaryProvider,
  type PrimaryRouteStatus,
  type RemoteAccessSettings,
  SERVICE_WAITING_GUIDANCE,
  type ZrokStatus,
  formatByteSizeMb,
  formatRemoteTimeOnly,
  frpPublicOrigin,
  getFrpBadgeMeta,
  getZrokBadgeMeta,
  isZrokEmail,
  isZrokToken,
  normalizeFrpConfig,
  patchFrpConfigWithAutoOrigin,
  resolveFrpServerBlur,
  resolvePrimaryTabChange,
  validateFixedTunnelName,
} from "./remoteAccessModel";
import {
  REMOTE_FIELD_ERROR_CLASS,
  REMOTE_FIELD_HINT_CLASS,
  REMOTE_FIELD_LABEL_CLASS,
  REMOTE_FRP_PRIMARY_ROW_CLASS,
  REMOTE_SECTION_CLASS,
} from "./remoteAccessStyles";

export interface PrimaryFeedbackState {
  text: string;
  kind: "success" | "warning" | "error";
}

export interface PrimaryTunnelCardProps {
  settings: RemoteAccessSettings;
  serviceConnected: boolean;
  serviceRunning: boolean;
  statusOk: boolean;
  zrok: ZrokStatus | null | undefined;
  primary: PrimaryRouteStatus | null | undefined;
  editingPrimary: PrimaryProvider;
  onEditingPrimaryChange: (next: PrimaryProvider) => void;
  busy: boolean;
  activeAction: string;
  primaryOperation: "test" | "apply" | null;
  primaryFeedback: PrimaryFeedbackState | null;
  openingDirectory: boolean;
  frpConfig: FrpConfig;
  customPublicOrigin: boolean;
  frpToken: string;
  loadedFrpToken: string | undefined;
  frpTokenVisible: boolean;
  onFrpConfigChange: (next: FrpConfig, nextCustomOrigin: boolean, options?: { readonly preserveFeedback?: boolean }) => void;
  onFrpTokenChange: (nextToken: string) => void;
  onFrpTokenVisibleChange: (visible: boolean) => void;
  zrokValue: string;
  fixedNameValue: string;
  onZrokValueChange: (next: string) => void;
  onFixedNameChange: (next: string) => void;
  onZrokAction: () => void;
  onTestZrokUrl: () => void;
  onExecutePrimary: (action: "test" | "apply") => void;
  onOpenFrpDirectory: () => void;
  onCopyText: (value: string, scope: "primary" | "status") => void;
  /** 查看 zrok 主链路时在卡片底部内嵌的 ngrok 第二线路配置区（对齐 6072e9be6 三段分区结构） */
  secondarySlot?: ReactNode;
}

// 用户要求：公网入口主链路面包屑固定按 frp / zrok 顺序展示（frp 在前、zrok 在后）；（LP-0659 按 6072e9be6 恢复）
// 恢复线上基线的下划线 Tab + `/` 分隔符（不采用 Segmented 胶囊框），支持 ArrowLeft / ArrowRight / Home / End 键盘导航；查看表单不改变运行中主链路。
const PRIMARY_PROVIDER_TABS: ReadonlyArray<{
  value: PrimaryProvider;
  label: string;
  tag: string;
  tagTone: "recommend" | "free";
  title: string;
}> = [
  { value: "frp", label: "frp", tag: "⚡️推荐", tagTone: "recommend", title: "查看或编辑 FRP 主链路配置" },
  { value: "zrok", label: "zrok", tag: "免费", tagTone: "free", title: "查看或编辑 zrok 主链路配置" },
];

const NO_SPINNER_NUMBER_CLASS = "[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none";

function PrimaryProviderTabs({ value, disabled, onChange }: { value: PrimaryProvider; disabled: boolean; onChange: (next: PrimaryProvider) => void }) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % PRIMARY_PROVIDER_TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + PRIMARY_PROVIDER_TABS.length) % PRIMARY_PROVIDER_TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = PRIMARY_PROVIDER_TABS.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const target = PRIMARY_PROVIDER_TABS[nextIndex];
    if (!target) return;
    // 按 6072e9be6 恢复（LP-0659）：旧位置 assets/harness/features/remote-access.js:436-457
    const decision = resolvePrimaryTabChange(value, target.value, disabled);
    if (decision.changed) onChange(decision.next);
    buttonRefs.current[nextIndex]?.focus();
  };

  return (
    <div role="tablist" aria-label="主链路配置" className="inline-flex items-center gap-3">
      {PRIMARY_PROVIDER_TABS.map((tab, index) => {
        const selected = tab.value === value;
        return (
          <span key={tab.value} className="inline-flex items-center gap-3">
            {index > 0 ? (
              <span aria-hidden="true" className="text-[0.82rem] text-muted select-none">
                /
              </span>
            ) : null}
            <button
              ref={el => {
                buttonRefs.current[index] = el;
              }}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`remote-primary-panel-${tab.value}`}
              tabIndex={selected ? 0 : -1}
              disabled={disabled}
              title={tab.title}
              onClick={() => {
                const decision = resolvePrimaryTabChange(value, tab.value, disabled);
                if (decision.changed) onChange(decision.next);
              }}
              onKeyDown={event => handleKeyDown(event, index)}
              className={cn(
                // 按 v0.1.3 基线还原（UIP-0055 / UIP-0056）：主链路标签按钮行高为 normal，移除 Tailwind transition 覆盖以沿用 motion-overlays.css 的 background-color/border-color/opacity 0.15s ease。
                "elves-focus-ring inline-flex items-center gap-[5px] rounded-none border-0 border-b-2 bg-transparent px-[1px] pt-1 pb-1.5 text-[length:var(--control-font-size-md,13px)] leading-[normal] cursor-pointer select-none",
                "motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-45",
                selected ? "border-b-accent-solid font-semibold text-fg" : "border-b-transparent font-normal text-muted hover:enabled:text-fg",
              )}
            >
              <span>{tab.label}</span>
              <span
                className={cn(
                  "inline-flex items-center rounded-full border px-1.5 py-0.5 text-[0.68rem] font-semibold leading-[1.2] whitespace-nowrap",
                  tab.tagTone === "recommend"
                    ? "border-[rgba(217,119,6,0.32)] bg-[rgba(217,119,6,0.12)] text-[#d97706]"
                    : "border-[color-mix(in_srgb,var(--green)_35%,transparent)] bg-[color-mix(in_srgb,var(--green)_12%,transparent)] text-success-text",
                )}
              >
                {tab.tag}
              </span>
            </button>
          </span>
        );
      })}
    </div>
  );
}

interface FrpTunnelPanelProps {
  frpConfig: FrpConfig;
  customPublicOrigin: boolean;
  frpToken: string;
  frpTokenVisible: boolean;
  primaryPending: boolean;
  computedOrigin: string;
  onFrpConfigChange: (next: FrpConfig, nextCustomOrigin: boolean, options?: { readonly preserveFeedback?: boolean }) => void;
  onFrpTokenChange: (nextToken: string) => void;
  onFrpTokenVisibleChange: (visible: boolean) => void;
  onCopyText: (value: string, scope: "primary" | "status") => void;
}

// 遵循产品规范：第一行按 服务器地址 → Token → 服务端口(100px) → 公网映射端口(100px) 排列。
function FrpTunnelPanel({
  frpConfig,
  customPublicOrigin,
  frpToken,
  frpTokenVisible,
  primaryPending,
  computedOrigin,
  onFrpConfigChange,
  onFrpTokenChange,
  onFrpTokenVisibleChange,
  onCopyText,
}: FrpTunnelPanelProps) {
  // 用户要求：FRP 固定公网地址输入框在聚焦编辑期允许全选退格清空后重新输入，
  // 不得在清空瞬间强行回填自动推导地址打断输入；失焦留空后再预览自动推导结果。
  const [originFocused, setOriginFocused] = useState(false);
  const [originDraft, setOriginDraft] = useState(frpConfig.publicOrigin);

  const displayedOrigin = originFocused ? originDraft : frpConfig.publicOrigin || computedOrigin;
  const activeOriginForValidation = originFocused ? originDraft : frpConfig.publicOrigin;
  const frpOriginInvalid = Boolean(activeOriginForValidation.trim() && !computedOrigin);

  return (
    <div role="tabpanel" id="remote-primary-panel-frp" aria-label="FRP 主链路配置" className="mt-3.5 flex flex-col gap-3.5">
      {/* 用户要求：FRP 第一行 PC 按 服务器地址 / Token / 服务端口(100px) / 公网映射端口(100px) 4 列排布（端口各增 20px，前两列同步各减 20px）并隐藏端口上下箭头；<=900px 窄屏使用 2 列网格，与 RemoteAccessSkeleton 共用 REMOTE_FRP_PRIMARY_ROW_CLASS。 */}
      <div className={REMOTE_FRP_PRIMARY_ROW_CLASS}>
        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor="remote-frp-server" className={REMOTE_FIELD_LABEL_CLASS}>
            服务器地址
          </label>
          <Input
            id="remote-frp-server"
            type="text"
            spellCheck={false}
            placeholder="商家提供的 server_addr"
            value={frpConfig.serverAddr}
            disabled={primaryPending}
            onChange={event => {
              onFrpConfigChange(patchFrpConfigWithAutoOrigin(frpConfig, { serverAddr: event.target.value }, customPublicOrigin), customPublicOrigin);
            }}
            onBlur={() => {
              // 按 6072e9be6 恢复（LP-0660）：旧位置 assets/harness/features/remote-access.js:619-626
              const blurResult = resolveFrpServerBlur(frpConfig);
              if (blurResult.changed) {
                onFrpConfigChange(blurResult.nextConfig, customPublicOrigin, { preserveFeedback: true });
              }
            }}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor="remote-frp-token" className={REMOTE_FIELD_LABEL_CLASS}>
            Token
          </label>
          <SecretActionInput
            id="remote-frp-token"
            secretLabel="FRP Token"
            placeholder="填写服务端 Token"
            value={frpToken}
            disabled={primaryPending}
            visible={frpTokenVisible}
            onVisibleChange={onFrpTokenVisibleChange}
            onValueChange={onFrpTokenChange}
            onCopy={value => onCopyText(value, "primary")}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor="remote-frp-server-port" className={REMOTE_FIELD_LABEL_CLASS}>
            服务端口
          </label>
          <Input
            id="remote-frp-server-port"
            type="number"
            inputMode="numeric"
            min={1}
            max={65535}
            className={NO_SPINNER_NUMBER_CLASS}
            value={frpConfig.serverPort ? String(frpConfig.serverPort) : ""}
            disabled={primaryPending}
            onChange={event => {
              const nextPort = Number(event.target.value) || 0;
              onFrpConfigChange({ ...frpConfig, serverPort: nextPort }, customPublicOrigin);
            }}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor="remote-frp-remote-port" className={REMOTE_FIELD_LABEL_CLASS}>
            公网映射端口
          </label>
          <Input
            id="remote-frp-remote-port"
            type="number"
            inputMode="numeric"
            min={1}
            max={65535}
            className={NO_SPINNER_NUMBER_CLASS}
            value={frpConfig.remotePort ? String(frpConfig.remotePort) : ""}
            disabled={primaryPending}
            onChange={event => {
              const nextRemotePort = Number(event.target.value) || 0;
              onFrpConfigChange(patchFrpConfigWithAutoOrigin(frpConfig, { remotePort: nextRemotePort }, customPublicOrigin), customPublicOrigin);
            }}
          />
        </div>
      </div>

      <div className="flex min-w-0 flex-col gap-1.5">
        <label htmlFor="remote-frp-url" className={REMOTE_FIELD_LABEL_CLASS}>
          固定公网地址
        </label>
        <ActionInput
          id="remote-frp-url"
          type="text"
          spellCheck={false}
          aria-describedby="remote-frp-url-hint"
          placeholder="填写服务商提供的 HTTP/HTTPS 根地址；留空时自动生成"
          value={displayedOrigin}
          invalid={frpOriginInvalid}
          disabled={primaryPending}
          onFocus={() => {
            setOriginFocused(true);
            setOriginDraft(frpConfig.publicOrigin || computedOrigin);
          }}
          onBlur={() => {
            setOriginFocused(false);
            if (!originDraft.trim()) {
              onFrpConfigChange({ ...frpConfig, publicOrigin: "" }, false);
            }
          }}
          onChange={event => {
            const value = event.target.value;
            setOriginDraft(value);
            onFrpConfigChange({ ...frpConfig, publicOrigin: value }, Boolean(value.trim()));
          }}
          actions={
            <ActionInputButton label="复制固定公网地址" disabled={primaryPending || !computedOrigin} onClick={() => onCopyText(computedOrigin, "primary")}>
              <Icon name="copy" size={16} />
            </ActionInputButton>
          }
        />
        <p id="remote-frp-url-hint" className={frpOriginInvalid ? REMOTE_FIELD_ERROR_CLASS : REMOTE_FIELD_HINT_CLASS}>
          {frpOriginInvalid
            ? "请填写有效的 HTTP/HTTPS 根地址（不含路径、查询参数或凭据），或清空以自动生成。"
            : "可填写服务商提供的 HTTP/HTTPS 根地址；清空后按服务器地址和公网映射端口自动生成。"}
        </p>
      </div>
    </div>
  );
}

interface ZrokTunnelPanelProps {
  settings: RemoteAccessSettings;
  serviceReady: boolean;
  activeProvider: PrimaryProvider;
  hasPrimary: boolean;
  zrok: ZrokStatus | null | undefined;
  zrokValue: string;
  fixedNameValue: string;
  busy: boolean;
  activeAction: string;
  onZrokValueChange: (next: string) => void;
  onFixedNameChange: (next: string) => void;
  onZrokAction: () => void;
  onTestZrokUrl: () => void;
  onCopyText: (value: string, scope: "primary" | "status") => void;
}

function ZrokTunnelPanel({
  settings,
  serviceReady,
  activeProvider,
  hasPrimary,
  zrok,
  zrokValue,
  fixedNameValue,
  busy,
  activeAction,
  onZrokValueChange,
  onFixedNameChange,
  onZrokAction,
  onTestZrokUrl,
  onCopyText,
}: ZrokTunnelPanelProps) {
  const zrokTrimmed = zrokValue.trim();
  const isEmail = isZrokEmail(zrokValue);
  const isToken = isZrokToken(zrokValue);
  const normalizedFixedName = fixedNameValue.trim().toLowerCase();
  const fixedNameError = isToken && fixedNameValue ? validateFixedTunnelName(normalizedFixedName) : null;
  const fixedNameValid = validateFixedTunnelName(normalizedFixedName) === null;
  const zrokDownloading = zrok?.state === "downloading";
  const zrokTransitioning = ["checking", "downloading", "starting", "connecting"].includes(zrok?.state ?? "");
  const zrokDownloadPercent = Math.max(0, Math.min(100, Math.round(zrok?.downloadPercent ?? 0)));
  const zrokPublicUrl = zrok?.publicUrl ?? "";
  const zrokActionLabel = !zrok ? "启动公网" : !zrok.installed ? "下载程序" : isEmail ? "注册公网" : activeProvider === "frp" ? "保存绑定" : "启动公网";
  const zrokActionDisabled =
    busy ||
    !zrok ||
    zrokTransitioning ||
    (Boolean(zrok.installed) && isToken && (!settings.enabled || !fixedNameValid)) ||
    (Boolean(zrok.installed) && !zrokTrimmed && (!settings.enabled || !zrok.bound || !zrok.fixedName || Boolean(zrok.running)));
  const showZrokError = !hasPrimary && ["connecting", "retry_wait", "error"].includes(zrok?.state ?? "") && Boolean(zrok?.error);
  const showRetryWait = zrok?.state === "retry_wait" && Boolean(zrok?.retryAtMs);

  return (
    <div role="tabpanel" id="remote-primary-panel-zrok" aria-label="zrok 主链路配置" className="mt-4 flex flex-col gap-4">
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex items-center gap-2.5">
            <label htmlFor="remote-zrok-account" className={REMOTE_FIELD_LABEL_CLASS}>
              zrok token 或注册邮箱
            </label>
            <a
              href="https://api-v2.zrok.io/"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[0.85714rem] text-accent-text no-underline hover:underline"
            >
              <Icon name="externalLink" size="1em" />
              <span>访问官网</span>
            </a>
          </div>

          {zrokDownloading ? (
            <div className="flex min-w-[180px] max-w-[260px] flex-1 items-center justify-end gap-2">
              <span className="shrink-0 text-[0.85714rem] text-muted tabular-nums">
                {zrok?.downloadTotalBytes ? `下载程序 ${zrokDownloadPercent}%` : "正在下载程序"}
              </span>
              <div
                role="progressbar"
                aria-label="下载 zrok 程序"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={zrok?.downloadTotalBytes ? zrokDownloadPercent : undefined}
                className="relative h-[5px] min-w-[72px] flex-1 overflow-hidden rounded-full bg-hover"
              >
                <div
                  className={
                    zrok?.downloadTotalBytes
                      ? "h-full rounded-full bg-accent-solid transition-[width] duration-150 motion-reduce:transition-none"
                      : "elves-download-indeterminate h-full rounded-full bg-accent-solid"
                  }
                  style={zrok?.downloadTotalBytes ? { width: `${zrokDownloadPercent}%` } : undefined}
                />
              </div>
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-2.5 max-[760px]:flex-wrap">
          <Input
            id="remote-zrok-account"
            type="text"
            spellCheck={false}
            autoComplete="off"
            className={isToken ? "min-w-[180px] flex-[1_1_58%] max-[760px]:basis-full" : "min-w-[180px] flex-1 max-[760px]:basis-full"}
            value={zrokValue}
            disabled={busy || zrokTransitioning}
            placeholder={zrok?.bound ? "已绑定；也可输入邮箱重新注册" : "输入 zrok token 或邮箱"}
            onChange={event => onZrokValueChange(event.target.value)}
          />

          {isToken ? (
            <Input
              id="remote-zrok-fixed-name"
              type="text"
              spellCheck={false}
              autoComplete="off"
              maxLength={63}
              aria-label="固定公网名称"
              placeholder="固定公网名称"
              className="min-w-[140px] flex-[1_1_42%] max-[760px]:basis-full"
              value={fixedNameValue}
              invalid={Boolean(fixedNameError)}
              disabled={busy || zrokTransitioning}
              onChange={event => onFixedNameChange(event.target.value.toLowerCase())}
            />
          ) : null}

          <Button
            variant="secondary"
            size="md"
            loading={activeAction === "zrokAction"}
            disabled={zrokActionDisabled}
            aria-describedby="remote-service-guidance"
            onClick={onZrokAction}
          >
            {zrokActionLabel}
          </Button>
        </div>

        <p id="remote-service-guidance" role="status" aria-live="polite" className={REMOTE_FIELD_HINT_CLASS}>
          {!settings.enabled
            ? "请先启用上方「远程会话网页」，等待会话服务就绪后启动公网。"
            : serviceReady
              ? "会话服务已就绪，可以启动公网。会话、侧边会话和审批均由服务处理。"
              : SERVICE_WAITING_GUIDANCE}
        </p>

        {fixedNameError ? (
          <p className={REMOTE_FIELD_ERROR_CLASS}>{fixedNameError}</p>
        ) : !isToken && !normalizedFixedName ? (
          <p className={REMOTE_FIELD_HINT_CLASS}>填写邮箱接收注册邮件，或填写 token 和固定公网名称；提交后保存至本机并回显。</p>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-col gap-1.5">
        <label htmlFor="remote-zrok-url" className={REMOTE_FIELD_LABEL_CLASS}>
          固定公网地址
        </label>
        <div className="flex items-center gap-2.5 max-[760px]:flex-wrap">
          <ActionInput
            id="remote-zrok-url"
            readOnly
            className="min-w-[180px] flex-1 max-[760px]:basis-full"
            value={zrokPublicUrl}
            placeholder={zrokTransitioning ? "正在准备 zrok 固定公网地址…" : "绑定并启动后显示固定公网地址"}
            actions={
              <ActionInputButton label="复制固定公网地址" disabled={!zrokPublicUrl} onClick={() => onCopyText(zrokPublicUrl, "status")}>
                <Icon name="copy" size={16} />
              </ActionInputButton>
            }
          />
          <Button
            variant="secondary"
            size="md"
            loading={activeAction === "zrokTest"}
            disabled={busy || !settings.enabled || !zrokPublicUrl || !zrok?.running}
            onClick={onTestZrokUrl}
          >
            测试访问
          </Button>
        </div>
        <p className={REMOTE_FIELD_HINT_CLASS}>关闭并重新启动 Elves 后复用同一地址；首次访问若出现 zrok 提示页，请点击「Visit Share」。</p>
      </div>

      {showZrokError ? (
        <p role="alert" className={REMOTE_FIELD_ERROR_CLASS}>
          {zrok?.error}
        </p>
      ) : null}

      {showRetryWait ? <p className={REMOTE_FIELD_HINT_CLASS}>{`将在 ${formatRemoteTimeOnly(zrok?.retryAtMs)} 自动重试。`}</p> : null}
    </div>
  );
}

interface PrimaryRouteFooterProps {
  primary: PrimaryRouteStatus;
  editingPrimary: PrimaryProvider;
  activeProvider: PrimaryProvider;
  settingsEnabled: boolean;
  serviceRunning: boolean;
  zrok: ZrokStatus | null | undefined;
  frpConfigChanged: boolean;
  computedOrigin: string;
  primaryPending: boolean;
  primaryOperation: "test" | "apply" | null;
  primaryFeedback: PrimaryFeedbackState | null;
  openingDirectory: boolean;
  onOpenFrpDirectory: () => void;
  onExecutePrimary: (action: "test" | "apply") => void;
}

function PrimaryRouteFooter({
  primary,
  editingPrimary,
  activeProvider,
  settingsEnabled,
  serviceRunning,
  zrok,
  frpConfigChanged,
  computedOrigin,
  primaryPending,
  primaryOperation,
  primaryFeedback,
  openingDirectory,
  onOpenFrpDirectory,
  onExecutePrimary,
}: PrimaryRouteFooterProps) {
  const frpDownloading = primary.frp?.state === "downloading";
  const currentApplied = activeProvider === editingPrimary && !(editingPrimary === "frp" && frpConfigChanged);
  const webReady = !settingsEnabled || serviceRunning;
  const frpDownloadTotal = primary.frp?.downloadTotalBytes ?? 0;
  const frpDownloaded = primary.frp?.downloadedBytes ?? 0;
  const frpDownloadPercent = frpDownloadTotal > 0 ? Math.max(0, Math.min(100, Math.floor((frpDownloaded / frpDownloadTotal) * 100))) : null;

  const providerError = editingPrimary === "frp" ? primary.frp?.error : ["connecting", "retry_wait", "error"].includes(zrok?.state ?? "") ? zrok?.error : null;

  const activeFeedback: PrimaryFeedbackState | null =
    primaryFeedback ??
    (primaryOperation
      ? { text: primaryOperation === "apply" ? "正在验证并切换主链路…" : settingsEnabled ? "正在保存并测试入口…" : "正在保存配置…", kind: "success" }
      : providerError
        ? { text: providerError, kind: "error" }
        : null);

  const defaultPrimaryHint =
    editingPrimary === "frp" && computedOrigin.startsWith("http:")
      ? "HTTP 公网传输不加密；验证通过后可应用为主链路。"
      : activeProvider === editingPrimary
        ? editingPrimary === "frp" && frpConfigChanged
          ? "测试或应用新配置时会重启当前 FRP 连接；验证失败后旧入口不会继续使用。"
          : "当前主链路的配置已保留，可查看另一份配置。"
        : "切换公网地址后，远程设备需用新地址重新登录。";

  const feedbackTextClass =
    activeFeedback?.kind === "error"
      ? "text-danger-text"
      : activeFeedback?.kind === "warning"
        ? "text-warning-text"
        : activeFeedback?.kind === "success"
          ? "text-accent-text"
          : "text-muted";

  return (
    /* 对齐线上基线 .remote-primary-actions：直接位于固定公网地址下方，不加多余顶部分割线；<=900px 竖排且按钮组右对齐。 */
    <div className="mt-4 flex items-center justify-between gap-4 max-[900px]:flex-col max-[900px]:items-stretch max-[900px]:gap-2.5">
      {frpDownloading ? (
        <div className="grid max-w-[360px] flex-1 grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 text-[0.76rem] text-muted tabular-nums">
          <span className="truncate">{`下载 frp${frpDownloadPercent !== null ? ` ${frpDownloadPercent}%` : "…"}`}</span>
          <span>
            {frpDownloadTotal > 0
              ? `${formatByteSizeMb(frpDownloaded)} / ${formatByteSizeMb(frpDownloadTotal)}`
              : frpDownloaded > 0
                ? formatByteSizeMb(frpDownloaded)
                : "正在连接…"}
          </span>
          <div
            role="progressbar"
            aria-label="下载 frp 程序"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={frpDownloadPercent ?? undefined}
            className="relative col-span-2 h-[5px] overflow-hidden rounded-full bg-hover"
          >
            <div
              className={
                frpDownloadPercent !== null
                  ? "h-full rounded-full bg-accent-solid transition-[width] duration-150 motion-reduce:transition-none"
                  : "elves-download-indeterminate h-full rounded-full bg-accent-solid"
              }
              style={frpDownloadPercent !== null ? { width: `${frpDownloadPercent}%` } : undefined}
            />
          </div>
        </div>
      ) : (
        <p role="status" aria-live="polite" aria-atomic="true" className={`m-0 min-w-0 flex-1 break-words text-[0.76rem] leading-[1.6] ${feedbackTextClass}`}>
          {activeFeedback?.text ?? defaultPrimaryHint}
        </p>
      )}

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
        {editingPrimary === "frp" ? (
          <Button
            variant="secondary"
            size="md"
            leadingIcon={<Icon name="folderClosed" size="1em" />}
            loading={openingDirectory}
            disabled={openingDirectory}
            // 按 6072e9be6 恢复（LP-0663）：加载态提供无障碍名称「正在打开…」。
            aria-label={openingDirectory ? "正在打开…" : undefined}
            onClick={onOpenFrpDirectory}
          >
            打开服务端目录
          </Button>
        ) : null}

        <Button
          variant="secondary"
          size="md"
          loading={primaryOperation === "test" || (frpDownloading && primaryOperation !== "apply")}
          disabled={primaryPending || (!settingsEnabled && editingPrimary !== "frp")}
          // 按 6072e9be6 恢复（LP-0663）：下载态为「下载中…」，测试加载态为「正在处理…」。
          aria-label={frpDownloading && primaryOperation !== "apply" ? "下载中…" : primaryOperation === "test" ? "正在处理…" : undefined}
          onClick={() => onExecutePrimary("test")}
        >
          {settingsEnabled ? "保存并测试" : "保存配置"}
        </Button>

        <Button
          variant="primary"
          size="md"
          loading={primaryOperation === "apply"}
          disabled={primaryPending || !webReady || currentApplied || (editingPrimary === "frp" && !computedOrigin)}
          // 按 6072e9be6 恢复（LP-0663）：主链路切换加载态提供无障碍名称「正在切换…」。
          aria-label={primaryOperation === "apply" ? "正在切换…" : undefined}
          onClick={() => onExecutePrimary("apply")}
        >
          {currentApplied ? "当前主链路" : settingsEnabled ? "应用为主链路" : "保存为主链路"}
        </Button>
      </div>
    </div>
  );
}

export function PrimaryTunnelCard({
  settings,
  serviceConnected,
  serviceRunning,
  statusOk,
  zrok,
  primary,
  editingPrimary,
  onEditingPrimaryChange,
  busy,
  activeAction,
  primaryOperation,
  primaryFeedback,
  openingDirectory,
  frpConfig,
  customPublicOrigin,
  frpToken,
  loadedFrpToken,
  frpTokenVisible,
  onFrpConfigChange,
  onFrpTokenChange,
  onFrpTokenVisibleChange,
  zrokValue,
  fixedNameValue,
  onZrokValueChange,
  onFixedNameChange,
  onZrokAction,
  onTestZrokUrl,
  onExecutePrimary,
  onOpenFrpDirectory,
  onCopyText,
  secondarySlot,
}: PrimaryTunnelCardProps) {
  const serviceReady = statusOk && (serviceRunning || serviceConnected);
  const tabsDisabled = busy || Boolean(primary?.switching);
  const activeProvider: PrimaryProvider = primary?.provider === "frp" ? "frp" : "zrok";
  const activeBadge = activeProvider === "frp" ? getFrpBadgeMeta(primary?.frp?.state) : getZrokBadgeMeta(zrok, serviceReady);

  const frpDownloading = primary?.frp?.state === "downloading";
  const primaryPending = busy || Boolean(primaryOperation) || Boolean(primary?.switching) || frpDownloading;
  const computedOrigin = frpPublicOrigin(frpConfig);
  const normalizedFrp = normalizeFrpConfig(frpConfig);
  const draftFrp = primary?.frp?.config;
  const localFrpChanged = draftFrp
    ? draftFrp.serverAddr !== normalizedFrp.serverAddr ||
      draftFrp.serverPort !== normalizedFrp.serverPort ||
      draftFrp.remotePort !== normalizedFrp.remotePort ||
      draftFrp.publicOrigin !== normalizedFrp.publicOrigin
    : false;
  const localTokenChanged = frpToken.trim() !== String(loadedFrpToken ?? "").trim();
  const frpConfigChanged = editingPrimary === "frp" && (primary?.frp?.configMatchesActive === false || localFrpChanged || localTokenChanged);

  const frpBadgeVariant = activeBadge.variant === "neutral" ? "warning" : activeBadge.variant;

  return (
    <section aria-labelledby="remote-primary-heading" className={REMOTE_SECTION_CLASS}>
      {/* 对齐线上基线 .remote-panel-head：<=760px 竖排，保证主链路副文案全宽展开不被挤成窄条。 */}
      <div className="mb-3.5 flex items-start justify-between gap-4 max-[760px]:flex-col">
        <div className="flex w-full min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-baseline gap-3">
            <h2 id="remote-primary-heading" className="m-0 text-[1rem] font-semibold leading-[1.35] text-fg">
              公网入口
            </h2>
            <PrimaryProviderTabs value={editingPrimary} disabled={tabsDisabled} onChange={onEditingPrimaryChange} />
          </div>
          {/* 按 v0.1.3 基线还原（UIP-0053）：说明语 strong 强调片段不加类名，继承父级 --muted 灰字与原生加粗。 */}
          <p className="m-0 text-[0.82rem] leading-[1.5] text-muted">
            {editingPrimary === "frp" ? (
              <>
                自行搭建或者购买，速度快稳定性好，<strong>frp程序会被误杀需要自行加白</strong>
              </>
            ) : (
              <>
                免费，但是稳定性欠佳，建议开启 <strong>ngrok 第二线路</strong>
              </>
            )}
          </p>
        </div>

        {/* 对齐线上基线：FRP 主链路显示单个带圆点状态胶囊；zrok 主链路拆分为左侧纯文字「当前主链路：zrok」+ 右侧独立状态徽章。 */}
        {activeProvider === "frp" ? (
          <Badge variant={frpBadgeVariant} dot title={activeBadge.title || undefined} data-testid="remote-primary-status-badge" className="shrink-0">
            {`当前主链路：FRP · ${activeBadge.label}`}
          </Badge>
        ) : (
          <div className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap">
            <span className="text-[0.78rem] text-muted whitespace-nowrap">当前主链路：zrok</span>
            <Badge variant={activeBadge.variant} dot title={activeBadge.title || undefined} data-testid="remote-primary-status-badge">
              {activeBadge.label}
            </Badge>
          </div>
        )}
      </div>

      {!primary && statusOk ? (
        <p className="mt-3 mb-0 text-[0.85714rem] leading-[1.55] text-warning-text">当前运行的远程后台尚不支持主链路切换，请更新并重新启动后台。</p>
      ) : null}

      {editingPrimary === "frp" ? (
        <FrpTunnelPanel
          frpConfig={frpConfig}
          customPublicOrigin={customPublicOrigin}
          frpToken={frpToken}
          frpTokenVisible={frpTokenVisible}
          primaryPending={primaryPending}
          computedOrigin={computedOrigin}
          onFrpConfigChange={onFrpConfigChange}
          onFrpTokenChange={onFrpTokenChange}
          onFrpTokenVisibleChange={onFrpTokenVisibleChange}
          onCopyText={onCopyText}
        />
      ) : (
        <ZrokTunnelPanel
          settings={settings}
          serviceReady={serviceReady}
          activeProvider={activeProvider}
          hasPrimary={Boolean(primary)}
          zrok={zrok}
          zrokValue={zrokValue}
          fixedNameValue={fixedNameValue}
          busy={busy}
          activeAction={activeAction}
          onZrokValueChange={onZrokValueChange}
          onFixedNameChange={onFixedNameChange}
          onZrokAction={onZrokAction}
          onTestZrokUrl={onTestZrokUrl}
          onCopyText={onCopyText}
        />
      )}

      {primary ? (
        <PrimaryRouteFooter
          primary={primary}
          editingPrimary={editingPrimary}
          activeProvider={activeProvider}
          settingsEnabled={settings.enabled}
          serviceRunning={serviceRunning}
          zrok={zrok}
          frpConfigChanged={frpConfigChanged}
          computedOrigin={computedOrigin}
          primaryPending={primaryPending}
          primaryOperation={primaryOperation}
          primaryFeedback={primaryFeedback}
          openingDirectory={openingDirectory}
          onOpenFrpDirectory={onOpenFrpDirectory}
          onExecutePrimary={onExecutePrimary}
        />
      ) : null}

      {editingPrimary === "zrok" ? secondarySlot : null}
    </section>
  );
}
