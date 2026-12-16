import { Button, Input, Switch } from "@elves/ui";
import { DEFAULT_LIMITED_DEVICE_SESSION_HOURS, type RemoteAccessFieldErrors, type RemoteAccessSettings } from "./remoteAccessModel";
import { REMOTE_FIELD_ERROR_CLASS, REMOTE_FIELD_HINT_CLASS, REMOTE_FIELD_LABEL_CLASS, REMOTE_SECTION_CLASS } from "./remoteAccessStyles";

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
 * - 位于单卡顶部分区，头部在 <=760px 竖排换行保证副文案全宽展开；
 * - 网页启用开关与设备授权有效期开关均展示基线状态文字（已启用/已停用、已开启/已关闭）；
 * - 独立端口不显示多余静态说明，设备授权有效期开启时为纯数字输入（标题已注明单位「小时」），错误提示为无边框红字。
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
    <section aria-labelledby="remote-service-heading" className={REMOTE_SECTION_CLASS}>
      <div className="mb-3.5 flex items-start justify-between gap-4 max-[760px]:flex-col">
        <div className="flex w-full min-w-0 flex-1 flex-col gap-1">
          <h2 id="remote-service-heading" className="m-0 text-[1rem] font-semibold leading-[1.35] text-fg">
            远程会话网页
          </h2>
          <p className="m-0 text-[0.82rem] leading-[1.5] text-muted">通过手机浏览器安全访问本机会话；修改监听地址或端口会断开当前连接。</p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <div className="inline-flex items-center gap-2">
            <span className="text-[0.82rem] text-muted">{settings.enabled ? "已启用" : "已停用"}</span>
            <Switch
              checked={settings.enabled}
              disabled={busy}
              loading={activeAction === "toggleWeb"}
              aria-label="启用远程会话网页"
              onCheckedChange={onToggleWebService}
            />
          </div>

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

      {/* 对齐线上基线 .remote-error：错误提示采用无边框纯红字，不套粉红边框盒。 */}
      {serviceError ? (
        <p role="alert" className="mt-0 mb-2.5 text-[0.82rem] leading-[1.6] text-danger">
          {serviceError}
        </p>
      ) : null}

      <div className="grid grid-cols-3 gap-x-[18px] gap-y-3.5 max-[900px]:grid-cols-1">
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
            {fieldErrors.bindHost ?? "仅支持本机回环地址；公网访问由所选主链路转发。"}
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
            aria-describedby={fieldErrors.port ? "remote-port-hint" : undefined}
            onChange={event => onPortTextChange(event.target.value)}
          />
          {fieldErrors.port ? (
            <p id="remote-port-hint" className={REMOTE_FIELD_ERROR_CLASS}>
              {fieldErrors.port}
            </p>
          ) : null}
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-h-5 items-center justify-between gap-2">
            <label htmlFor="remote-expiry" className={REMOTE_FIELD_LABEL_CLASS}>
              设备授权有效期（小时）
            </label>
            <div className="inline-flex shrink-0 items-center gap-1.5">
              <span className="text-[0.78rem] text-muted">{expiryEnabled ? "已开启" : "已关闭"}</span>
              <Switch checked={expiryEnabled} disabled={busy} aria-label="开启设备授权有效期限制" onCheckedChange={onExpiryEnabledChange} />
            </div>
          </div>
          {/* 对齐线上基线：标题已含「（小时）」，输入框不再重复叠加“小时”后缀；关闭态展示“长期有效”。 */}
          {expiryEnabled ? (
            <Input
              id="remote-expiry"
              type="number"
              inputMode="numeric"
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
            <Input id="remote-expiry" type="text" value="长期有效" disabled readOnly aria-describedby="remote-expiry-hint" />
          )}
          <p id="remote-expiry-hint" className={fieldErrors.deviceSessionHours ? REMOTE_FIELD_ERROR_CLASS : REMOTE_FIELD_HINT_CLASS}>
            {fieldErrors.deviceSessionHours ?? (expiryEnabled ? "对新登录设备生效，到期需重新输入密钥。" : "默认关闭，已授权设备长期有效。")}
          </p>
        </div>
      </div>
    </section>
  );
}
