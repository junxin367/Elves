import "../styles/workspace-app.css";
import { registerOverlayObserver, setClipboardImageConverter } from "@elves/ui";
import { convertImage } from "../workers/image/convertImage";
import { installWorkerLifecycle, workerRuntime } from "../workers/runtime/workerRuntime";
import * as workspaceEngines from "../engines/index";
import { installThemeObserver, workspaceStores } from "../stores/index";
import { createProseMirrorPromptEditor } from "../workspace/conversation/prosemirrorPromptBridge";
import { getRegisteredIslandIds, mountFilePreviewStandalone, mountIsland, mountWorkspaceRoot, registerIsland } from "./registry";

// 将 @elves/ui 全部浮层（Dialog / Select / DateTimePicker / PopoverMenu / ContextMenu / MobileScreen）
// 统一桥接到 Zustand overlayStore，避免与宿主 Esc / Android 返回键 / 页面内 Esc 快捷键发生冲突。
registerOverlayObserver({
  onOpen(id, dismiss, meta) {
    const pushEntry = () => {
      workspaceStores.overlay.getState().openOverlay({
        id,
        kind: meta?.kind ?? "popover",
        containsNode: meta?.containsNode,
        close(reason) {
          const accepted = dismiss(reason);
          // 若浮层拒绝本次关闭（例如危险弹窗忽略 outside、确认提交中锁定、右键菜单先收起二级子菜单），保留其栈内登记防止后续 Esc 穿透。
          if (accepted === false) {
            pushEntry();
          }
        },
      });
    };
    pushEntry();
  },
  onClose(id) {
    workspaceStores.overlay.getState().closeOverlay(id);
  },
});

// 在浏览器宿主导入工作区 Islands 入口时自动启动文档级主题与交互模态观察器
if (typeof document !== "undefined" && typeof window !== "undefined") {
  installWorkerLifecycle();
  setClipboardImageConverter(convertImage, () => workerRuntime.signal);
  installThemeObserver();
}

export {
  createProseMirrorPromptEditor,
  getRegisteredIslandIds,
  mountFilePreviewStandalone,
  mountIsland,
  mountWorkspaceRoot,
  registerIsland,
  workspaceEngines,
  workspaceStores,
};
export type { IslandComponent, MountedIslandHandle } from "./registry";
export type { FilePreviewStandaloneAppProps, StandalonePreviewTarget } from "../workspace/FilePreviewStandaloneApp";
export type { WorkspaceHostDeps } from "../workspace/runtime/useWorkspaceRuntime";
export type { WorkspaceRootAppProps } from "../workspace/WorkspaceRootApp";
export type {
  CoreStateSnapshot,
  ExternalDismissHandler,
  InputModality,
  OverlayStoreState,
  ReactOverlayEntry,
  ReactOverlayKind,
  ResolvedTheme,
  SessionStoreState,
  SidebarProjectGroup,
  SidebarState,
  SidebarThreadSummary,
  ThemePreference,
  ThemeSnapshot,
  ThemeStoreState,
  WorkspaceInstanceSummary,
} from "../stores/index";
