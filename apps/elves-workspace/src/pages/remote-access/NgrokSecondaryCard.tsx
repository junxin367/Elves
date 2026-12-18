import { Button, Switch } from "@elves/ui";
import { SecretActionInput } from "./SecretActionInput";
import type { NgrokStatus } from "./remoteAccessModel";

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
 * ngrok 第二线路区域（仅在查看 zrok 主链路时作为「公网入口」底部分隔区展示，严格对齐 6072e9be6 remote-access.js）：
 * - 顶部分隔线使用虚线，开关仅展示纯 Switch 控件（不附加「已启用/已停用」状态文字）；
 * - 关闭时仅保留标题与开关，不额外展示说明文案、状态徽章或 Token 输入，停用时保留已保存 Token；
 * - 启用后展开 ngrok Token 遮挡输入（带显隐与复制）与「保存并测试」锁宽按钮，状态提示沿用基线常规灰色（仅异常报红，ready 不错变绿）。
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

  // 对齐线上基线：ngrok 提示文字常态与已连接态均使用常规灰色 text-muted，仅错误态使用危险红。
  const hintToneClass = webEnabled && ngrokStatus?.state === "error" ? "text-danger" : "text-muted";

  // 按 v0.1.3 基线还原（UIP-0048）：仅顶边 1px dashed var(--line)，右/下/左边 0px none，区块高 37px（跳过 Preflight 时禁用四边 border-dashed，防止触发默认 3px 虚线框）。
  return (
    <div aria-labelledby="remote-ngrok-heading" className="mt-[18px] flex flex-col gap-3 pt-4 [border-top:1px_dashed_var(--line)]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label id="remote-ngrok-heading" htmlFor="remote-ngrok-token" className="text-[0.9rem] font-semibold leading-[1.35] text-fg">
          ngrok 第二线路
        </label>

        {/* 用户要求：远程会话页开关仅保留纯 Switch 控件，不显示「已启用/已停用」状态文字。 */}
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
          {/* 按 v0.1.3 基线还原窄屏分支（UIP-0048 连带，style.css:359,423-429）：.remote-access-key-row 在 <=760px 下不折行，输入框 flex-1 与按钮保持同行 */}
          <div className="flex min-w-0 items-center gap-2.5">
            <SecretActionInput
              id="remote-ngrok-token"
              secretLabel="ngrok Token"
              className="flex-1"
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

          <p className={`m-0 text-[0.76rem] leading-[1.55] ${hintToneClass}`}>{statusHint}</p>
        </div>
      ) : null}
    </div>
  );
}
