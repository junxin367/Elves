import { Button } from "@elves/ui";
import { SecretActionInput } from "./SecretActionInput";
import { type RemoteAccessCredentialsResponse, type RemoteAccessDevice, formatRemoteDateTime, validateAccessKey } from "./remoteAccessModel";
import { REMOTE_CARD_SURFACE_CLASS, REMOTE_FIELD_ERROR_CLASS, REMOTE_FIELD_HINT_CLASS, REMOTE_FIELD_LABEL_CLASS } from "./remoteAccessStyles";

export interface AuthorizedDevicesCardProps {
  credentials: RemoteAccessCredentialsResponse | null;
  loginLocked: boolean;
  keyValue: string;
  keyDirty: boolean;
  keyVisible: boolean;
  devices: ReadonlyArray<RemoteAccessDevice>;
  busy: boolean;
  activeAction: string;
  onKeyValueChange: (value: string) => void;
  onKeyVisibleChange: (visible: boolean) => void;
  onCopyKey: (value: string) => void;
  onRequestGenerateKey: () => void;
  onRequestSaveKey: () => void;
  onRequestRevokeDevice: (device: RemoteAccessDevice) => void;
}

const ONE_YEAR_MS = 365 * 24 * 3600 * 1000;

function PhoneDeviceGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={16}
      height={16}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="m-0 block shrink-0 p-0"
    >
      <rect x={6.5} y={2.5} width={11} height={19} rx={2.5} />
      <path d="M10.5 18h3" />
    </svg>
  );
}

/**
 * 远程会话分区 3——「访问密钥与设备授权」（严格对齐 6072e9be6 remote-access.js）：
 * 承载访问密钥设置（生成/保存与登录锁定提示）以及已授权设备列表（仅逐台撤销，不提供线上没有的批量撤销）。
 */
export function AuthorizedDevicesCard({
  credentials,
  loginLocked,
  keyValue,
  keyDirty,
  keyVisible,
  devices,
  busy,
  activeAction,
  onKeyValueChange,
  onKeyVisibleChange,
  onCopyKey,
  onRequestGenerateKey,
  onRequestSaveKey,
  onRequestRevokeDevice,
}: AuthorizedDevicesCardProps) {
  const oneYearLater = Date.now() + ONE_YEAR_MS;
  // 对 keyValue.trim() 统一校验，允许用户粘贴带前后空白/换行的合法访问密钥并启用保存按钮。
  const trimmedKey = keyValue.trim();
  const keyValidationError = keyDirty && trimmedKey.length > 0 ? validateAccessKey(trimmedKey) : null;

  const keyPlaceholder = credentials?.accessKeyConfigured
    ? credentials.key
      ? "输入新密钥替换"
      : "旧密钥未保存明文，请重新输入并保存"
    : "8–64 个非空格 ASCII 字符，建议随机生成";

  const authSummaryPrefix = credentials === null ? "访问密钥状态尚未确认。" : credentials.accessKeyConfigured ? "访问密钥已设置。" : "尚未设置访问密钥。";

  return (
    <section aria-labelledby="remote-devices-heading" data-workspace-surface="card" className={REMOTE_CARD_SURFACE_CLASS}>
      <div className="flex flex-col gap-1">
        <h2 id="remote-devices-heading" className="m-0 text-[16px] font-semibold leading-[1.35] text-fg">
          访问密钥与设备授权
        </h2>
        <p className="m-0 text-[12px] leading-[1.55] text-muted">{`${authSummaryPrefix} 手机端输入此密钥即可连接，更换后旧设备需重新登录。`}</p>
      </div>

      {loginLocked ? (
        <p
          role="alert"
          className="mt-3 mb-0 rounded-[var(--radius-control,8px)] border border-danger/30 bg-danger/8 px-3 py-2 text-[12px] leading-[1.55] text-danger-text"
        >
          访问密钥连续输错超过3次，新设备登录已锁定。请点击「生成」，再点击右侧「保存」；只有不同的新密钥保存成功后才会解锁。已登录设备当前不受影响。
        </p>
      ) : null}

      <div className="mt-4 flex flex-col gap-1.5">
        <label htmlFor="remote-access-key" className={REMOTE_FIELD_LABEL_CLASS}>
          设置访问密钥
        </label>

        <div className="flex flex-wrap items-center gap-2.5 sm:flex-nowrap">
          <SecretActionInput
            id="remote-access-key"
            secretLabel="访问密钥"
            className="min-w-[180px] flex-1"
            minLength={8}
            maxLength={64}
            value={keyValue}
            placeholder={keyPlaceholder}
            invalid={Boolean(keyValidationError)}
            disabled={busy}
            visible={keyVisible}
            onVisibleChange={onKeyVisibleChange}
            onValueChange={onKeyValueChange}
            onCopy={onCopyKey}
          />
          <Button
            variant="secondary"
            size="md"
            loading={activeAction === "generateKey"}
            disabled={busy}
            aria-label="生成随机访问密钥"
            onClick={onRequestGenerateKey}
          >
            生成
          </Button>
          <Button
            variant="primary"
            size="md"
            loading={activeAction === "saveKey"}
            disabled={busy || !keyDirty || !trimmedKey || Boolean(keyValidationError)}
            aria-label="保存访问密钥"
            onClick={onRequestSaveKey}
          >
            保存
          </Button>
        </div>

        <p className={keyValidationError ? REMOTE_FIELD_ERROR_CLASS : REMOTE_FIELD_HINT_CLASS}>
          {keyValidationError ?? "8–64 位非空格 ASCII 字符；保存后以明文存于本机。"}
        </p>
      </div>

      <div className="mt-4 border-t border-line pt-3">
        {devices.length === 0 ? (
          <p className="m-0 py-2 text-[13px] text-muted">尚无已授权设备。</p>
        ) : (
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
            {devices.map(device => {
              const name = device.name || "未命名设备";
              const expiryText = device.expiresAtMs > oneYearLater ? "长期有效" : formatRemoteDateTime(device.expiresAtMs);
              const isRevokingThis = activeAction === `revoke:${device.id}`;

              return (
                <li key={device.id} className="flex flex-wrap items-center justify-between gap-3 py-3 sm:flex-nowrap">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <span aria-hidden="true" className="inline-grid h-8 w-8 shrink-0 place-items-center rounded-[8px] border border-line bg-side text-muted">
                      <PhoneDeviceGlyph />
                    </span>

                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <strong className="truncate text-[13px] font-semibold leading-[1.35] text-fg">{name}</strong>
                      <small className="text-[12px] leading-[1.45] text-muted tabular-nums">
                        {`到期：${expiryText} · 最近访问：${formatRemoteDateTime(device.lastSeenAtMs)}`}
                      </small>
                    </div>
                  </div>

                  <Button
                    variant="secondary"
                    size="sm"
                    loading={isRevokingThis}
                    disabled={busy}
                    aria-label={`撤销 ${name} 授权`}
                    onClick={() => onRequestRevokeDevice(device)}
                  >
                    撤销
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
