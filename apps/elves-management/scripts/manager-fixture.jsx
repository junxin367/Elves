// 仅供浏览器回归使用。挂载真实管理器，只在 Tauri 命令边界控制响应和完成顺序。
import { Button, ContainerDialog, DateTimePicker, PopoverMenu } from "@elves/ui";
import { act, cleanup as rtlCleanup, fireEvent, render, screen } from "@testing-library/react/pure";
import { Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  dismissFloatingOverlays,
  focusDialogOnMount,
  registerFloatingOverlayDismiss,
  shouldDeferEscapeToTooltip,
} from "../src/lib/manager-runtime";
import { App } from "../src/ManagementApp";
import { defaultSettings } from "../src/management-screens";

const loads = [];
const writes = [];
const unexpected = [];

const mockState = {
  proxyStatus: {
    status: "ok",
    message: "",
    enabled: false,
    startupEnabled: true,
    listening: false,
    host: "127.0.0.1",
    port: 45221,
    lanListening: false,
    lanAddresses: [],
    activeTargetType: "none",
    activeRelayId: "",
    activeRelayName: "",
    aggregateRelayName: null,
    upstreamBaseUrl: "",
    logPath: "C:/elves/proxy.log",
    latestRequestAtMs: null,
    recentCount: 0,
  },
  proxyLogs: [],
  logDetails: Object.create(null),
  activeRelayModels: [],
  activeRouteName: "",
  probeProtocols: [],
  defaultPrompt: "",
};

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
        return { status: "ok", message: "", dbPath: "", providers: [] };
      case "local_proxy_status":
        return structuredClone(mockState.proxyStatus);
      case "read_local_proxy_logs":
        return { status: "ok", message: "", path: mockState.proxyStatus.logPath, entries: structuredClone(mockState.proxyLogs), limit: 1000 };
      case "read_local_proxy_log_detail": {
        const id = payload?.args?.request?.id;
        return { status: "ok", message: "", path: mockState.proxyStatus.logPath, entry: structuredClone(mockState.logDetails[id] ?? null) };
      }
      case "clear_local_proxy_logs":
        mockState.proxyLogs = [];
        return { status: "ok", message: "已清空全部代理日志。", path: mockState.proxyStatus.logPath, entries: [], limit: 1000 };
      case "probe_relay_protocols":
        return {
          status: "ok",
          message: "四协议探测完成。",
          detectedProtocols: structuredClone(mockState.probeProtocols),
          detectedAtMs: 1734000000000,
        };
      case "list_active_relay_models":
        return {
          status: "ok",
          message: "",
          activeRouteName: mockState.activeRouteName,
          models: structuredClone(mockState.activeRelayModels),
        };
      case "settings_revision":
        return { revision: payload.revision };
    }
  }
  unexpected.push({ name, command });
  throw new Error(`未声明的管理器命令：${name}/${command}`);
}

const byRole = (role, name) => screen.getByRole(role, { name });

const fixtureHosts = new Set();
let closeActiveMenu = null;

function createTopbarHost() {
  const host = document.createElement("span");
  document.querySelector(".topbar-actions")?.append(host);
  fixtureHosts.add(host);
  return host;
}

function openMenu() {
  const host = createTopbarHost();
  function FixtureMenuHost() {
    const [mounted, setMounted] = useState(true);
    const [open, setOpen] = useState(true);
    const actionsRef = useRef(null);
    useEffect(() => {
      const close = () => {
        act(() => {
          setOpen(false);
        });
      };
      closeActiveMenu = close;
      const unregister = registerFloatingOverlayDismiss(() => {
        actionsRef.current?.unmount();
        setOpen(false);
        setMounted(false);
      });
      return () => {
        unregister();
        if (closeActiveMenu === close) closeActiveMenu = null;
      };
    }, []);
    if (!mounted) return null;
    return (
      <PopoverMenu
        open={open}
        onOpenChange={setOpen}
        actionsRef={actionsRef}
        trigger={<button type="button">渠道</button>}
        items={[{ id: "a", label: "渠道 A" }]}
        className="manager-fixture-menu"
      />
    );
  }
  render(<FixtureMenuHost />, { container: host });
  // 立即刷新打开态计算样式，确保紧接着调用 closeMenu() 时浏览器已建立 before-change style 以正常播放 120ms 淡出过渡。
  const popup = document.querySelector(".manager-fixture-menu");
  if (popup) {
    void getComputedStyle(popup).opacity;
    void getComputedStyle(popup).transform;
  }
}

function closeMenu() {
  closeActiveMenu?.();
}

function openCalendar() {
  const host = createTopbarHost();
  function FixtureCalendarHost() {
    const [mounted, setMounted] = useState(true);
    const [open, setOpen] = useState(true);
    useEffect(() => {
      return registerFloatingOverlayDismiss(() => {
        setOpen(false);
        setMounted(false);
      });
    }, []);
    if (!mounted) return null;
    return (
      <DateTimePicker
        open={open}
        onOpenChange={setOpen}
        label="发送时间"
        popoverClassName="manager-fixture-calendar"
      />
    );
  }
  render(<FixtureCalendarHost />, { container: host });
}

function openModal() {
  function FixtureModalHost({ onUnmount }) {
    const firstBtnRef = useRef(null);
    return (
      <ContainerDialog
        open
        title="编辑"
        closeOnBackdropClick={false}
        initialFocus={firstBtnRef}
        onOpenChange={(nextOpen, eventDetails) => {
          if (nextOpen) return;
          if (shouldDeferEscapeToTooltip(eventDetails)) {
            eventDetails.cancel();
            return;
          }
          onUnmount();
        }}
      >
        <button
          ref={(node) => {
            firstBtnRef.current = node;
            focusDialogOnMount(node);
          }}
          type="button"
          data-tooltip="名称说明"
        >
          名称
        </button>
        <button type="button" data-tooltip="地址说明">地址</button>
      </ContainerDialog>
    );
  }
  const modal = render(<FixtureModalHost onUnmount={() => modal.unmount()} />);
}

function mountButtonVariantsPreview() {
  const host = document.createElement("div");
  host.id = "manager-button-variants-preview";
  document.body.append(host);
  fixtureHosts.add(host);
  let dangerSoftClicks = 0;
  window.manager.dangerSoftClicks = 0;
  render(
    <div style={{ display: "flex", gap: "8px", padding: "8px" }}>
      <Button
        data-testid="variant-danger-soft"
        size="sm"
        variant="danger-soft"
        onClick={() => {
          dangerSoftClicks += 1;
          window.manager.dangerSoftClicks = dangerSoftClicks;
        }}
      >
        停止任务
      </Button>
      <Button data-testid="variant-danger-soft-disabled" disabled size="sm" variant="danger-soft">
        已禁用
      </Button>
      <Button data-testid="variant-primary" size="md" variant="primary">
        保存
      </Button>
      <Button data-testid="variant-secondary" size="sm" variant="secondary">
        取消
      </Button>
      <Button data-testid="variant-ghost" size="sm" variant="ghost">
        幽灵
      </Button>
      <Button aria-label="图标删除" className="text-[16px]" data-testid="variant-icon-sm" iconOnly size="sm" variant="ghost">
        <Trash2 aria-hidden="true" size={16} />
      </Button>
      <Button aria-label="图标切换" className="text-[16px]" data-testid="variant-icon-md" iconOnly size="md" variant="secondary">
        <Trash2 aria-hidden="true" size={16} />
      </Button>
    </div>,
    { container: host },
  );
}

function setMockData(patch = {}) {
  if (patch.proxyStatus) mockState.proxyStatus = { ...mockState.proxyStatus, ...patch.proxyStatus };
  if (patch.proxyLogs) mockState.proxyLogs = structuredClone(patch.proxyLogs);
  if (patch.logDetails) mockState.logDetails = structuredClone(patch.logDetails);
  if (patch.activeRelayModels) mockState.activeRelayModels = structuredClone(patch.activeRelayModels);
  if (typeof patch.activeRouteName === "string") mockState.activeRouteName = patch.activeRouteName;
  if (patch.probeProtocols) mockState.probeProtocols = structuredClone(patch.probeProtocols);
  if (typeof patch.defaultPrompt === "string") mockState.defaultPrompt = patch.defaultPrompt;
}

function cleanup() {
  rtlCleanup();
  for (const host of fixtureHosts) {
    host.remove();
  }
  fixtureHosts.clear();
  closeActiveMenu = null;
}

window.__TAURI__ = { core: { invoke } };
window.manager = {
  loads,
  writes,
  unexpected,
  dangerSoftClicks: 0,
  cleanup,
  screen,
  fireEvent,
  openMenu,
  closeMenu,
  openCalendar,
  openModal,
  mountButtonVariantsPreview,
  setMockData,
  registerFloatingOverlayDismiss,
  dismissFloatingOverlays,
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
  async load(revision, settings = {}, extra = {}) {
    await act(async () =>
      loads.at(-1).resolve({
        status: "ok",
        message: "",
        revision,
        settingsPath: "C:/elves/settings.json",
        codexHome: "C:/Users/demo/.codex",
        proxyPort: 45221,
        layeredCompactionDefaultPrompt: mockState.defaultPrompt,
        settings: { ...defaultSettings, ...settings },
        ...extra,
      }),
    );
  },
  async reply(index, revision, status = "completed") {
    const write = writes[index];
    await act(async () =>
      write.resolve({
        revision,
        status,
        settings: write.args.settings,
        settingsPath: "C:/elves/settings.json",
        codexHome: "C:/Users/demo/.codex",
        proxyPort: 45221,
        layeredCompactionDefaultPrompt: mockState.defaultPrompt,
        message: status === "failed" ? "代理同步失败" : "已保存",
      }),
    );
  },
};
render(<App />, { container: document.getElementById("app") });
