import { Button, StateBlock, cn } from "@elves/ui";
import { useEffect, useRef, useState } from "react";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import { SettingRow, SettingsCard, SettingsSection } from "../shared/SettingRow";

export interface AndroidDiagnosticsSectionProps {
  bridge: SettingsRuntimeBridge;
  /** 登录前进入设置页（未连接服务端时禁用「发送到电脑」并提示原因） */
  fromLogin?: boolean;
  className?: string;
}

type DiagnosticsBusyAction = "export" | "send" | null;
type DiagnosticsTone = "muted" | "success" | "danger";

const TONE_CLASSES: Record<DiagnosticsTone, string> = {
  muted: "text-muted",
  success: "text-success-text",
  danger: "text-danger-text",
};

/**
 * 设置子页：设备工具 → 诊断日志（仅 Android 容器显示）。
 * - 校验 Android 宿主的 diagnosticsVersion === 1；
 * - 提供「导出」与「发送到电脑」（离线或登录前禁用并说明原因）按钮及操作状态回显。
 */
export function AndroidDiagnosticsSection({ bridge, fromLogin = false, className }: AndroidDiagnosticsSectionProps) {
  const isAndroid = bridge.platform.isAndroidContainer;
  const [checking, setChecking] = useState<boolean>(isAndroid);
  const [supported, setSupported] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<DiagnosticsBusyAction>(null);
  const [statusText, setStatusText] = useState<string>("");
  const [statusTone, setStatusTone] = useState<DiagnosticsTone>("muted");
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!isAndroid) return undefined;

    setChecking(true);
    void bridge.platform.androidDiagnostics
      .diagnosticsVersion()
      .then(version => {
        if (!mountedRef.current) return;
        const ok = version === 1;
        setSupported(ok);
        setStatusTone("muted");
        setStatusText(ok ? "记录运行日志，便于排查问题。" : "当前 App 未提供诊断采集，请安装新版 APK。");
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setSupported(false);
        setStatusTone("danger");
        setStatusText("无法检查诊断日志能力，请安装新版 APK 后重试。");
      })
      .finally(() => {
        if (mountedRef.current) {
          setChecking(false);
        }
      });

    return () => {
      mountedRef.current = false;
    };
  }, [bridge, isAndroid]);

  if (!isAndroid) return null;

  const connected = !fromLogin && bridge.platform.isConnected();
  const canExport = supported && busyAction === null;
  const canSend = supported && busyAction === null && connected;

  const rowDescription = !supported
    ? "当前 App 未提供诊断采集，请安装新版 APK。"
    : fromLogin
      ? "登录并连接到电脑端后才能发送诊断日志，当前可以先导出。"
      : !connected
        ? "当前离线，连接恢复后才能发送到电脑，当前可以先导出。"
        : "导出运行日志到系统分享，或直接发送到已连接的电脑端。";

  const runAction = async (action: Exclude<DiagnosticsBusyAction, null>) => {
    if (!supported || busyAction !== null) return;
    if (action === "send" && !connected) return;

    setBusyAction(action);
    setStatusTone("muted");
    setStatusText(action === "send" ? "正在发送诊断日志…" : "正在准备诊断日志…");
    try {
      if (action === "send") {
        await bridge.platform.androidDiagnostics.sendDiagnostics();
      } else {
        await bridge.platform.androidDiagnostics.exportDiagnostics();
      }
      if (!mountedRef.current) return;
      setStatusTone("success");
      setStatusText(action === "send" ? "电脑端已收到诊断日志。" : "已打开系统分享，可选择保存或发送日志文件。");
    } catch (error) {
      if (!mountedRef.current) return;
      setStatusTone("danger");
      setStatusText(
        error instanceof Error && error.message.trim() ? error.message : action === "send" ? "发送诊断日志失败，请重试。" : "导出诊断日志失败，请重试。",
      );
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  return (
    <div data-testid="settings-section-android-diagnostics" className={cn("flex flex-col", className)}>
      <header className="mb-9 flex flex-col max-[760px]:mb-8">
        <h2 className="m-0 text-[1.65rem] font-semibold leading-[1.35] text-fg max-[760px]:text-[1.4rem]">诊断日志</h2>
      </header>

      {checking ? (
        <StateBlock kind="loading" density="compact" title="正在检查诊断日志能力…" />
      ) : (
        <SettingsSection>
          <SettingsCard>
            {/* 对齐基线 6072e9be6（features.css:430,1536）：手机端窄列下标题说明占满整行宽度，双操作按钮移至下方右对齐且可换行，避免挤压成单字竖条。 */}
            <SettingRow
              title="运行日志"
              description={rowDescription}
              disabled={!supported}
              stackOnNarrow
              controlClassName="max-[760px]:justify-end"
              control={
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    id="appearance-diagnostics-export"
                    variant="secondary"
                    size="md"
                    loading={busyAction === "export"}
                    disabled={!canExport}
                    onClick={() => {
                      void runAction("export");
                    }}
                  >
                    导出
                  </Button>
                  <Button
                    id="appearance-diagnostics-send"
                    variant="secondary"
                    size="md"
                    loading={busyAction === "send"}
                    disabled={!canSend}
                    onClick={() => {
                      void runAction("send");
                    }}
                  >
                    发送到电脑
                  </Button>
                </div>
              }
            />
          </SettingsCard>

          <p
            id="appearance-diagnostics-status"
            role={statusTone === "danger" ? "alert" : "status"}
            aria-live="polite"
            className={cn("m-0 min-h-[20px] px-0.5 text-[length:var(--control-font-size-sm,12px)] leading-[1.5] break-words", TONE_CLASSES[statusTone])}
          >
            {statusText}
          </p>
        </SettingsSection>
      )}
    </div>
  );
}
