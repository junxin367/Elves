import { Badge, Button, PopoverMenu, type PopoverMenuItem, Tooltip } from "@elves/ui";
import { useEffect, useState } from "react";
import { useOverlayStore, useSessionStore, useThemeStore } from "../stores/index";

export interface SmokeProbeIslandProps {
  title?: string;
  probeTag?: string;
}

const SMOKE_OVERLAY_ID = "island-smoke-probe-menu";

const BASE_MENU_ITEMS: ReadonlyArray<Omit<PopoverMenuItem, "selected">> = [
  { id: "model-opus", label: "Claude Opus", description: "深度推理与复杂架构分析", group: "推荐模型", shortcut: "⌘1", keywords: ["claude", "opus"] },
  { id: "model-sonnet", label: "Claude Sonnet", description: "均衡编码与日常协作", group: "推荐模型", shortcut: "⌘2", keywords: ["claude", "sonnet"] },
  { id: "model-haiku", label: "Claude Haiku", group: "推荐模型", keywords: ["claude", "haiku", "fast"] },
  { id: "model-codex-5", label: "Codex GPT-5", description: "代码编辑与终端任务执行", group: "Codex 实例", keywords: ["codex", "gpt"] },
  { id: "model-codex-mini", label: "Codex Mini", description: "低延迟快速补全", group: "Codex 实例", keywords: ["codex", "mini"] },
  { id: "model-agy-pro", label: "Antigravity Pro", description: "多工具协同与长上下文", group: "Antigravity 实例", keywords: ["agy", "pro"] },
  { id: "model-agy-flash", label: "Antigravity Flash", group: "Antigravity 实例", keywords: ["agy", "flash"] },
  { id: "action-compact", label: "上下文压缩", description: "清理冗余轮次保留核心摘要", group: "会话操作", keywords: ["compact", "context"] },
  { id: "action-export", label: "导出会话诊断", description: "保存脱敏快照用于排查", group: "会话操作", keywords: ["export", "debug"] },
  { id: "action-reset", label: "重置当前状态", danger: true, group: "会话操作", keywords: ["reset", "danger"] },
];

/**
 * Phase 0 端到端冒烟验证 Island：
 * 验证 @elves/ui 原语、Tailwind v4 令牌联动、Base UI 浮层动效与自动搜索门槛、
 * CSP 零内联脚本/样式约束，以及 themeStore / sessionStore / overlayStore 实时同步。
 */
export function SmokeProbeIsland({ title = "Elves Workspace Island Smoke Probe", probeTag = "phase-0" }: SmokeProbeIslandProps) {
  const [loading, setLoading] = useState(false);
  const [clickCount, setClickCount] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [selectedItemId, setSelectedItemId] = useState<string>("model-sonnet");

  const resolvedTheme = useThemeStore(state => state.resolvedTheme);
  const themePreference = useThemeStore(state => state.themePreference);
  const inputModality = useThemeStore(state => state.inputModality);
  const reducedMotion = useThemeStore(state => state.reducedMotion);
  const themeRevision = useThemeStore(state => state.revision);

  const connected = useSessionStore(state => state.connected);
  const transportConnected = useSessionStore(state => state.transportConnected);
  const connecting = useSessionStore(state => state.connecting);
  const busy = useSessionStore(state => state.busy);
  const readOnly = useSessionStore(state => state.readOnly);
  const activeRoute = useSessionStore(state => state.activeRoute);
  const deviceId = useSessionStore(state => state.deviceId);
  const selectedThreadId = useSessionStore(state => state.selectedThreadId);
  const instanceCount = useSessionStore(state => state.instances.length);

  const openOverlayIds = useOverlayStore(state => state.openIds);

  useEffect(() => {
    const store = useOverlayStore.getState();
    if (menuOpen) {
      store.openOverlay({
        id: SMOKE_OVERLAY_ID,
        kind: "menu",
        escPriority: 20,
        close: () => setMenuOpen(false),
      });
    } else {
      store.closeOverlay(SMOKE_OVERLAY_ID);
    }
    return () => {
      useOverlayStore.getState().closeOverlay(SMOKE_OVERLAY_ID);
    };
  }, [menuOpen]);

  const menuItems: PopoverMenuItem[] = BASE_MENU_ITEMS.map(item => ({
    ...item,
    selected: item.id === selectedItemId,
  }));

  const selectedLabel = BASE_MENU_ITEMS.find(item => item.id === selectedItemId)?.label ?? selectedItemId;

  return (
    <section
      data-island="smoke-probe"
      data-testid="smoke-probe-island"
      data-probe-tag={probeTag}
      className="flex flex-col gap-3 rounded-[var(--radius-popup,12px)] border border-line bg-card p-4 text-fg"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="m-0 truncate text-[14px] font-semibold leading-[1.35] text-fg">{title}</h3>
          <Badge variant="accent" size="sm" dot>
            {probeTag}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={connected ? "success" : connecting ? "warning" : "neutral"} size="sm" dot data-testid="smoke-connection-badge">
            {connected ? "在线" : connecting ? "连接中" : "离线"}
          </Badge>
          {readOnly ? (
            <Badge variant="warning" size="sm">
              只读
            </Badge>
          ) : null}
          <Badge variant="info" size="sm" data-testid="smoke-theme-badge">
            主题: {resolvedTheme}
          </Badge>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <Tooltip content="普通主操作按钮（验证 >=300ms Tooltip 延迟）">
          <Button variant="primary" size="md" data-testid="smoke-btn-primary" onClick={() => setClickCount(count => count + 1)}>
            主按钮 ({clickCount})
          </Button>
        </Tooltip>

        <Button variant="secondary" size="md" data-testid="smoke-btn-secondary" onClick={() => setLoading(prev => !prev)}>
          {loading ? "结束加载" : "切换加载态"}
        </Button>

        <Button variant="danger" size="md" data-testid="smoke-btn-danger" onClick={() => setClickCount(0)}>
          重置计数
        </Button>

        <Button variant="primary" size="md" loading={loading} data-testid="smoke-btn-loading" onClick={() => setClickCount(count => count + 1)}>
          锁宽提交
        </Button>

        <PopoverMenu
          open={menuOpen}
          onOpenChange={setMenuOpen}
          searchMode="auto"
          searchPlaceholder="搜索 10 个示例项..."
          searchLabel="搜索冒烟菜单项"
          menuLabel="冒烟验证菜单"
          items={menuItems}
          onSelect={item => setSelectedItemId(item.id)}
          trigger={
            <Button variant="secondary" size="md" data-testid="smoke-menu-trigger">
              菜单: {selectedLabel}
            </Button>
          }
        />
      </div>

      <dl
        data-testid="smoke-store-snapshot"
        className="m-0 grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-[var(--radius-control,8px)] border border-line bg-side px-3 py-2 text-[12px] leading-[1.45] sm:grid-cols-4"
      >
        <div>
          <dt className="text-muted">Theme / Modality</dt>
          <dd className="m-0 font-mono text-fg" data-testid="smoke-theme-value">
            {themePreference}/{resolvedTheme} · {inputModality} (#{themeRevision})
          </dd>
        </div>
        <div>
          <dt className="text-muted">Reduced Motion</dt>
          <dd className="m-0 font-mono text-fg">{reducedMotion ? "reduce" : "no-preference"}</dd>
        </div>
        <div>
          <dt className="text-muted">Route / Transport</dt>
          <dd className="m-0 font-mono text-fg" data-testid="smoke-route-value">
            {activeRoute} · {transportConnected === null ? "null" : String(transportConnected)} · busy={String(busy)}
          </dd>
        </div>
        <div>
          <dt className="text-muted">Thread / Instances / Overlays</dt>
          <dd className="m-0 font-mono text-fg" data-testid="smoke-session-value">
            {selectedThreadId ?? "none"} · {instanceCount} · [{openOverlayIds.join(",")}] {deviceId ? `(${deviceId})` : ""}
          </dd>
        </div>
      </dl>
    </section>
  );
}
