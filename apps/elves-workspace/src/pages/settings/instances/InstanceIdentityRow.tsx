import { Button, ConfirmDialog, Icon, SkeletonBox, SkeletonLine, Spinner, Switch, cn, showToast } from "@elves/ui";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { maskAccountEmail } from "../../../../../../assets/harness/format.js";
import { toSettingsApiError } from "../adapter/httpClient";
import type { InstanceSettingsAdapter } from "../adapter/instanceAdapter";
import type { ExtensionBackend } from "../model/extensionTypes";
import type { InstanceConnectionInfo, InstanceSettingsPayload, SettingsInstanceRecord } from "../model/instanceSettingsModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import { InstanceSelectField } from "../shared/InstanceSelectField";
import { SettingRow, SettingsCard } from "../shared/SettingRow";

export type InstanceLoginPhase = "idle" | "launching" | "confirming" | "waiting" | "hydrating_email" | "confirming_logout" | "logging_out";

export interface InstanceLoginOpState {
  phase: InstanceLoginPhase;
  command: string;
  onboarding: boolean;
  attempts: number;
  emailWatchExhausted: boolean;
}

export const DEFAULT_LOGIN_OP: Readonly<InstanceLoginOpState> = Object.freeze({
  phase: "idle",
  command: "",
  onboarding: false,
  attempts: 0,
  emailWatchExhausted: false,
});

export function isLoginOpBusyPhase(phase: InstanceLoginPhase): boolean {
  return phase === "launching" || phase === "confirming" || phase === "logging_out" || phase === "confirming_logout";
}

export function isConnectionConfigured(conn?: InstanceConnectionInfo | null): boolean {
  if (!conn) return false;
  return (
    conn.mode === "api" ||
    conn.authenticated === true ||
    (typeof conn.email === "string" && conn.email.trim().length > 0) ||
    (typeof conn.plan === "string" && conn.plan.trim().length > 0)
  );
}

/** Antigravity 登录恢复时 ACP 会先拿到订阅等级（plan），后台 TUI 再补齐邮箱（email）。 */
export function isAntigravityEmailPending(rec?: Pick<InstanceSettingsPayload, "backend" | "connection"> | null): boolean {
  if (!rec || rec.backend !== "antigravity" || !rec.connection) return false;
  const hasAuthOrPlan = rec.connection.authenticated === true || (typeof rec.connection.plan === "string" && rec.connection.plan.trim().length > 0);
  const hasEmail = typeof rec.connection.email === "string" && rec.connection.email.trim().length > 0;
  return hasAuthOrPlan && !hasEmail;
}

export function needsLoginWatch(op: InstanceLoginOpState, rec?: Pick<InstanceSettingsPayload, "backend" | "connection"> | null): boolean {
  if (op.phase === "waiting") return !isConnectionConfigured(rec?.connection);
  if (op.phase === "hydrating_email") {
    if (!isAntigravityEmailPending(rec)) return false;
    if (op.attempts >= 1 && rec?.connection?.emailProbing === false) return false;
    return true;
  }
  return false;
}

/** 登录 / Antigravity 邮箱补齐状态机纯跃迁函数（严格对齐 instance-settings.js reconcileLoginOp）。 */
export function computeReconciledLoginOp(
  current: InstanceLoginOpState,
  rec: Pick<InstanceSettingsPayload, "backend" | "connection"> | null | undefined,
  options: { resetExhausted?: boolean } = {},
): InstanceLoginOpState {
  if (!rec?.connection) return current;
  if (current.phase === "logging_out" || current.phase === "confirming_logout") return current;
  const conn = rec.connection;
  const op = options.resetExhausted && current.emailWatchExhausted ? { ...current, emailWatchExhausted: false } : current;
  const emailPending = isAntigravityEmailPending(rec);

  if (!isConnectionConfigured(conn)) {
    return op.phase === "hydrating_email" || op.emailWatchExhausted ? { ...DEFAULT_LOGIN_OP } : op;
  }
  if (!emailPending) {
    return op.phase !== "idle" || op.emailWatchExhausted ? { ...DEFAULT_LOGIN_OP } : op;
  }
  if (op.phase === "waiting") {
    return { phase: "hydrating_email", command: op.command, onboarding: false, attempts: 0, emailWatchExhausted: false };
  }
  if (op.phase === "hydrating_email") {
    if (op.attempts >= 1 && conn.emailProbing === false) {
      return { phase: "idle", command: "", onboarding: false, attempts: 0, emailWatchExhausted: true };
    }
    return op;
  }
  if (op.phase === "idle") {
    if (conn.emailProbing === true && !op.emailWatchExhausted) {
      return { phase: "hydrating_email", command: "", onboarding: false, attempts: 0, emailWatchExhausted: false };
    }
    if (conn.emailProbing === false && op.emailWatchExhausted) return { ...DEFAULT_LOGIN_OP };
  }
  return op;
}

/** 登录等待（3s×45）与 Antigravity 邮箱补齐（3s×15）轮询及窗口焦点/可见性即时复查 hook。 */
function useInstanceLoginWatchEffects(params: {
  active: boolean;
  suspended: boolean;
  selectedId: string;
  record: InstanceSettingsPayload | null;
  loginOps: Record<string, InstanceLoginOpState>;
  loginOpsRef: RefObject<Record<string, InstanceLoginOpState>>;
  selectedIdRef: RefObject<string>;
  recordRef: RefObject<InstanceSettingsPayload | null>;
  mountedRef: RefObject<boolean>;
  busyFlags: { loading: boolean; detecting: boolean; saving: boolean; resettingMemories: boolean };
  setLoginOpFor: (id: string, next: InstanceLoginOpState | null) => void;
  onRequestRefresh: (id: string, opts: { bypassFresh?: boolean }) => void;
}) {
  const { active, suspended, selectedId, record, loginOps, loginOpsRef, selectedIdRef, recordRef, mountedRef, busyFlags, setLoginOpFor, onRequestRefresh } =
    params;
  const pendingFocusRefreshRef = useRef(false);
  const lastFocusRefreshAtRef = useRef(0);

  useEffect(() => {
    if (!active || suspended || !selectedId) return;
    const op = loginOps[selectedId] ?? DEFAULT_LOGIN_OP;
    if (!needsLoginWatch(op, record)) return;
    const maxAttempts = op.phase === "hydrating_email" ? 15 : 45;
    if (op.attempts >= maxAttempts) {
      setLoginOpFor(selectedId, { phase: "idle", command: "", onboarding: false, attempts: 0, emailWatchExhausted: op.phase === "hydrating_email" });
      return;
    }
    const timer = setTimeout(() => {
      if (!mountedRef.current || selectedIdRef.current !== selectedId) return;
      const latest = loginOpsRef.current[selectedId] ?? DEFAULT_LOGIN_OP;
      if (!needsLoginWatch(latest, recordRef.current)) return;
      setLoginOpFor(selectedId, { ...latest, attempts: latest.attempts + 1 });
      if (!busyFlags.loading && !busyFlags.detecting && !busyFlags.saving && !busyFlags.resettingMemories) {
        onRequestRefresh(selectedId, { bypassFresh: true });
      }
    }, 3000);
    return () => clearTimeout(timer);
  }, [active, suspended, selectedId, loginOps, record, busyFlags, loginOpsRef, mountedRef, onRequestRefresh, recordRef, selectedIdRef, setLoginOpFor]);

  useEffect(() => {
    if (!active || suspended) return;
    const triggerFocusRefresh = () => {
      if (!mountedRef.current || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
      const curId = selectedIdRef.current;
      const op = loginOpsRef.current[curId] ?? DEFAULT_LOGIN_OP;
      if (!needsLoginWatch(op, recordRef.current)) return;
      const now = Date.now();
      if (now - lastFocusRefreshAtRef.current < 1000) return;
      lastFocusRefreshAtRef.current = now;
      if (!busyFlags.loading && !busyFlags.detecting && !busyFlags.saving && !busyFlags.resettingMemories) {
        pendingFocusRefreshRef.current = false;
        onRequestRefresh(curId, { bypassFresh: true });
      } else if (busyFlags.loading) {
        pendingFocusRefreshRef.current = true;
      }
    };
    window.addEventListener("focus", triggerFocusRefresh);
    document.addEventListener("visibilitychange", triggerFocusRefresh);
    return () => {
      window.removeEventListener("focus", triggerFocusRefresh);
      document.removeEventListener("visibilitychange", triggerFocusRefresh);
    };
  }, [active, suspended, busyFlags, loginOpsRef, mountedRef, onRequestRefresh, recordRef, selectedIdRef]);

  return useCallback(() => {
    if (!pendingFocusRefreshRef.current) return;
    pendingFocusRefreshRef.current = false;
    const curId = selectedIdRef.current;
    if (needsLoginWatch(loginOpsRef.current[curId] ?? DEFAULT_LOGIN_OP, recordRef.current)) {
      onRequestRefresh(curId, { bypassFresh: true });
    }
  }, [loginOpsRef, onRequestRefresh, recordRef, selectedIdRef]);
}

async function runInstanceLogoutFlow(params: {
  id: string;
  scope: string;
  instanceAdapter: InstanceSettingsAdapter;
  runtimeBridge: SettingsRuntimeBridge;
  mountedRef: RefObject<boolean>;
  selectedIdRef: RefObject<string>;
  recordRef: RefObject<InstanceSettingsPayload | null>;
  setLoginOpFor: (id: string, next: InstanceLoginOpState | null) => void;
  onStatusMessage: (msg: string) => void;
  onResetEmailReveal: () => void;
  onRecordChange: (next: InstanceSettingsPayload) => void;
  onRequestRefresh: (id: string, opts: { force?: boolean; keepRecord?: InstanceSettingsPayload | null }) => void;
  onFlushExternalRefresh?: () => void;
}) {
  const {
    id,
    scope,
    instanceAdapter,
    runtimeBridge,
    mountedRef,
    selectedIdRef,
    recordRef,
    setLoginOpFor,
    onStatusMessage,
    onResetEmailReveal,
    onRecordChange,
    onRequestRefresh,
    onFlushExternalRefresh,
  } = params;
  setLoginOpFor(id, { phase: "logging_out", command: "", onboarding: false, attempts: 0, emailWatchExhausted: false });
  onStatusMessage("");
  try {
    const res = await instanceAdapter.logoutInstance(id);
    if (res.ok === false) throw new Error(res.message || "退出登录失败");
    setLoginOpFor(id, null);
    void runtimeBridge.hostActions.invalidateModelCatalog(scope, { mode: "hard", instanceId: id, notifySidePanes: true }).catch(() => {});
    if (!mountedRef.current || selectedIdRef.current !== id) return;
    onResetEmailReveal();
    const signedOut: InstanceSettingsPayload | null =
      recordRef.current && recordRef.current.instanceId === id
        ? {
            ...recordRef.current,
            connection: {
              mode: "account",
              authenticated: false,
              apiName: "",
              apiUrl: "",
              email: null,
              plan: null,
              canConfigureApi: recordRef.current.backend !== "antigravity" && recordRef.current.readOnly !== true,
              canLogin: true,
              canLogout: false,
            },
          }
        : null;
    if (signedOut) onRecordChange(signedOut);
    showToast(res.message || "已退出账号登录。", { variant: "success" });
    onRequestRefresh(id, { force: true, keepRecord: signedOut });
  } catch (error) {
    setLoginOpFor(id, null);
    if (mountedRef.current && selectedIdRef.current === id) {
      const msg = toSettingsApiError(error, "退出登录失败。").message;
      onStatusMessage(msg);
      showToast(msg, { variant: "error" });
      // 按 6072e9be6 恢复（LP-0712）：旧位置 assets/harness/features/settings/instance-settings.js:768
      onFlushExternalRefresh?.();
    }
  }
}

/** 封装登录、Antigravity 引导弹窗、退出登录与轮询的状态钩子。 */
export function useInstanceAuthController(params: {
  active: boolean;
  suspended: boolean;
  selectedId: string;
  selectedLabel: string;
  record: InstanceSettingsPayload | null;
  busyFlags: { loading: boolean; detecting: boolean; saving: boolean; resettingMemories: boolean };
  canOpenDesktopApi: boolean;
  scope: string;
  instanceAdapter: InstanceSettingsAdapter;
  runtimeBridge: SettingsRuntimeBridge;
  onRecordChange: (next: InstanceSettingsPayload) => void;
  onStatusMessage: (msg: string) => void;
  onResetEmailReveal: () => void;
  onRequestRefresh: (id: string, opts: { force?: boolean; bypassFresh?: boolean; keepRecord?: InstanceSettingsPayload | null }) => void;
  onFlushExternalRefresh?: () => void;
  /** 按 6072e9be6 恢复（LP-0702）：旧位置 assets/harness/features/settings/instance-settings.js:594 */
  isRuntimeBusy?: (id: string) => boolean;
}) {
  const {
    active,
    suspended,
    selectedId,
    selectedLabel,
    record,
    busyFlags,
    canOpenDesktopApi,
    scope,
    instanceAdapter,
    runtimeBridge,
    onRecordChange,
    onStatusMessage,
    onResetEmailReveal,
    onRequestRefresh,
    onFlushExternalRefresh,
    isRuntimeBusy,
  } = params;
  const [loginOps, setLoginOps] = useState<Record<string, InstanceLoginOpState>>({});
  const [onboardingDialog, setOnboardingDialog] = useState<{ instanceId: string; label: string } | null>(null);
  const [logoutDialog, setLogoutDialog] = useState<{ instanceId: string; label: string; backend: ExtensionBackend } | null>(null);

  const mountedRef = useRef(true);
  const selectedIdRef = useRef(selectedId);
  const recordRef = useRef(record);
  const loginOpsRef = useRef(loginOps);
  const busyFlagsRef = useRef(busyFlags);

  selectedIdRef.current = selectedId;
  recordRef.current = record;
  loginOpsRef.current = loginOps;
  busyFlagsRef.current = busyFlags;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const setLoginOpFor = useCallback((id: string, next: InstanceLoginOpState | null) => {
    if (!id) return;
    // 按 6072e9be6 恢复（LP-0712）：同步推进 loginOpsRef，确保紧随其后的外部刷新补拉检查读取到最新空闲态
    const updated = { ...loginOpsRef.current };
    if (!next || (next.phase === "idle" && !next.emailWatchExhausted)) delete updated[id];
    else updated[id] = next;
    loginOpsRef.current = updated;
    setLoginOps(prev => {
      const nextMap = { ...prev };
      if (!next || (next.phase === "idle" && !next.emailWatchExhausted)) delete nextMap[id];
      else nextMap[id] = next;
      return nextMap;
    });
  }, []);

  const reconcileFor = useCallback(
    (id: string, rec: InstanceSettingsPayload | null, options?: { resetExhausted?: boolean }) => {
      const prevOp = loginOpsRef.current[id] ?? DEFAULT_LOGIN_OP;
      const prevRec = recordRef.current?.instanceId === id ? recordRef.current : null;
      const wasWaitingOrUnconfigured =
        prevOp.phase === "waiting" || prevOp.phase === "launching" || (prevRec !== null && !isConnectionConfigured(prevRec.connection));
      const nextConfigured = isConnectionConfigured(rec?.connection);
      setLoginOpFor(id, computeReconciledLoginOp(prevOp, rec, options));
      if (wasWaitingOrUnconfigured && nextConfigured) {
        void runtimeBridge.hostActions.invalidateModelCatalog(scope, { mode: "hard", instanceId: id, notifySidePanes: true }).catch(() => {});
      }
    },
    [runtimeBridge, scope, setLoginOpFor],
  );

  const flushPendingFocusRefresh = useInstanceLoginWatchEffects({
    active,
    suspended,
    selectedId,
    record,
    loginOps,
    loginOpsRef,
    selectedIdRef,
    recordRef,
    mountedRef,
    busyFlags,
    setLoginOpFor,
    onRequestRefresh,
  });

  // 按 6072e9be6 恢复（LP-0702）：旧位置 assets/harness/features/settings/instance-settings.js:593-599
  const canRunAuthAction = useCallback(
    (id: string, action: "login" | "logout", { checkLoginBusy = true } = {}) => {
      const curRec = recordRef.current;
      const curBusy = busyFlagsRef.current;
      if (!curRec || curRec.instanceId !== id || curBusy.saving || curBusy.resettingMemories || curBusy.detecting) return false;
      if (typeof isRuntimeBusy === "function" && isRuntimeBusy(id)) return false;
      if (checkLoginBusy && isLoginOpBusyPhase(loginOpsRef.current[id]?.phase ?? "idle")) return false;
      if (!canOpenDesktopApi) return false;
      if (action === "logout") return curRec.connection?.canLogout === true;
      return curRec.connection?.canLogin === true;
    },
    [canOpenDesktopApi, isRuntimeBusy],
  );

  // 用户要求（2026-12-10）：会话实例触发登录时先判断是否需要首次引导；Antigravity 未完成 CLI 首次引导时由服务端返回 onboardingRequired: true，
  // 前端复用统一确认弹窗说明原因，仅提供「打开终端完成登录与引导」与「取消」（不提供跳过引导的入口），用户确认后再拉起纯 agy 并开启自动刷新轮询。（LP-0702 按 6072e9be6 恢复）
  const startLogin = useCallback(
    async (id: string, confirmOnboarding = false) => {
      if (!canOpenDesktopApi || !id) return;
      setLoginOpFor(id, { phase: "launching", command: "", onboarding: false, attempts: 0, emailWatchExhausted: false });
      onStatusMessage("");
      try {
        const res = await instanceAdapter.loginInstance(id, { confirmOnboarding });
        if (!mountedRef.current) return;
        if (res.ok === false) throw new Error(res.message || "无法打开终端登录窗口");
        if (!confirmOnboarding && res.onboardingRequired === true) {
          // 按 6072e9be6 恢复（LP-0702）：旧位置 assets/harness/features/settings/instance-settings.js:632-635；
          // 请求返回时若已切换选中实例，静默将原实例重置为 idle 而不弹出其他实例确认窗。
          if (selectedIdRef.current !== id) {
            setLoginOpFor(id, null);
            return;
          }
          const label = (typeof res.instanceLabel === "string" && res.instanceLabel.trim()) || selectedLabel || id;
          setLoginOpFor(id, { phase: "confirming", command: res.command || "", onboarding: true, attempts: 0, emailWatchExhausted: false });
          setOnboardingDialog({ instanceId: id, label });
          return;
        }
        if (res.launched === false) throw new Error(res.message || "无法打开终端登录窗口");
        const cmd = typeof res.command === "string" ? res.command.trim() : "";
        const isOnboarding = res.onboarding === true || confirmOnboarding;
        setLoginOpFor(id, { phase: "waiting", command: cmd, onboarding: isOnboarding, attempts: 0, emailWatchExhausted: false });
        if (selectedIdRef.current === id) {
          showToast(res.message || (isOnboarding ? "已在终端启动 agy，请依次完成登录与首次引导。" : cmd ? `已在终端启动 ${cmd}` : "已在终端打开登录流程"), {
            variant: "info",
          });
          // 按 6072e9be6 恢复（LP-0712）：旧位置 assets/harness/features/settings/instance-settings.js:677
          onFlushExternalRefresh?.();
        }
      } catch (error) {
        setLoginOpFor(id, null);
        if (mountedRef.current && selectedIdRef.current === id) {
          const msg = toSettingsApiError(error, "打开终端登录失败。").message;
          onStatusMessage(msg);
          showToast(msg, { variant: "error" });
          // 按 6072e9be6 恢复（LP-0712）：旧位置 assets/harness/features/settings/instance-settings.js:685
          onFlushExternalRefresh?.();
        }
      }
    },
    [canOpenDesktopApi, instanceAdapter, onFlushExternalRefresh, onStatusMessage, selectedLabel, setLoginOpFor],
  );

  const requestLogout = useCallback(
    (id: string, label: string, backend: ExtensionBackend) => {
      setLoginOpFor(id, { phase: "confirming_logout", command: "", onboarding: false, attempts: 0, emailWatchExhausted: false });
      setLogoutDialog({ instanceId: id, label, backend });
    },
    [setLoginOpFor],
  );

  // 按 6072e9be6 恢复（LP-0702）：旧位置 assets/harness/features/settings/instance-settings.js:644-656；
  // 确认或取消弹窗后先清理 confirming 状态，切走直接退出；取消或不再满足 canRunAuthAction（如外部已登录）时执行 reconcileFor + flushExternalRefresh。
  const dismissOnboardingDialog = (): string | null => {
    if (!onboardingDialog) return null;
    const id = onboardingDialog.instanceId;
    setOnboardingDialog(null);
    if ((loginOpsRef.current[id]?.phase ?? "idle") === "confirming") {
      setLoginOpFor(id, null);
    }
    return mountedRef.current && selectedIdRef.current === id ? id : null;
  };
  const confirmOnboarding = () => {
    const id = dismissOnboardingDialog();
    if (!id) return;
    if (!canRunAuthAction(id, "login", { checkLoginBusy: false })) {
      reconcileFor(id, recordRef.current);
      if (typeof onFlushExternalRefresh === "function") onFlushExternalRefresh();
      return;
    }
    void startLogin(id, true);
  };
  const cancelOnboarding = () => {
    const id = dismissOnboardingDialog();
    if (!id) return;
    reconcileFor(id, recordRef.current);
    // 按 6072e9be6 恢复（LP-0712 / LP-0702）：旧位置 assets/harness/features/settings/instance-settings.js:649-652
    if (typeof onFlushExternalRefresh === "function") onFlushExternalRefresh();
  };
  const confirmLogout = () => {
    if (!logoutDialog) return;
    const id = logoutDialog.instanceId;
    setLogoutDialog(null);
    void runInstanceLogoutFlow({
      id,
      scope,
      instanceAdapter,
      runtimeBridge,
      mountedRef,
      selectedIdRef,
      recordRef,
      setLoginOpFor,
      onStatusMessage,
      onResetEmailReveal,
      onRecordChange,
      onRequestRefresh,
      onFlushExternalRefresh,
    });
  };
  const cancelLogout = () => {
    if (!logoutDialog) return;
    const id = logoutDialog.instanceId;
    setLogoutDialog(null);
    // LP-0712：setLoginOpFor 同步清空 loginOpsRef.current 后补拉外部刷新。
    setLoginOpFor(id, null);
    onFlushExternalRefresh?.();
  };

  return {
    loginOps,
    loginOpsRef,
    currentLoginOp: loginOps[selectedId] ?? DEFAULT_LOGIN_OP,
    setLoginOpFor,
    reconcileFor,
    flushPendingFocusRefresh,
    startLogin,
    requestLogout,
    dialogProps: {
      onboardingDialog,
      logoutDialog,
      onConfirmOnboarding: confirmOnboarding,
      onCancelOnboarding: cancelOnboarding,
      onConfirmLogout: confirmLogout,
      onCancelLogout: cancelLogout,
    },
  };
}

export function resolveInstanceLogoutDialogCopy(backend: ExtensionBackend, label: string): { title: string; description: string } {
  if (backend === "codex") {
    return {
      title: "退出 Codex 账号",
      description: `确定退出当前 Codex 实例（${label}）的登录状态吗？\n此操作将经官方 codex logout 清除该实例本地保存的登录凭据，不会删除历史会话；退出后可重新登录、切换账号或改用 API 接入。`,
    };
  }
  if (backend === "claude") {
    return {
      title: "退出 Claude 账号",
      description: `确定退出当前 Claude 实例（${label}）的登录状态吗？\n此操作将经官方 claude auth logout 清除该实例本地保存的登录凭据，不会删除历史会话；退出后可重新登录、切换账号或改用 API 接入。`,
    };
  }
  return {
    title: "退出 Antigravity 账号",
    description: `确定退出当前 Antigravity 实例（${label}）的登录状态吗？\n此操作将经官方 agy logout 清除该实例本地保存的 OAuth 凭据，不会删除历史会话；退出后可重新登录或切换其他账号。`,
  };
}

export function InstanceAuthDialogs({
  onboardingDialog,
  logoutDialog,
  onConfirmOnboarding,
  onCancelOnboarding,
  onConfirmLogout,
  onCancelLogout,
}: {
  onboardingDialog: { instanceId: string; label: string } | null;
  logoutDialog: { instanceId: string; label: string; backend: ExtensionBackend } | null;
  onConfirmOnboarding: () => void;
  onCancelOnboarding: () => void;
  onConfirmLogout: () => void;
  onCancelLogout: () => void;
}) {
  const logoutCopy = logoutDialog ? resolveInstanceLogoutDialogCopy(logoutDialog.backend, logoutDialog.label) : null;
  return (
    <>
      <ConfirmDialog
        open={Boolean(onboardingDialog)}
        onOpenChange={open => {
          if (!open) onCancelOnboarding();
        }}
        title="需要先完成 Antigravity 首次引导"
        description={
          onboardingDialog
            ? `当前 Antigravity 实例（${onboardingDialog.label}）尚未完成 CLI 首次引导，直接跳过引导会导致后续编辑消息等功能受阻。\n点击下方按钮将在终端启动 agy，请按界面提示依次完成登录与首次引导；完成后输入 /exit 或关闭窗口，Elves 将自动刷新登录状态。`
            : ""
        }
        tone="info"
        confirmLabel="打开终端完成登录与引导"
        cancelLabel="取消"
        onConfirm={onConfirmOnboarding}
        onCancel={onCancelOnboarding}
      />

      <ConfirmDialog
        open={Boolean(logoutDialog)}
        onOpenChange={open => {
          if (!open) onCancelLogout();
        }}
        title={logoutCopy?.title ?? "退出账号"}
        description={logoutCopy?.description ?? ""}
        tone="danger"
        confirmLabel="退出登录"
        cancelLabel="取消"
        onConfirm={onConfirmLogout}
        onCancel={onCancelLogout}
      />
    </>
  );
}

export type InstanceActionGlyphName = "key" | "login" | "logout" | "arrowUp" | "download";

function renderInstanceActionGlyphPaths(name: InstanceActionGlyphName): ReactNode {
  switch (name) {
    case "key":
      return (
        <>
          <circle cx={7.5} cy={15.5} r={4.5} />
          <path d="m11 12 9.5-9.5M17 6l3 3M14.5 8.5l2.5 2.5" />
        </>
      );
    case "login":
      return (
        <>
          <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
          <path d="M10 17l5-5-5-5M15 12H3" />
        </>
      );
    case "logout":
      return (
        <>
          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
          <path d="M16 17l5-5-5-5M21 12H9" />
        </>
      );
    case "arrowUp":
      return <path d="M12 19V5M6 11l6-6 6 6" />;
    case "download":
      return <path d="M12 4v11m0 0-4-4m4 4 4-4M4 18v1a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1" />;
  }
}

export function InstanceActionGlyph({ name }: { name: InstanceActionGlyphName }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="block shrink-0 p-0 m-0"
    >
      {renderInstanceActionGlyphPaths(name)}
    </svg>
  );
}

export interface InstanceIdentityRowProps {
  backend?: ExtensionBackend;
  connection?: InstanceConnectionInfo | null;
  loadingSkeleton?: boolean;
  loginOp: InstanceLoginOpState;
  canOpenDesktopApi: boolean;
  canOperateIdentity: boolean;
  emailRevealed: boolean;
  onToggleEmailRevealed: () => void;
  onOpenApiSettings: (triggerEl?: HTMLButtonElement | null) => void;
  onStartLogin: () => void;
  onStartLogout: () => void;
}

function resolveIdentityPresentation(
  props: InstanceIdentityRowProps & { connection: InstanceConnectionInfo; apiEntryBtnRef: RefObject<HTMLButtonElement | null> },
): { hintText: string; hintTone: "muted" | "info" | "warning"; rightContent: ReactNode } {
  const {
    backend,
    connection,
    loginOp,
    canOpenDesktopApi,
    canOperateIdentity,
    emailRevealed,
    onToggleEmailRevealed,
    onOpenApiSettings,
    onStartLogin,
    onStartLogout,
    apiEntryBtnRef,
  } = props;

  // 用户要求：全部会话实例（Codex、Claude、Antigravity）在已登录账号信息（邮箱/订阅徽章）右侧提供退出按钮；
  // 遵循安全边界：仅 Elves 本机桌面客户端（canOpenDesktopApi）且服务端确认支持退出（connection.canLogout）时展示。
  // 按 6072e9be6 恢复（LP-0705）：旧位置 assets/harness/features/settings/instance-settings.js:831-836（保留 W6 提交 1fc00bd5d 的三实例退出能力）
  const logoutBusyAriaLabel = backend === "antigravity" ? "正在退出 Antigravity 账号" : backend === "claude" ? "正在退出 Claude 账号" : "正在退出 Codex 账号";
  const logoutNode =
    connection.canLogout === true && canOpenDesktopApi ? (
      <Button
        id="settings-general-logout-entry"
        variant="secondary"
        size="sm"
        // 用户要求：「接入方式」行内全部操作按钮统一为 30px 高度，覆写 Button size="sm" 默认的 32px（h-8 min-h-8）。
        className="h-[30px] min-h-[30px]"
        aria-label={loginOp.phase === "logging_out" ? logoutBusyAriaLabel : "退出登录"}
        disabled={!canOperateIdentity || loginOp.phase === "logging_out" || loginOp.phase === "confirming_logout"}
        aria-busy={loginOp.phase === "logging_out" || undefined}
        leadingIcon={loginOp.phase === "logging_out" ? <Spinner size={12} /> : <InstanceActionGlyph name="logout" />}
        onClick={onStartLogout}
      >
        {loginOp.phase === "logging_out" ? "正在退出…" : "退出登录"}
      </Button>
    ) : null;

  // 用户明确要求：Antigravity 不支持 API 模式接入与设置，固定按账号模式展示，仅 Codex 与 Claude 支持 API 模式；
  // 用户要求：API 接入行优先显示用户设置的名称，留空时回退显示等宽 API 地址；设置入口仅本机端显示。
  if (backend !== "antigravity" && connection.mode === "api") {
    const apiName = typeof connection.apiName === "string" ? connection.apiName.trim() : "";
    const apiUrl = typeof connection.apiUrl === "string" ? connection.apiUrl.trim() : "";
    return {
      hintText: "",
      hintTone: "muted",
      rightContent: (
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 max-[760px]:justify-start">
          {apiName ? (
            <span
              title={apiUrl ? `${apiName} · ${apiUrl}` : apiName}
              className="max-w-[260px] truncate text-[length:var(--control-font-size-md,13px)] font-medium text-fg select-text"
            >
              {apiName}
            </span>
          ) : (
            <span
              title={apiUrl || undefined}
              className="max-w-[280px] truncate font-mono text-[length:var(--code-font-size,12px)] text-fg-secondary select-text"
            >
              {apiUrl || "API 接入"}
            </span>
          )}
          {connection.canConfigureApi === true && canOpenDesktopApi ? (
            <Button
              ref={apiEntryBtnRef}
              id="settings-general-api-entry"
              variant="secondary"
              size="sm"
              // 用户要求：「接入方式」行内全部操作按钮统一为 30px 高度，覆写 Button size="sm" 默认的 32px（h-8 min-h-8）。
              className="h-[30px] min-h-[30px]"
              aria-label="打开 API 设置"
              disabled={!canOperateIdentity}
              onClick={() => onOpenApiSettings(apiEntryBtnRef.current)}
            >
              设置
            </Button>
          ) : null}
        </div>
      ),
    };
  }

  const email = typeof connection.email === "string" ? connection.email.trim() : "";
  const plan = typeof connection.plan === "string" ? connection.plan.trim() : "";
  if (email || plan) {
    const isLoggingOut = loginOp.phase === "logging_out";
    const waitingEmail = !isLoggingOut && !email && backend === "antigravity" && loginOp.phase === "hydrating_email" && !loginOp.emailWatchExhausted;
    return {
      hintText: isLoggingOut ? "正在退出账号…" : waitingEmail ? "正在读取账号邮箱…" : "",
      hintTone: isLoggingOut || waitingEmail ? "info" : "muted",
      rightContent: (
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 max-[760px]:justify-start">
          {email ? (
            <span className="inline-flex min-w-0 items-center gap-1">
              <span
                title={emailRevealed ? email : "点击右侧按钮显示完整邮箱"}
                className="max-w-[240px] truncate font-mono text-[length:var(--code-font-size,12px)] text-fg-secondary select-text"
              >
                {emailRevealed ? email : maskAccountEmail(email)}
              </span>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                // 用户要求：「接入方式」行内全部操作按钮统一为 30px 高度；iconOnly 保持 30×30px 正方形热区，覆写 size="sm" 默认的 32×32px。
                className="h-[30px] min-h-[30px] w-[30px] min-w-[30px]"
                aria-label={emailRevealed ? "隐藏邮箱" : "显示完整邮箱"}
                title={emailRevealed ? "隐藏邮箱" : "显示完整邮箱"}
                aria-pressed={emailRevealed}
                onClick={onToggleEmailRevealed}
              >
                <Icon name={emailRevealed ? "eyeOff" : "eye"} size={14} />
              </Button>
            </span>
          ) : null}
          {plan ? (
            /* 对齐线上基线 .instance-connection-plan：订阅计划标签采用淡紫色胶囊样式。 */
            <span className="inline-flex h-5 items-center rounded-[6px] border border-[color-mix(in_srgb,#ad83e7_45%,transparent)] bg-[color-mix(in_srgb,#ad83e7_15%,transparent)] px-1.5 text-[0.78571rem] font-semibold leading-[18px] text-[color-mix(in_srgb,#ad83e7_65%,var(--text))]">
              {plan}
            </span>
          ) : null}
          {logoutNode}
        </div>
      ),
    };
  }

  if (connection.authenticated === true) {
    return {
      hintText: loginOp.phase === "logging_out" ? "正在退出账号…" : "",
      hintTone: loginOp.phase === "logging_out" ? "info" : "muted",
      rightContent: (
        <div className="flex flex-wrap items-center justify-end gap-2 max-[760px]:justify-start">
          <span className="text-[length:var(--control-font-size-md,13px)] text-muted">账号登录</span>
          {logoutNode}
        </div>
      ),
    };
  }

  const supportsApi = backend !== "antigravity" && connection.canConfigureApi === true && canOpenDesktopApi;
  const supportsLogin = connection.canLogin === true && canOpenDesktopApi;
  if (supportsApi || supportsLogin) {
    const isLaunching = loginOp.phase === "launching";
    const isConfirming = loginOp.phase === "confirming";
    const isWaiting = loginOp.phase === "waiting";
    const cmdText = loginOp.command ? ` ${loginOp.command}` : "";
    const hintText = isLaunching
      ? "正在打开终端登录窗口…"
      : isWaiting
        ? loginOp.onboarding
          ? `已在终端启动${cmdText}，完成登录与引导后将自动刷新，也可点击重新读取。`
          : `已在终端启动${cmdText}，完成登录后将自动刷新，也可点击重新读取。`
        : supportsApi
          ? "尚未登录账号或配置 API，任选一种方式接入。"
          : "尚未登录账号，登录后即可使用此实例。";
    return {
      hintText,
      hintTone: isLaunching || isWaiting ? "info" : "warning",
      rightContent: (
        <div className="flex flex-wrap items-center justify-end gap-2 max-[760px]:justify-start">
          {supportsApi ? (
            <Button
              ref={apiEntryBtnRef}
              id="settings-general-api-entry"
              variant="secondary"
              size="sm"
              // 用户要求：「接入方式」行内全部操作按钮统一为 30px 高度，覆写 Button size="sm" 默认的 32px（h-8 min-h-8）。
              className="h-[30px] min-h-[30px]"
              aria-label="配置 API 接入"
              disabled={!canOperateIdentity || isLaunching || isConfirming}
              leadingIcon={<InstanceActionGlyph name="key" />}
              onClick={() => onOpenApiSettings(apiEntryBtnRef.current)}
            >
              API 接入
            </Button>
          ) : null}
          {supportsLogin ? (
            <Button
              id="settings-general-login-entry"
              variant="primary"
              size="sm"
              // 用户要求：「接入方式」行内全部操作按钮统一为 30px 高度，覆写 Button size="sm" 默认的 32px（h-8 min-h-8）。
              className="h-[30px] min-h-[30px]"
              aria-label={isLaunching ? "正在打开终端登录" : `${supportsApi ? "账号登录" : "登录"}（在终端打开）`}
              aria-busy={isLaunching || undefined}
              disabled={!canOperateIdentity || isLaunching || isConfirming}
              leadingIcon={isLaunching ? <Spinner size={12} /> : <InstanceActionGlyph name="login" />}
              onClick={onStartLogin}
            >
              {isLaunching ? "正在打开…" : supportsApi ? "账号登录" : "登录"}
            </Button>
          ) : null}
        </div>
      ),
    };
  }

  if (connection.authenticated === false) {
    const supportsApiText = backend !== "antigravity";
    return {
      hintText: supportsApiText ? "请在本机桌面端完成账号登录或 API 接入。" : "请在本机桌面端完成账号登录。",
      hintTone: "muted",
      rightContent: <span className="text-[length:var(--control-font-size-md,13px)] text-muted">{supportsApiText ? "未接入" : "未登录"}</span>,
    };
  }

  return { hintText: "", hintTone: "muted", rightContent: <span className="text-[length:var(--control-font-size-md,13px)] text-muted">账号登录</span> };
}

/**
 * 会话实例顶部卡片第 3 行——「接入方式」行：
 * - 用户要求在「显示此实例」下方新增「接入方式」行，统一展示当前实例账号/订阅或 API 名称/地址；
 *   未登录、未接入 API 时采用方案 B（左侧状态说明 + 右侧 30px 纯操作按钮组），行内全部操作按钮统一为 30px 高度；
 * - 遵循 DESIGN.md 第 31 / 31.1 条与用户要求：接入 36px 紧凑槽位（min-h-[36px]），
 *   避免登录过渡态/「正在读取账号邮箱…」提示显隐导致该行高度跳动。
 */
export function InstanceIdentityRow(props: InstanceIdentityRowProps) {
  const apiEntryBtnRef = useRef<HTMLButtonElement | null>(null);
  if (!props.connection) {
    if (!props.loadingSkeleton) return null;
    return (
      <div aria-hidden="true" className="border-t border-line px-4 py-3 max-[760px]:p-3">
        <div className="flex min-h-[36px] items-center justify-between gap-4 max-[760px]:gap-3">
          <SkeletonLine width={60} variant="title" className="shrink-0" />
          <div className="flex min-w-0 items-center justify-end gap-2">
            <SkeletonBox height={14} className="w-[138px] max-[760px]:w-[116px]" />
            <SkeletonBox width={42} height={20} rounded="pill" className="shrink-0" />
          </div>
        </div>
      </div>
    );
  }

  const { hintText, hintTone, rightContent } = resolveIdentityPresentation({
    ...props,
    connection: props.connection,
    apiEntryBtnRef,
  });
  const hintClass = hintTone === "info" ? "text-info" : hintTone === "warning" ? "text-warning-text" : "text-muted";

  const stackIdentityMobile = Boolean(hintText) || props.connection.authenticated === false;
  return (
    <div className="border-t border-line px-4 py-3 max-[760px]:p-3">
      <div
        className={cn(
          "flex min-h-[36px] items-center justify-between gap-4",
          stackIdentityMobile ? "max-[760px]:flex-wrap max-[760px]:gap-y-2.5" : "max-[760px]:flex-nowrap max-[760px]:gap-2.5",
        )}
      >
        <div className={cn("flex min-h-[36px] min-w-0 flex-col justify-center gap-1.5", stackIdentityMobile ? "flex-1 max-[760px]:basis-full" : "shrink-0")}>
          <span className="whitespace-nowrap text-[1rem] font-normal leading-[1.5] text-fg">接入方式</span>
          {hintText ? (
            <span className={cn("min-h-[16px] break-words text-[0.85714rem] leading-[1.5] max-[760px]:text-[0.78571rem]", hintClass)}>{hintText}</span>
          ) : null}
        </div>
        <div
          className={cn(
            "flex min-w-0 items-center justify-end gap-2",
            stackIdentityMobile ? "shrink-0 max-[760px]:w-full max-[760px]:flex-wrap max-[760px]:justify-end" : "flex-1",
          )}
        >
          {rightContent}
        </div>
      </div>
    </div>
  );
}

export interface InstanceHeaderCardProps {
  instances: readonly SettingsInstanceRecord[];
  selectedId: string;
  currentInstance: SettingsInstanceRecord | null;
  record: InstanceSettingsPayload | null;
  loadingSkeleton: boolean;
  controlsLocked: boolean;
  isUninstalled: boolean;
  isDisplayed: boolean;
  displaySwitchDisabled: boolean;
  loginOp: InstanceLoginOpState;
  canOpenDesktopApi: boolean;
  canOperateIdentity: boolean;
  emailRevealed: boolean;
  onSelectInstance: (nextId: string) => void;
  onToggleDisplay: (checked: boolean) => void;
  onToggleEmailRevealed: () => void;
  onOpenApiSettings: (triggerEl?: HTMLButtonElement | null) => void;
  onStartLogin: () => void;
  onStartLogout: () => void;
}

/** 会话实例顶部总览卡片：实例选择、显示开关与接入方式行。 */
export function InstanceHeaderCard(props: InstanceHeaderCardProps) {
  return (
    <SettingsCard>
      <div className="flex min-h-[61px] flex-col justify-center px-4 py-3 max-[760px]:p-3">
        {/* 按 6072e9be6 恢复（LP-0711）：旧位置 features/settings/instance-settings.js:1480-1518,2911-2932（允许未安装项可选安装、报错项置禁不可选，缺失/失效的显式选中目标由 InstanceSelectField 保留禁用态展示且不静默切换） */}
        <InstanceSelectField
          id="settings-general-instance"
          label="会话实例"
          instances={props.instances}
          value={props.selectedId}
          allowUninstalled
          allowUnavailable={false}
          placeholder="请选择会话实例"
          ariaLabel="当前会话实例"
          disabled={props.controlsLocked || props.instances.length === 0}
          onValueChange={props.onSelectInstance}
        />
      </div>
      {/* 用户要求设置行标题与说明不通过 <label> 转发点击触发右侧开关或控件；控件本体已具备完整 aria-label。（LP-0704 / LP-0705 按 6072e9be6 恢复） */}
      <SettingRow
        className="border-t border-line"
        title="显示此实例"
        description={props.isUninstalled ? "尚未安装，请先在下方「版本与升级」安装后开启。" : "所有客户端共用，不影响运行中的任务。"}
        control={
          <Switch
            id="settings-general-display"
            // 按 6072e9be6 恢复（LP-0665）：有当前实例时「显示此实例」开关无障碍名称包含实例名（如「显示此实例：Codex」），无实例时保持「显示此实例」。
            aria-label={
              props.currentInstance ? `显示此实例：${props.currentInstance.label || props.currentInstance.name || props.currentInstance.id}` : "显示此实例"
            }
            checked={props.isDisplayed}
            indeterminate={!props.currentInstance}
            disabled={props.displaySwitchDisabled}
            onCheckedChange={checked => props.onToggleDisplay(Boolean(checked))}
          />
        }
      />
      <InstanceIdentityRow
        backend={props.record?.backend ?? props.currentInstance?.backend}
        connection={props.record?.connection}
        loadingSkeleton={props.loadingSkeleton}
        loginOp={props.loginOp}
        canOpenDesktopApi={props.canOpenDesktopApi}
        canOperateIdentity={props.canOperateIdentity}
        emailRevealed={props.emailRevealed}
        onToggleEmailRevealed={props.onToggleEmailRevealed}
        onOpenApiSettings={props.onOpenApiSettings}
        onStartLogin={props.onStartLogin}
        onStartLogout={props.onStartLogout}
      />
    </SettingsCard>
  );
}
