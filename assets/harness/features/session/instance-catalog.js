// 实例目录加载：读取并应用会话实例目录，渲染实例列表。

import { $, element } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import { createSwitch } from "../../ui/switch.js";
import { loadSidebar, renderSidebar, saveSharedSettings, updateComposer } from "../../core/actions.js";
import { getMainPaneRef, readMainSessionState } from "../../core/pane-registry.js";
import { getNativeConnectionVersion, session } from "../../core/state.js";
import { api } from "../api.js";
import { appearance } from "../appearance/theme.js";
import { assignCreationBackend, creationInstanceId, setCreationInstanceId } from "../composer/creation-state.js";
import { setCreationBackend } from "../composer/new-chat.js";
import { privateInputScope } from "./capabilities.js";
import {
  availableSessionInstances,
  migrateSessionInstances,
  listSessionInstanceOptions,
  reportClaudeRecapDefaults,
  sessionInstanceEnabled,
  sessionInstanceRequest,
  sessionInstances,
  sessionTypes,
  setSessionInstanceRequest,
  setSessionInstances,
  setSessionTypes,
} from "./instances.js";
import { warmCachedModelCatalogs } from "./thread-cache.js";
import { sessionFilterValue } from "../sidebar/filters.js";
import { projectVisibleThreadCounts } from "../sidebar/list-state.js";
import { sharedSettingsState } from "../settings/shared-state.js";

function applySessionCatalog(result) {
  if (!Array.isArray(result.instances) || !Array.isArray(result.types)) return;
  setSessionTypes(result.types.filter(kind => typeof kind.id === "string" && typeof kind.label === "string"));
  setSessionInstances(
    result.instances.filter(
      instance => typeof instance.id === "string" && typeof instance.label === "string" && sessionTypes.some(kind => kind.id === instance.backend),
    ),
  );
  // 若冷启动阶段在 /api/settings/environments 返回前仅基于回退目录做过预迁移，且服务端仍未保存 sessionInstances，
  // 收到真实目录后须按真实 installed/legacyDefault 重新迁移，防止未安装 Codex 被持久化为 true，
  // 同时绝不抹除已存在的本地或共享实例开关。
  if (applySessionPreferences.migratedFromFallback && sharedSettingsState.settings.sessionInstances === null) {
    appearance.sessionInstances = null;
  }
  applySessionPreferences.migratedFromFallback = false;
  applySessionPreferences();
  warmCachedModelCatalogs(
    availableSessionInstances()
      .filter(instance => sessionInstanceEnabled(instance.id))
      .map(instance => instance.id),
  );
  renderSessionInstances();
  if (getMainPaneRef("form")) {
    renderSidebar();
    updateComposer();
  }
}
export function applySessionPreferences() {
  const fromFallback = !sessionInstances.length;
  if (migrateSessionInstances(appearance, availableSessionInstances())) {
    applySessionPreferences.migratedFromFallback = fromFallback;
  }
  const filter = sessionFilterValue();
  if (JSON.stringify(appearance.sessionFilter) !== JSON.stringify(filter)) {
    appearance.sessionFilter = filter;
  }
  const readyOptions = listSessionInstanceOptions({ requireReady: true, includeBackend: true });
  if (!readyOptions.some(option => option.value === creationInstanceId)) {
    const next = readyOptions[0];
    if (next && readMainSessionState().creating) setCreationBackend(next.value);
    else if (next) {
      setCreationInstanceId(next.value);
      assignCreationBackend(next.backend);
    }
  }
}
export async function loadSessionInstances(force = false) {
  const scope = privateInputScope(session);
  const owner = JSON.stringify([scope, sharedSettingsState.epoch, getNativeConnectionVersion()]);
  // 设置各页可共用扫描，但服务或原生连接重建后不能接收旧目录；强制检测不能被普通在途读取吞掉。
  if (sessionInstanceRequest?.catalogOwner === owner) {
    if (!force || sessionInstanceRequest.force) return sessionInstanceRequest;
    await sessionInstanceRequest.catch(() => {});
    if (JSON.stringify([privateInputScope(session), sharedSettingsState.epoch, getNativeConnectionVersion()]) !== owner)
      throw new DOMException("实例检测已失效", "AbortError");
    return loadSessionInstances(true);
  }
  const deviceId = session?.device.id;
  const request = api("/api/settings/environments", { force })
    .then(result => {
      if (session?.device.id === deviceId && JSON.stringify([privateInputScope(session), sharedSettingsState.epoch, getNativeConnectionVersion()]) === owner) {
        applySessionCatalog(result);
        reportClaudeRecapDefaults(result, scope);
      }
      return result;
    })
    .finally(() => {
      if (sessionInstanceRequest === request) setSessionInstanceRequest(null);
    });
  request.deviceId = deviceId;
  request.scope = scope;
  request.catalogOwner = owner;
  request.force = force;
  setSessionInstanceRequest(request);
  return request;
}
export async function setInstanceDisplay(id, enabled) {
  const target = availableSessionInstances().find(instance => instance.id === id);
  if (typeof enabled !== "boolean" || !target || (enabled && target.installed === false)) return;
  // 用户要求实例显示设置跨端共享；只改显示入口，不停止任一实例的原生任务。
  migrateSessionInstances(appearance, availableSessionInstances());
  applySessionPreferences.migratedFromFallback = false;
  const next = { ...appearance.sessionInstances, [id]: enabled };
  const patch = { sessionInstances: sharedSettingsState.settings.sessionInstances === null ? next : { [id]: enabled } };
  const filter = sessionFilterValue();
  if (filter !== "all") {
    const selected = filter.filter(value => next[value] === true);
    patch.sessionFilter = selected.length ? selected : "all";
  }
  await saveSharedSettings(patch);
  applySessionPreferences();
  projectVisibleThreadCounts.clear();
  renderSidebar();
  updateComposer();
  void loadSidebar(null, { fresh: true }).catch(error => notice(error.message, true));
}
export function renderSessionInstances() {
  const root = $("#appearance-session-instances");
  if (!root) return;
  root.replaceChildren();
  for (const kind of sessionTypes) {
    const instances = availableSessionInstances().filter(instance => instance.backend === kind.id);
    if (!instances.length) continue;
    const group = element("section", "session-instance-group");
    group.append(element("h4", "", `${kind.label}（${instances.length}）`));
    for (const instance of instances) {
      // 用户要求设置内实例开关行使用非交互 div 容器，避免点击实例名称或路径误切开关。
      const row = element("div", "appearance-notification-row session-instance-row");
      const copy = element("span", "appearance-environment-copy");
      copy.append(element("strong", "", instance.label), element("small", "muted", instance.status || "可接入"));
      if (instance.executable) copy.append(element("small", "muted session-instance-path", instance.executable));
      const uninstalled = instance.installed === false;
      const control = createSwitch({
        checked: !uninstalled && sessionInstanceEnabled(instance.id),
        disabled: uninstalled,
        ariaLabel: `显示此实例：${instance.label}`,
      });
      control.dataset.instanceId = instance.id;
      control.onchange = () => {
        void setInstanceDisplay(instance.id, control.checked).catch(error => {
          notice(error.message, true);
          renderSessionInstances();
        });
      };
      row.append(copy, control);
      group.append(row);
    }
    root.append(group);
  }
}
