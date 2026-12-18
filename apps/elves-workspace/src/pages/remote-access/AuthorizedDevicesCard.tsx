import { Button, Icon } from "@elves/ui";
import { SecretActionInput } from "./SecretActionInput";
import { type RemoteAccessCredentialsResponse, type RemoteAccessDevice, formatRemoteDateTime, validateAccessKey } from "./remoteAccessModel";
import { REMOTE_FIELD_ERROR_CLASS, REMOTE_FIELD_HINT_CLASS, REMOTE_FIELD_LABEL_CLASS, REMOTE_SECTION_CLASS } from "./remoteAccessStyles";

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

/**
 * 远程会话分区 3——「访问密钥与设备授权」（严格对齐 6072e9be6 remote-access.js）：
 * - 承载访问密钥设置（生成/保存与无边框红字登录锁定提示）以及已授权设备列表（仅逐台撤销，不提供线上没有的批量撤销）；
 * - 设备行左侧使用无框 20px smartphone 图标，右侧「撤销」按钮为无框红字 + trash 垃圾桶图标。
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
    <section aria-labelledby="remote-devices-heading" className={REMOTE_SECTION_CLASS}>
      <div className="mb-3.5 flex flex-col gap-1">
        <h2 id="remote-devices-heading" className="m-0 text-[1rem] font-semibold leading-[1.35] text-fg">
          访问密钥与设备授权
        </h2>
        <p className="m-0 text-[0.82rem] leading-[1.5] text-muted">{`${authSummaryPrefix} 手机端输入此密钥即可连接，更换后旧设备需重新登录。`}</p>
      </div>

      {/* 对齐线上基线 .remote-error：登录锁定错误采用无边框红字。 */}
      {loginLocked ? (
        <p role="alert" className="mt-0 mb-2.5 text-[0.82rem] leading-[1.6] text-danger">
          访问密钥连续输错超过3次，新设备登录已锁定。请点击「生成」，再点击右侧「保存」；只有不同的新密钥保存成功后才会解锁。已登录设备当前不受影响。
        </p>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <label htmlFor="remote-access-key" className={REMOTE_FIELD_LABEL_CLASS}>
          设置访问密钥
        </label>

        {/* 按 v0.1.3 基线还原窄屏分支（UIP-0059 连带，style.css:359-363,423-429）：.remote-access-key-row 在 <=760px 下不折行，输入框 flex-1（沿用 ActionInput 默认 min-w-[60px]）与按钮保持同行 */}
        <div className="flex min-w-0 items-center gap-2.5">
          <SecretActionInput
            id="remote-access-key"
            secretLabel="访问密钥"
            className="flex-1"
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

      {/* 按 v0.1.3 基线还原（UIP-0059）：.remote-access-devices 容器仅 margin-top 16px、border-top 0px none；空态采用 .remote-access-hint 样式，1px solid var(--line) 顶线仅画在每条 .remote-access-device 设备行且 <640px 保持不折行 */}
      <div className="mt-4">
        {devices.length === 0 ? (
          <p className="mt-1 mb-0 text-[0.78rem] leading-[1.7] text-muted">尚无已授权设备。</p>
        ) : (
          <ul className="m-0 flex list-none flex-col p-0">
            {devices.map(device => {
              const name = device.name || "未命名设备";
              const expiryText = device.expiresAtMs > oneYearLater ? "长期有效" : formatRemoteDateTime(device.expiresAtMs);
              const isRevokingThis = activeAction === `revoke:${device.id}`;

              return (
                <li key={device.id} className="flex items-center justify-between gap-3 border-t border-line py-3">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <Icon name="smartphone" size={20} className="shrink-0 text-muted" />

                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <strong className="truncate text-[0.88rem] font-semibold leading-[1.35] text-fg">{name}</strong>
                      <small className="text-[0.76rem] leading-[1.45] text-muted tabular-nums">
                        {`到期：${expiryText} · 最近访问：${formatRemoteDateTime(device.lastSeenAtMs)}`}
                      </small>
                    </div>
                  </div>

                  {/* 对齐线上基线 .remote-device-revoke：无框红字 + trash 垃圾桶图标，不使用灰框按钮。 */}
                  <Button
                    variant="text"
                    size="sm"
                    loading={isRevokingThis}
                    disabled={busy}
                    leadingIcon={<Icon name="trash" size="1em" />}
                    aria-label={`撤销 ${name} 授权`}
                    className="shrink-0 text-danger hover:enabled:text-danger"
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
