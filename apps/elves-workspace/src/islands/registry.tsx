import { SkeletonLine, ToastProvider, ToastViewport, TooltipProvider } from "@elves/ui";
import { type ComponentType, type ReactNode, Suspense, lazy } from "react";
import { type Root, createRoot } from "react-dom/client";
import { workspaceStores } from "../stores/index";
import type { FilePreviewStandaloneAppProps } from "../workspace/FilePreviewStandaloneApp";
import type { WorkspaceHostDeps } from "../workspace/runtime/useWorkspaceRuntime";
import { createDeferredLazyComponent } from "../workspace/lazyModuleLoader";
import { WorkspaceErrorBoundary } from "../workspace/WorkspaceErrorBoundary";
import type { WorkspaceRootAppProps } from "../workspace/WorkspaceRootApp";

function PageIslandFallback() {
  return (
    <div aria-busy="true" className="mx-auto flex w-full max-w-[1000px] flex-col gap-3 px-6 py-8" data-slot="island-page-skeleton">
      <SkeletonLine className="w-[34%]" variant="h2" />
      <SkeletonLine className="w-[82%]" />
      <SkeletonLine className="w-[64%]" variant="sub" />
    </div>
  );
}

// 按 6072e9be6 恢复（LP-0408）：旧位置 assets/harness/core/lazy-page.js:130-228；
// 二级功能页（远程会话页、设置页）经 createDeferredLazyComponent 加载，具备 3 次重试上限与错误恢复 UI。
const LazyRemoteAccessPage = createDeferredLazyComponent({
  cacheKey: "remote-access",
  loadModule: () => import("../pages/remote-access/index"),
  pickComponent: mod => mod.RemoteAccessPage,
  loadingFallback: <PageIslandFallback />,
});
const LazySettingsPage = createDeferredLazyComponent({
  cacheKey: "settings",
  loadModule: () => import("../pages/settings/index"),
  pickComponent: mod => mod.SettingsPage,
  loadingFallback: <PageIslandFallback />,
});
const LazySmokeProbeIsland = lazy(() => import("./SmokeProbeIsland").then(mod => ({ default: mod.SmokeProbeIsland })));
const LazyMarkdownView = lazy(() => import("../engines/markdown/index").then(mod => ({ default: mod.MarkdownView })));
const LazyVirtualizedDiffView = lazy(() => import("../engines/diff/index").then(mod => ({ default: mod.VirtualizedDiffView })));
const LazyWorkspaceSidebar = lazy(() => import("../workspace/shell/index").then(mod => ({ default: mod.WorkspaceSidebar })));
const LazyConversationPane = lazy(() => import("../workspace/conversation/index").then(mod => ({ default: mod.ConversationPane })));
const LazyWorkspaceReader = lazy(() => import("../workspace/reader/index").then(mod => ({ default: mod.WorkspaceReader })));
const LazyWorkspaceApp = lazy(() => import("../workspace/WorkspaceApp").then(mod => ({ default: mod.WorkspaceApp })));
const LazyWorkspaceRootApp = lazy(() => import("../workspace/WorkspaceRootApp").then(mod => ({ default: mod.WorkspaceRootApp })));
const LazyFilePreviewStandaloneApp = lazy(() => import("../workspace/FilePreviewStandaloneApp").then(mod => ({ default: mod.FilePreviewStandaloneApp })));

export type IslandComponent<P = Record<string, unknown>> = ComponentType<P>;

export interface MountedIslandHandle<P = Record<string, unknown>> {
  update: (nextProps: P) => void;
  unmount: () => void;
}

interface ActiveMountRecord {
  id: string;
  root: Root;
  unmount: () => void;
}

const islandRegistry = new Map<string, IslandComponent>();
const activeContainerMounts = new WeakMap<Element, ActiveMountRecord>();

const SHARED_TOAST_ROOT_ID = "elves-workspace-toast-root";
let sharedToastRoot: Root | null = null;
let sharedToastContainer: HTMLElement | null = null;

/**
 * 跨全部 React Island 与根应用共享单一常驻 ToastViewport 容器（#elves-workspace-toast-root）：
 * 1. 防止同时挂载多个 Island 时弹出重影 Toast；
 * 2. 切换页面或卸载 Island 时活跃 Toast 继续平稳展示并自然退场，不会中途闪灭。
 */
function ensureSharedToastViewport(): void {
  if (typeof document === "undefined" || !document.body) return;
  if (sharedToastRoot && sharedToastContainer?.isConnected) return;
  if (sharedToastRoot) {
    try {
      sharedToastRoot.unmount();
    } catch {
      // 忽略已脱离文档的旧 Root 清理异常
    }
    sharedToastRoot = null;
  }
  let container = document.getElementById(SHARED_TOAST_ROOT_ID);
  if (!container) {
    container = document.createElement("div");
    container.id = SHARED_TOAST_ROOT_ID;
    document.body.appendChild(container);
  }
  sharedToastContainer = container;
  sharedToastRoot = createRoot(container);
  sharedToastRoot.render(<ToastViewport portal={false} />);
}

/**
 * 注册可由 Vanilla 宿主按需挂载的 React Island 组件。
 */
export function registerIsland<P extends object = Record<string, unknown>>(id: string, Component: IslandComponent<P>): void {
  const normalizedId = id.trim();
  if (!normalizedId) {
    throw new Error("registerIsland 需要非空的 Island ID。");
  }
  islandRegistry.set(normalizedId, Component as unknown as IslandComponent);
}

/**
 * 返回所有已注册的 Island ID 列表。
 */
export function getRegisteredIslandIds(): string[] {
  return [...islandRegistry.keys()];
}

/**
 * 生产工作区根应用 lazy chunk 下载期的极简 Suspense 占位：
 * 复用 boot.css 的常驻无底板蝶翼 SVG Logo（非圆形）、Elves 标题与 24px/92px 预留槽位，
 * 避免切掉 index.html 首帧 Logo 闪现左上角骨架屏；不静态引入 LoginScreen 以保持入口 chunk 轻量。
 */
function WorkspaceBootFallback() {
  return (
    <main className="initial-loading boot-splash" role="status" aria-live="polite" data-slot="elves-boot-suspense">
      <div className="boot-splash-anchor">
        <div className="boot-splash-logo" aria-hidden="true">
          <img className="boot-logo boot-logo--light" src="/icons/elves-logo-light.svg" alt="" width={72} height={72} />
          <img className="boot-logo boot-logo--dark" src="/icons/elves-logo.svg" alt="" width={72} height={72} />
        </div>
        <h1 className="boot-splash-title">Elves</h1>
        <div className="boot-splash-desc">
          <p className="boot-splash-status" />
        </div>
        <div className="boot-splash-aux" />
      </div>
    </main>
  );
}

/**
 * 将已注册的 React Island 挂载到指定 DOM 容器中，使用 React 19 createRoot + TooltipProvider。
 * 若同一容器上已有未卸载的 Island，自动先卸载旧 Root 防止重复挂载警告与内存泄漏。
 */
export function mountIsland<P extends object = Record<string, unknown>>(
  container: Element,
  id: string,
  props?: P,
  options?: { readonly fallback?: ReactNode },
): MountedIslandHandle<P> {
  if (!container) {
    throw new Error(`mountIsland("${id}") 缺少有效的挂载容器节点。`);
  }

  const Component = islandRegistry.get(id);
  if (!Component) {
    const known = getRegisteredIslandIds().join(", ") || "(无)";
    throw new Error(`未找到已注册的 Island "${id}"，当前可用：${known}`);
  }

  const existing = activeContainerMounts.get(container);
  if (existing) {
    existing.unmount();
  }

  ensureSharedToastViewport();

  const root = createRoot(container);
  let disposed = false;
  const fallback = options?.fallback ?? <PageIslandFallback />;

  const renderWithProps = (currentProps: P | undefined) => {
    if (disposed) return;
    const handleReloadPage =
      typeof location !== "undefined" && typeof location.reload === "function"
        ? () => {
            location.reload();
          }
        : undefined;
    root.render(
      <ToastProvider renderViewport={false}>
        <TooltipProvider delay={300}>
          <WorkspaceErrorBoundary
            resetKey={id}
            scopeLabel={`island:${id}`}
            title="页面渲染异常"
            description="工作区遇到未预期的渲染错误。可点击重新加载或刷新页面恢复。"
            fullPage
            onReloadPage={handleReloadPage}
          >
            <Suspense fallback={fallback}>
              <Component {...((currentProps ?? {}) as Record<string, unknown>)} />
            </Suspense>
          </WorkspaceErrorBoundary>
        </TooltipProvider>
      </ToastProvider>,
    );
  };

  const unmount = () => {
    if (disposed) return;
    disposed = true;
    const active = activeContainerMounts.get(container);
    if (active && active.root === root) {
      activeContainerMounts.delete(container);
    }
    root.unmount();
  };

  activeContainerMounts.set(container, { id, root, unmount });
  renderWithProps(props);

  return {
    update: nextProps => {
      renderWithProps(nextProps);
    },
    unmount,
  };
}

/**
 * 挂载全功能生产工作区根应用（接管 index.html + app.js）：
 * 同步返回 { update, unmount }，复用全局唯一 #elves-workspace-toast-root 与 TooltipProvider(delay=300)。
 */
export function mountWorkspaceRoot(container: Element, hostDeps?: WorkspaceHostDeps): MountedIslandHandle<WorkspaceHostDeps> {
  const handle = mountIsland<WorkspaceRootAppProps>(container, "workspace-root", { hostDeps }, { fallback: <WorkspaceBootFallback /> });
  return {
    update: nextHostDeps => handle.update({ hostDeps: nextHostDeps }),
    unmount: () => handle.unmount(),
  };
}

/**
 * 挂载独立桌面文件/变更预览根应用（接管 file-preview.html）：
 * 同步返回 { update, unmount }，复用全局唯一 #elves-workspace-toast-root 与 TooltipProvider(delay=300)。
 */
export function mountFilePreviewStandalone(container: Element, hostDeps?: WorkspaceHostDeps): MountedIslandHandle<WorkspaceHostDeps> {
  const handle = mountIsland<FilePreviewStandaloneAppProps>(container, "file-preview-standalone", { hostDeps });
  return {
    update: nextHostDeps => handle.update({ hostDeps: nextHostDeps }),
    unmount: () => handle.unmount(),
  };
}

// 默认注册 Phase 0 冒烟验证、Phase 1 专业渲染引擎、Phase 3 懒加载功能页、Phase 4 核心工作区与全功能根应用
registerIsland("smoke-probe", LazySmokeProbeIsland);
registerIsland("markdown-view", LazyMarkdownView);
registerIsland("diff-view", LazyVirtualizedDiffView);
registerIsland("remote-access-page", LazyRemoteAccessPage);
registerIsland("settings-page", LazySettingsPage);
registerIsland("workspace-sidebar", LazyWorkspaceSidebar);
registerIsland("conversation-pane", LazyConversationPane);
registerIsland("workspace-reader", LazyWorkspaceReader);
registerIsland("workspace-app", LazyWorkspaceApp);
registerIsland("workspace-root", LazyWorkspaceRootApp);
registerIsland("file-preview-standalone", LazyFilePreviewStandaloneApp);

export { workspaceStores };
