// 仅供浏览器回归使用。挂载真实管理器，只在 Tauri 命令边界控制响应和完成顺序。
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react/pure";
import { createDateTimePicker, openDateTimePicker } from "@harness-ui/datetime.js";
import { closePopup, openPopup } from "@harness-ui/popup.js";
import { HarnessModalDialog } from "../src/components/harness/HarnessModalDialog";
import { App } from "../src/ManagementApp";
import { defaultSettings } from "../src/management-screens";

const loads = [];
const writes = [];
const unexpected = [];

function capture(requests, payload) {
  const response = Promise.withResolvers();
  requests.push({ ...response, ...structuredClone(payload) });
  return response.promise;
}

async function invoke(name, { command, payload } = {}) {
  if (name === "ensure_proxy_service") return { status: "disabled" };
  if (name === "manager_command") {
    switch (command) {
      case "load_settings":
        return capture(loads, payload);
      case "save_settings":
        return capture(writes, payload);
      case "load_ccs_providers":
        return { providers: [] };
      case "local_proxy_status":
        return { listening: false, enabled: false };
      case "read_local_proxy_logs":
        return { entries: [] };
      case "list_active_relay_models":
        return { models: [] };
      case "settings_revision":
        return { revision: payload.revision };
    }
  }
  unexpected.push({ name, command });
  throw new Error(`未声明的管理器命令：${name}/${command}`);
}

const byRole = (role, name) => screen.getByRole(role, { name });

function openMenu() {
  const trigger = document.createElement("button");
  trigger.textContent = "渠道";
  trigger.menuOptions = [{ value: "a", label: "渠道 A", action() {} }];
  document.querySelector(".topbar-actions").append(trigger);
  openPopup(trigger);
}

function openCalendar() {
  const trigger = createDateTimePicker({ label: "发送时间" });
  document.querySelector(".topbar-actions").append(trigger);
  openDateTimePicker(trigger);
}

function openModal() {
  const modal = render(
    <HarnessModalDialog open title="编辑" onClose={() => modal.unmount()}>
      <button data-tooltip="名称说明">名称</button>
      <button data-tooltip="地址说明">地址</button>
    </HarnessModalDialog>,
  );
}

window.__TAURI__ = { core: { invoke } };
window.manager = {
  loads,
  writes,
  unexpected,
  cleanup,
  screen,
  fireEvent,
  openMenu,
  closeMenu: () => closePopup(false),
  openCalendar,
  openModal,
  moveToNextAnchor() {
    const first = byRole("button", "名称");
    const next = byRole("button", "地址");
    act(() => {
      fireEvent.mouseOut(first, { relatedTarget: next });
      fireEvent.mouseOver(next, { relatedTarget: first });
    });
  },
  tooltip: () => screen.queryByRole("tooltip")?.textContent ?? null,
  button: name => byRole("button", name),
  toggle: name => byRole("switch", name),
  prompt: () => byRole("textbox", "自定义上下文压缩提示词"),
  async reject(request, message) {
    await act(async () => request.reject(new Error(message)));
  },
  async load(revision, settings = {}) {
    await act(async () => loads.at(-1).resolve({ revision, settings: { ...defaultSettings, ...settings } }));
  },
  async reply(index, revision, status = "completed") {
    const write = writes[index];
    await act(async () => write.resolve({ revision, status, settings: write.args.settings, message: status === "failed" ? "代理同步失败" : "已保存" }));
  },
};
render(<App />, { container: document.getElementById("app") });
