import { Button, Input, Switch, UnitInput } from "@elves/ui";
import { DEFAULT_LIMITED_DEVICE_SESSION_HOURS, type RemoteAccessFieldErrors, type RemoteAccessSettings } from "./remoteAccessModel";
import { REMOTE_CARD_SURFACE_CLASS, REMOTE_FIELD_ERROR_CLASS, REMOTE_FIELD_HINT_CLASS, REMOTE_FIELD_LABEL_CLASS } from "./remoteAccessStyles";

export interface CoreConfigCardProps {
  settings: RemoteAccessSettings;
  portText: string;
  expiryText: string;
  fieldErrors: RemoteAccessFieldErrors;
  serviceError: string | null | undefined;
  busy: boolean;
  activeAction: string;
  onToggleWebService: (enabled: boolean) => void;
  onSaveServiceSettings: () => void;
  onBindHostChange: (value: string) => void;
  onPortTextChange: (value: string) => void;
  onExpiryEnabledChange: (enabled: boolean) => void;
  onExpiryTextChange: (value: string) => void;
}

/**
 * 远程会话分区 1——「远程会话网页」（严格对齐 6072e9be6 remote-access.js）：
 * 仅承载网页启用开关、「保存并应用」及监听 IP 地址、独立端口、设备授权有效期（小时）三项基础配置。
 */
export function CoreConfigCard({
  settings,
  portText,
  expiryText,
  fieldErrors,
  serviceError,
  busy,
  activeAction,
  onToggleWebService,
  onSaveServiceSettings,
  onBindHostChange,
  onPortTextChange,
  onExpiryEnabledChange,
  onExpiryTextChange,
}: CoreConfigCardProps) {
  const hasFieldErrors = Boolean(fieldErrors.bindHost || fieldErrors.port || fieldErrors.deviceSessionHours);
  const expiryEnabled = settings.deviceSessionHours > 0;

  return (
    <section aria-labelledby="remote-service-heading" data-workspace-surface="card" className={REMOTE_CARD_SURFACE_CLASS}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 id="remote-service-heading" className="m-0 text-[16px] font-semibold leading-[1.35] text-fg">
            远程会话网页
          </h2>
          <p className="m-0 text-[12px] leading-[1.55] text-muted">通过手机浏览器安全访问本机会话；修改监听地址或端口会断开当前连接。</p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-fg select-none">
            <Switch
              checked={settings.enabled}
              disabled={busy}
              loading={activeAction === "toggleWeb"}
              aria-label="启用远程会话网页"
              onCheckedChange={onToggleWebService}
            />
          </label>

          {/* 遵循 DESIGN.md 第 30/49 条：锁宽 Loading 防止保存期同行开关横向抖动 */}
          <Button
            variant="primary"
            size="md"
            loading={activeAction === "saveService"}
            disabled={busy || hasFieldErrors}
            aria-label="保存并应用远程会话设置"
            onClick={onSaveServiceSettings}
          >
            保存并应用
          </Button>
        </div>
      </div>

      {serviceError ? (
        <p
          role="alert"
          className="mt-3 mb-0 rounded-[var(--radius-control,8px)] border border-danger/30 bg-danger/8 px-3 py-2 text-[12px] leading-[1.55] text-danger-text"
        >
          {serviceError}
        </p>
      ) : null}

      <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor="remote-bind" className={`flex min-h-5 items-center ${REMOTE_FIELD_LABEL_CLASS}`}>
            监听 IP 地址
          </label>
          <Input
            id="remote-bind"
            type="text"
            spellCheck={false}
            value={settings.bindHost}
            invalid={Boolean(fieldErrors.bindHost)}
            disabled={busy}
            aria-describedby="remote-bind-hint"
            onChange={event => onBindHostChange(event.target.value)}
          />
          <p id="remote-bind-hint" className={fieldErrors.bindHost ? REMOTE_FIELD_ERROR_CLASS : REMOTE_FIELD_HINT_CLASS}>
            {fieldErrors.bindHost ?? "仅支持本机回环地址，公网由所选主链路转发。"}
          </p>
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor="remote-port" className={`flex min-h-5 items-center ${REMOTE_FIELD_LABEL_CLASS}`}>
            独立端口
          </label>
          <Input
            id="remote-port"
            type="number"
            inputMode="numeric"
            min={1}
            max={65535}
            value={portText}
            invalid={Boolean(fieldErrors.port)}
            disabled={busy}
            aria-describedby="remote-port-hint"
            onChange={event => onPortTextChange(event.target.value)}
          />
          <p id="remote-port-hint" className={fieldErrors.port ? REMOTE_FIELD_ERROR_CLASS : REMOTE_FIELD_HINT_CLASS}>
            {fieldErrors.port ?? "默认 45222，避免与本地代理 45221 和本机入口 45223 冲突。"}
          </p>
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-h-5 items-center justify-between gap-2">
            <label htmlFor="remote-expiry" className={REMOTE_FIELD_LABEL_CLASS}>
              设备授权有效期（小时）
            </label>
            <Switch checked={expiryEnabled} disabled={busy} aria-label="开启设备授权有效期限制" onCheckedChange={onExpiryEnabledChange} />
          </div>
          {expiryEnabled ? (
            <UnitInput
              id="remote-expiry"
              unit="小时"
              width="full"
              min={1}
              max={720}
              placeholder={String(DEFAULT_LIMITED_DEVICE_SESSION_HOURS)}
              value={expiryText}
              invalid={Boolean(fieldErrors.deviceSessionHours)}
              disabled={busy}
              aria-describedby="remote-expiry-hint"
              onChange={event => onExpiryTextChange(event.target.value)}
            />
          ) : (
            <Input id="remote-expiry" type="text" value="未开启有效期限制（长期有效）" disabled readOnly aria-describedby="remote-expiry-hint" />
          )}
          <p id="remote-expiry-hint" className={fieldErrors.deviceSessionHours ? REMOTE_FIELD_ERROR_CLASS : REMOTE_FIELD_HINT_CLASS}>
            {fieldErrors.deviceSessionHours ?? "默认关闭，长期有效。开启后填 1–720 小时，对新登录设备生效。"}
          </p>
        </div>
      </div>
    </section>
  );
}
