import { showToast } from "@elves/ui";
import { useCallback } from "react";
import {
  REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE,
  type RemoteAccessApiAdapter,
  type RemoteAccessDevice,
  type RemoteAccessSettings,
  type RemoteAccessStatusResponse,
  isRemoteAccessPermissionError,
  isZrokEmail,
  isZrokToken,
  normalizeFrpConfig,
  validateAccessKey,
  validateFixedTunnelName,
  validateFrpSaveInput,
  validateRemoteAccessSettings,
} from "./remoteAccessModel";
import { type RemoteAccessStateBundle, formatRemoteActionError } from "./useRemoteAccessState";

export interface UseRemoteAccessActionsOptions {
  adapter: RemoteAccessApiAdapter;
  state: RemoteAccessStateBundle;
  onCopyText?: (value: string) => Promise<boolean> | boolean;
}

async function writeClipboardText(value: string): Promise<boolean> {
  if (!value) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function performSaveZrokSetupValue(adapter: RemoteAccessApiAdapter, state: RemoteAccessStateBundle, value: string): Promise<void> {
  const { refs } = state;
  if (state.settings.zrokSetupValue === value) return;
  const next: RemoteAccessSettings = { ...state.settings, zrokSetupValue: value };
  const result = await adapter.saveSettings(next, false, refs.abortControllerRef.current?.signal);
  if (!refs.mountedRef.current) return;
  if (result?.status !== "ok") throw new Error(result?.message || "zrok 配置保存失败");
  const merged: RemoteAccessSettings = { ...next, ...(result.settings ?? {}) };
  state.setSettings(merged);
  refs.loadedZrokSetupValueRef.current = merged.zrokSetupValue;
  refs.zrokInputDirtyRef.current = false;
}

async function performCommitRemoteAccessSettings(
  adapter: RemoteAccessApiAdapter,
  state: RemoteAccessStateBundle,
  next: RemoteAccessSettings,
  successMessage = "",
): Promise<void> {
  const { refs } = state;
  const validationError = validateRemoteAccessSettings(next);
  if (validationError) throw new Error(validationError);
  const previous = { ...state.settings };
  const previousPortText = state.portText;
  const previousExpiryText = state.expiryText;
  state.setSettings(next);
  let result: RemoteAccessStatusResponse;
  try {
    result = await adapter.saveSettings(next, true, refs.abortControllerRef.current?.signal);
  } catch (error) {
    if (refs.mountedRef.current) {
      state.setSettings(previous);
      state.setPortText(previousPortText);
      state.setExpiryText(previousExpiryText);
    }
    throw error;
  }
  if (!refs.mountedRef.current) return;
  refs.settingsDirtyRef.current = false;
  if (result?.status !== "ok") {
    state.setSettings(previous);
    state.setPortText(previousPortText);
    state.setExpiryText(previousExpiryText);
    throw new Error(result?.message || "配置未应用");
  }
  state.adoptStatus(result);
  if (result.error) throw new Error(result.error);

  const savedSettings = result.settings;
  if (
    savedSettings &&
    (Object.keys(next) as Array<keyof RemoteAccessSettings>).some(key => savedSettings[key] !== undefined && savedSettings[key] !== next[key])
  ) {
    showToast("请核对保存结果，服务正在使用已保存的配置。", { variant: "warning" });
    return;
  }
  const zrokNotice =
    result.zrok?.state === "ready" ? "zrok 固定公网可访问。" : result.zrok?.bound && result.zrok?.fixedName ? "zrok 固定公网正在启动并验证访问。" : "";
  const keyConfigured = result.accessKeyConfigured ?? state.credentials?.accessKeyConfigured ?? false;
  const authNotice = keyConfigured ? "" : "访问密钥尚未设置，网页只显示登录页，无法进入会话。";
  const okMessage = successMessage || (result.running ? `设置已保存，远程网页服务已启动。${zrokNotice}${authNotice}` : "设置已保存，远程访问已关闭。");
  showToast(okMessage, { variant: "success" });
}

async function performZrokAction(adapter: RemoteAccessApiAdapter, state: RemoteAccessStateBundle): Promise<void> {
  const { refs } = state;
  const zrok = state.status?.zrok;
  if (!zrok) return;
  const zrokTrimmed = state.zrokValue.trim();
  const emailInput = isZrokEmail(state.zrokValue);
  const tokenInput = isZrokToken(state.zrokValue);
  const normalizedName = state.fixedNameValue.trim().toLowerCase();
  const signal = refs.abortControllerRef.current?.signal;

  if (zrok.installed && !emailInput) {
    const latest = await adapter.getStatus(signal);
    if (!refs.mountedRef.current) return;
    state.adoptStatus(latest);
    if (latest?.status !== "ok") throw new Error(latest?.message || "无法确认远程服务状态，请稍后重试。");
    if (!latest.enabled || !latest.running) throw new Error("请先启用上方「远程会话网页」。");
  }
  if (zrokTrimmed) await performSaveZrokSetupValue(adapter, state, zrokTrimmed);
  if (!zrok.installed) {
    const result = await adapter.downloadZrok(signal);
    if (!refs.mountedRef.current) return;
    state.adoptStatus(result);
    if (result?.status !== "ok") throw new Error(result?.message || "zrok 下载任务启动失败");
    showToast("已开始下载 zrok 程序。", { variant: "info" });
    return;
  }
  if (emailInput) {
    const result = await adapter.registerZrok(zrokTrimmed, signal);
    if (!refs.mountedRef.current) return;
    if (result?.status !== "ok") throw new Error(result?.message || "zrok 注册失败");
    showToast(result.message || "注册邮件已发送，请检查邮箱。", { variant: "success" });
    return;
  }
  const targetFixedName = tokenInput ? normalizedName : (zrok.fixedName ?? "");
  const result = await adapter.startZrok({ token: tokenInput ? zrokTrimmed : "", fixedName: targetFixedName }, signal);
  if (!refs.mountedRef.current) return;
  state.adoptStatus(result);
  if (result?.status !== "ok") throw new Error(result?.message || "zrok 公网启动失败");
  refs.fixedNameDirtyRef.current = false;
  state.setFixedNameValue(result.zrok?.fixedName || targetFixedName);
  showToast(
    result.primary?.provider === "frp"
      ? "zrok 绑定已保存，可验证并应用为主链路。"
      : result.zrok?.state === "ready"
        ? "zrok 固定公网已启动。"
        : "zrok 固定公网正在启动并验证访问。",
    { variant: "success" },
  );
}

async function performExecutePrimaryAction(adapter: RemoteAccessApiAdapter, state: RemoteAccessStateBundle, action: "test" | "apply"): Promise<void> {
  const { refs } = state;
  state.setPrimaryOperation(action);
  state.setPrimaryFeedback(null);
  const signal = refs.abortControllerRef.current?.signal;
  try {
    if (state.editingPrimary === "frp") {
      const frpError = validateFrpSaveInput(state.frpConfig, state.frpToken);
      if (frpError) throw new Error(frpError);
      const normalized = normalizeFrpConfig(state.frpConfig);
      const trimmedToken = state.frpToken.trim();
      const savedFrp = await adapter.saveFrp({ config: normalized, token: trimmedToken }, signal);
      if (savedFrp?.status !== "ok") throw new Error(savedFrp?.message || "FRP 配置保存失败");
      state.setFrpConfig(normalized);
      refs.frpTokenDirtyRef.current = false;
      state.updateLoadedFrpToken(trimmedToken);
      state.setFrpToken(trimmedToken);
      state.setFrpTokenVisible(false);
    } else {
      const zrok = state.status?.zrok;
      if (zrok) {
        const zrokTrimmed = state.zrokValue.trim();
        const normalizedName = state.fixedNameValue.trim().toLowerCase();
        const setupChanged = zrokTrimmed !== String(state.settings.zrokSetupValue || "").trim() || refs.fixedNameDirtyRef.current;
        if (setupChanged) {
          if (zrokTrimmed) await performSaveZrokSetupValue(adapter, state, zrokTrimmed);
          if (state.settings.enabled) {
            if (isZrokEmail(state.zrokValue)) throw new Error("当前输入是注册邮箱，请先点击右侧「注册公网」，收到 token 后再测试主入口。");
            if (!zrok.installed) throw new Error("请先下载 zrok 程序。");
            if (!isZrokToken(state.zrokValue)) throw new Error("请输入 zrok token。");
            const nameError = validateFixedTunnelName(normalizedName);
            if (nameError) throw new Error(nameError);
            const started = await adapter.startZrok({ token: zrokTrimmed, fixedName: normalizedName }, signal);
            if (!refs.mountedRef.current) return;
            state.adoptStatus(started);
            if (started?.status !== "ok") throw new Error(started?.message || "zrok 配置保存失败");
            refs.fixedNameDirtyRef.current = false;
            state.setFixedNameValue(started.zrok?.fixedName || normalizedName);
          }
        }
      }
    }

    if (!state.settings.enabled && action === "test") {
      const activeProvider = state.status?.primary?.provider === "frp" ? "frp" : "zrok";
      const savedText =
        state.editingPrimary === "frp"
          ? activeProvider === "frp"
            ? "FRP 主链路配置已保存；启用远程会话网页后可测试入口。"
            : "FRP 候选配置已保存；启用远程会话网页后可测试入口。"
          : "zrok 配置已保存；启用远程会话网页后可测试入口。";
      state.setPrimaryFeedback({ text: savedText, kind: "success" });
      return;
    }
    const result =
      action === "apply" ? await adapter.applyPrimaryRoute(state.editingPrimary, signal) : await adapter.testPrimaryRoute(state.editingPrimary, signal);
    if (result?.status !== "ok") throw new Error(result?.message || "主入口验证失败");
    state.setPrimaryFeedback({ text: result.message || "操作完成。", kind: result.httpsReady === false ? "warning" : "success" });
  } catch (error) {
    if (isRemoteAccessPermissionError(error)) throw error;
    state.setPrimaryFeedback({ text: formatRemoteActionError(error), kind: "error" });
  } finally {
    try {
      await state.refresh({ force: true });
    } finally {
      if (refs.mountedRef.current) state.setPrimaryOperation(null);
    }
  }
}

async function performSaveAccessKey(adapter: RemoteAccessApiAdapter, state: RemoteAccessStateBundle, trimmedKey: string): Promise<void> {
  const { refs } = state;
  const result = await adapter.setKey(trimmedKey, refs.abortControllerRef.current?.signal);
  if (!refs.mountedRef.current) return;
  if (result?.status !== "ok") throw new Error(result?.message || "访问密钥保存失败");
  refs.loginLockRevisionRef.current += 1;
  const savedKey = result.key || trimmedKey;
  refs.loadedKeyValueRef.current = savedKey;
  refs.keyDirtyRef.current = false;
  state.setKeyDirty(false);
  state.setKeyValue(savedKey);
  state.setKeyVisible(false);
  state.setCredentials(prev => ({ ...(prev ?? { status: "ok" }), ...result, key: savedKey }));
  if (typeof result.loginLocked === "boolean") state.setLoginLocked(result.loginLocked);
  await state.refresh({ force: true });
  if (refs.mountedRef.current) {
    showToast(
      result.loginLocked === true ? "访问密钥已保存，登录仍处于锁定状态。请生成不同的新密钥并保存。" : "访问密钥已保存并生效；原有设备需使用新密钥重新登录。",
      { variant: result.loginLocked === true ? "warning" : "success" },
    );
  }
}

/**
 * 远程会话配置页写操作与命令调度 Hook：
 * 封装设置保存、FRP/zrok 主链路测试与切换、ngrok 第二线路、访问密钥生成/保存与设备撤销。
 */
export function useRemoteAccessActions({ adapter, state, onCopyText }: UseRemoteAccessActionsOptions) {
  const { refs } = state;

  const runAction = useCallback(
    async (operation: () => Promise<void>, actionKey = "") => {
      state.setBusy(true);
      state.setActiveAction(actionKey);
      try {
        await operation();
      } catch (error) {
        if (!refs.mountedRef.current) return;
        if (isRemoteAccessPermissionError(error)) {
          state.setPermissionDenied(true);
          state.setPermissionMessage(error.message || REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE);
          return;
        }
        showToast(formatRemoteActionError(error), { variant: "danger" });
      } finally {
        if (refs.mountedRef.current) {
          state.setBusy(false);
          state.setActiveAction("");
        }
      }
    },
    [refs.mountedRef, state],
  );

  const handleCopyText = useCallback(
    async (value: string, scope: "primary" | "status" = "status") => {
      if (!value) return;
      const copied = onCopyText ? await onCopyText(value) : await writeClipboardText(value);
      if (!refs.mountedRef.current) return;
      if (scope === "primary") {
        state.setPrimaryFeedback(copied ? { text: "已复制到剪贴板。", kind: "success" } : { text: "复制失败，请手动选择文本复制。", kind: "error" });
        return;
      }
      showToast(copied ? "已复制到剪贴板" : "复制失败，请手动选择文本复制", { variant: copied ? "success" : "danger" });
    },
    [onCopyText, refs.mountedRef, state],
  );

  const commitRemoteAccessSettings = useCallback(
    (next: RemoteAccessSettings, successMessage = "") => performCommitRemoteAccessSettings(adapter, state, next, successMessage),
    [adapter, state],
  );

  const handleToggleWebService = useCallback(
    (checked: boolean) => {
      state.setPrimaryFeedback(null);
      void runAction(() => commitRemoteAccessSettings({ ...state.settings, enabled: checked }), "toggleWeb");
    },
    [commitRemoteAccessSettings, runAction, state],
  );

  const handleSaveServiceSettings = useCallback(() => {
    void runAction(() => commitRemoteAccessSettings({ ...state.settings }), "saveService");
  }, [commitRemoteAccessSettings, runAction, state.settings]);

  const handleToggleNgrok = useCallback(
    (checked: boolean) => {
      void runAction(
        () =>
          commitRemoteAccessSettings({ ...state.settings, ngrokEnabled: checked }, checked ? "ngrok 第二线路已启用。" : "ngrok 第二线路已停用，Token 已保留。"),
        "toggleNgrok",
      );
    },
    [commitRemoteAccessSettings, runAction, state.settings],
  );

  const handleSaveNgrokToken = useCallback(() => {
    void runAction(async () => {
      const nextToken = state.ngrokToken.trim();
      const result = await adapter.saveNgrok(nextToken, refs.abortControllerRef.current?.signal);
      if (!refs.mountedRef.current) return;
      if (result?.status !== "ok") throw new Error(result?.message || "ngrok 验证失败");
      refs.ngrokTokenRevisionRef.current += 1;
      state.updateLoadedNgrokToken(nextToken);
      refs.ngrokTokenDirtyRef.current = false;
      state.setNgrokTokenConfigured(true);
      state.setNgrokToken(nextToken);
      state.setNgrokTokenVisible(false);
      await state.refresh({ force: true });
      if (refs.mountedRef.current) showToast(result.message || "ngrok Token 已保存并通过测试。", { variant: "success" });
    }, "ngrokSave");
  }, [adapter, refs, runAction, state]);

  const handleZrokAction = useCallback(() => {
    void runAction(() => performZrokAction(adapter, state), "zrokAction");
  }, [adapter, runAction, state]);

  const handleTestZrokUrl = useCallback(() => {
    void runAction(async () => {
      if (!state.status?.zrok?.publicUrl) return;
      const result = await adapter.testZrok(refs.abortControllerRef.current?.signal);
      if (!refs.mountedRef.current) return;
      await state.refresh({ force: true });
      if (!refs.mountedRef.current) return;
      if (result?.status !== "ok") throw new Error(result?.message || "公网访问验证失败，请检查网络连接后重试。");
      showToast(result.message || "公网访问验证通过。", { variant: "success" });
    }, "zrokTest");
  }, [adapter, refs, runAction, state]);

  const handleExecutePrimary = useCallback(
    (action: "test" | "apply") => {
      void runAction(() => performExecutePrimaryAction(adapter, state, action), `primary:${action}`);
    },
    [adapter, runAction, state],
  );

  const handleOpenFrpDirectory = useCallback(async () => {
    state.setOpeningDirectory(true);
    try {
      const result = await adapter.openFrpDirectory(refs.abortControllerRef.current?.signal);
      if (result?.status !== "ok") throw new Error(result?.message || "打开 frp 程序目录失败");
      if (result.message) state.setPrimaryFeedback({ text: result.message, kind: "success" });
    } catch (error) {
      if (isRemoteAccessPermissionError(error)) {
        state.setPermissionDenied(true);
        state.setPermissionMessage(error.message || REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE);
      } else {
        state.setPrimaryFeedback({ text: formatRemoteActionError(error), kind: "error" });
      }
    } finally {
      if (refs.mountedRef.current) state.setOpeningDirectory(false);
    }
  }, [adapter, refs, state]);

  const executeGenerateKey = useCallback(async () => {
    await runAction(async () => {
      const result = await adapter.generateKey(refs.abortControllerRef.current?.signal);
      if (!refs.mountedRef.current) return;
      if (result?.status !== "ok" || !result.key) throw new Error(result?.message || "密钥生成失败");
      refs.keyDirtyRef.current = true;
      state.setKeyDirty(true);
      state.setKeyValue(result.key);
      state.setKeyVisible(false);
      showToast(
        state.loginLocked
          ? "随机密钥已生成，尚未保存。请点击右侧「保存」；只有不同的新密钥保存成功后才会解除登录锁定，并使原有设备重新登录。"
          : "随机密钥已生成，尚未保存。点击右侧「保存」后生效，当前设备授权不受影响。",
        { variant: "info" },
      );
    }, "generateKey");
  }, [adapter, refs, runAction, state]);

  const executeSaveKey = useCallback(
    async (nextKey: string) => {
      // 按 6072e9be6 恢复（LP-0661）：旧位置 assets/harness/features/remote-access.js:1252-1257
      const trimmedKey = typeof nextKey === "string" ? nextKey.trim() : "";
      if (validateAccessKey(trimmedKey)) {
        showToast("密钥需为 8–64 个非空格 ASCII 字符。", { variant: "danger" });
        return;
      }
      await runAction(() => performSaveAccessKey(adapter, state, trimmedKey), "saveKey");
    },
    [adapter, runAction, state],
  );

  const executeRevokeDevice = useCallback(
    async (device: RemoteAccessDevice) => {
      await runAction(async () => {
        const result = await adapter.revokeDevice(device.id, refs.abortControllerRef.current?.signal);
        if (!refs.mountedRef.current) return;
        if (result?.status !== "ok") throw new Error(result?.message || "撤销失败");
        await state.refresh({ force: true });
        if (refs.mountedRef.current) showToast("设备授权已撤销。", { variant: "success" });
      }, `revoke:${device.id}`);
    },
    [adapter, refs, runAction, state],
  );

  return {
    handleCopyText,
    handleToggleWebService,
    handleSaveServiceSettings,
    handleToggleNgrok,
    handleSaveNgrokToken,
    handleZrokAction,
    handleTestZrokUrl,
    handleExecutePrimary,
    handleOpenFrpDirectory,
    executeGenerateKey,
    executeSaveKey,
    executeRevokeDevice,
  };
}
