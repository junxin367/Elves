import { Button, Switch } from "@elves/ui";
import { SecretActionInput } from "./SecretActionInput";
import type { NgrokStatus } from "./remoteAccessModel";
import { REMOTE_FIELD_LABEL_CLASS } from "./remoteAccessStyles";

export interface NgrokSecondaryCardProps {
  webEnabled: boolean;
  ngrokEnabled: boolean;
  ngrokStatus: NgrokStatus | null | undefined;
  ngrokToken: string;
  ngrokTokenConfigured: boolean;
  loadedNgrokToken: string | null;
  ngrokTokenVisible: boolean;
  busy: boolean;
  activeAction: string;
  onToggleNgrok: (enabled: boolean) => void;
  onNgrokTokenChange: (nextToken: string) => void;
  onNgrokTokenVisibleChange: (visible: boolean) => void;
  onSaveNgrokToken: () => void;
  onCopyText: (value: string) => void;
}

/**
 * ngrok 第二线路区域（仅在查看 zrok 主链路时作为「公网入口」卡片底部分隔区展示，严格对齐 6072e9be6 remote-access.js）：
 * - 关闭时仅保留标题与开关，不额外展示说明文案、状态徽章或 Token 输入，停用时保留已保存 Token；
 * - 启用后展开 ngrok Token 遮挡输入（带显隐与复制）与「保存并测试」锁宽按钮，安卓端自动发现第二线路。
 */
export function NgrokSecondaryCard({
  webEnabled,
  ngrokEnabled,
  ngrokStatus,
  ngrokToken,
  ngrokTokenConfigured,
  loadedNgrokToken,
  ngrokTokenVisible,
  busy,
  activeAction,
  onToggleNgrok,
  onNgrokTokenChange,
  onNgrokTokenVisibleChange,
  onSaveNgrokToken,
  onCopyText,
}: NgrokSecondaryCardProps) {
  const tokenPlaceholder = ngrokTokenConfigured ? (loadedNgrokToken ? "输入新 Token 替换" : "已保存 Token 无法读取，请重新输入并保存") : "输入 ngrok Token";

  const statusHint = !webEnabled
    ? "远程会话网页未启用，第二线路将在网页服务启动后连接。"
    : ngrokStatus?.state === "ready"
      ? "第二通道已连接，安卓端将自动发现并同时使用。"
      : ngrokStatus?.state === "starting"
        ? "第二通道正在启动…"
        : ngrokStatus?.error || "请保存并测试 Token，第二线路启用后安卓端会自动发现，无需填写第二个域名。";

  const hintToneClass =
    webEnabled && ngrokStatus?.state === "error" ? "text-danger-text" : webEnabled && ngrokStatus?.state === "ready" ? "text-success-text" : "text-muted";

  return (
    <div aria-labelledby="remote-ngrok-heading" className="mt-4 flex flex-col gap-3 border-t border-line pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label id="remote-ngrok-heading" htmlFor="remote-ngrok-token" className={REMOTE_FIELD_LABEL_CLASS}>
          ngrok 第二线路
        </label>

        <Switch
          checked={ngrokEnabled}
          disabled={busy}
          loading={activeAction === "toggleNgrok"}
          aria-label="启用 ngrok 第二线路"
          onCheckedChange={onToggleNgrok}
        />
      </div>

      {ngrokEnabled ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2.5 sm:flex-nowrap">
            <SecretActionInput
              id="remote-ngrok-token"
              secretLabel="ngrok Token"
              className="min-w-[180px] flex-1"
              minLength={20}
              maxLength={512}
              value={ngrokToken}
              placeholder={tokenPlaceholder}
              disabled={busy}
              visible={ngrokTokenVisible}
              onVisibleChange={onNgrokTokenVisibleChange}
              onValueChange={onNgrokTokenChange}
              onCopy={onCopyText}
            />
            <Button
              variant="secondary"
              size="md"
              loading={activeAction === "ngrokSave"}
              disabled={busy || !webEnabled || !ngrokEnabled || !ngrokToken.trim()}
              onClick={onSaveNgrokToken}
            >
              保存并测试
            </Button>
          </div>

          <p className={`m-0 text-[12px] leading-[1.55] ${hintToneClass}`}>{statusHint}</p>
        </div>
      ) : null}
    </div>
  );
}
