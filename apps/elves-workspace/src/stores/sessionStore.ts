import { create } from "zustand";
import { coreStateStore, getBusy, getConnected, getSidebar, getStopping, getTransportConnected, session } from "../protocol/core/state";

export interface SidebarThreadSummary {
  id: string;
  nativeId?: string;
  title?: string;
  cwd?: string;
  backend?: string;
  instanceId?: string;
  wslDistribution?: string;
  updatedAt?: number;
  updatedAtMs?: number;
  status?: unknown;
  externalWriter?: boolean | null;
  hasUnreadTurn?: boolean | null;
  unread?: boolean;
  pinned?: boolean;
  archived?: boolean;
}

export interface SidebarProjectGroup {
  id?: string;
  instanceId?: string;
  projectInstanceIds?: readonly string[];
  pinned?: boolean;
  name?: string;
  path?: string;
  cwd?: string;
  roots?: readonly string[];
  synthetic?: boolean;
  threads?: ReadonlyArray<SidebarThreadSummary>;
}

export interface SidebarState {
  projects?: ReadonlyArray<SidebarProjectGroup>;
  removedProjectIds?: readonly string[];
  threads?: ReadonlyArray<SidebarThreadSummary>;
  pinned?: ReadonlyArray<SidebarThreadSummary>;
  nextCursor?: string | null;
  hasMore?: boolean;
}

export interface WorkspaceInstanceSummary {
  id: string;
  backend?: string;
  name?: string;
  label?: string;
  enabled?: boolean;
  connected?: boolean;
  wslDistribution?: string;
  connectionMode?: "api" | "account";
  [key: string]: unknown;
}

export interface CoreStateSnapshot {
  connected?: boolean;
  transportConnected?: boolean | null;
  connecting?: boolean;
  busy?: boolean;
  stopping?: boolean;
  readOnly?: boolean;
  activeRoute?: string;
  deviceId?: string;
  selectedThreadId?: string | null;
  sidebar?: SidebarState | null;
  instances?: ReadonlyArray<WorkspaceInstanceSummary>;
  instancesLoaded?: boolean;
  serverVersion?: string;
  appVersion?: string;
}

export interface SessionStoreState {
  connected: boolean;
  transportConnected: boolean | null;
  connecting: boolean;
  busy: boolean;
  stopping: boolean;
  readOnly: boolean;
  activeRoute: string;
  deviceId: string;
  selectedThreadId: string | null;
  sidebar: SidebarState | null;
  instances: ReadonlyArray<WorkspaceInstanceSummary>;
  instancesLoaded: boolean;
  serverVersion: string;
  appVersion: string;
  revision: number;
  syncFromCoreState: (snapshot: CoreStateSnapshot | null | undefined) => void;
  reset: () => void;
}

const initialSessionData = {
  connected: false,
  transportConnected: null as boolean | null,
  connecting: false,
  busy: false,
  stopping: false,
  readOnly: false,
  activeRoute: "sessions",
  deviceId: "",
  selectedThreadId: null as string | null,
  sidebar: null as SidebarState | null,
  instances: [] as ReadonlyArray<WorkspaceInstanceSummary>,
  instancesLoaded: false,
  serverVersion: "",
  appVersion: "",
};

/**
 * 工作区运行态单源镜像 Store：
 * 由 Vanilla 宿主桥（core/state.js）单向同步，供全部 React Islands 细粒度订阅消费。
 */
export const useSessionStore = create<SessionStoreState>()((set, get) => ({
  ...initialSessionData,
  revision: 0,
  syncFromCoreState: snapshot => {
    if (!snapshot || typeof snapshot !== "object") return;
    const current = get();
    const patch: Partial<SessionStoreState> = {};
    let changed = false;

    const assign = <K extends keyof typeof initialSessionData>(key: K, nextValue: (typeof initialSessionData)[K]) => {
      if (!Object.is(current[key], nextValue)) {
        patch[key] = nextValue;
        changed = true;
      }
    };

    if (typeof snapshot.connected === "boolean") assign("connected", snapshot.connected);
    if (snapshot.transportConnected !== undefined) {
      assign("transportConnected", snapshot.transportConnected === null ? null : Boolean(snapshot.transportConnected));
    }
    if (typeof snapshot.connecting === "boolean") assign("connecting", snapshot.connecting);
    if (typeof snapshot.busy === "boolean") assign("busy", snapshot.busy);
    if (typeof snapshot.stopping === "boolean") assign("stopping", snapshot.stopping);
    if (typeof snapshot.readOnly === "boolean") assign("readOnly", snapshot.readOnly);
    if (typeof snapshot.activeRoute === "string") {
      const normalizedRoute = snapshot.activeRoute.trim() || "sessions";
      assign("activeRoute", normalizedRoute);
    }
    if (typeof snapshot.deviceId === "string") assign("deviceId", snapshot.deviceId);
    if (snapshot.selectedThreadId !== undefined) {
      assign("selectedThreadId", snapshot.selectedThreadId ?? null);
    }
    if (snapshot.sidebar !== undefined) {
      assign("sidebar", snapshot.sidebar ?? null);
    }
    if (Array.isArray(snapshot.instances)) {
      assign("instances", snapshot.instances);
    }
    if (typeof snapshot.instancesLoaded === "boolean") {
      assign("instancesLoaded", snapshot.instancesLoaded);
    }
    if (typeof snapshot.serverVersion === "string") assign("serverVersion", snapshot.serverVersion);
    if (typeof snapshot.appVersion === "string") assign("appVersion", snapshot.appVersion);

    if (changed) {
      patch.revision = current.revision + 1;
      set(patch);
    }
  },
  reset: () => {
    set(state => ({
      ...initialSessionData,
      revision: state.revision + 1,
    }));
  },
}));

/**
 * 订阅原样迁移的 `protocol/core/state.ts::coreStateStore`，将其状态变化单向投影到 `useSessionStore`。
 * 返回取消订阅函数。
 */
export function bindCoreStateToSessionStore(): () => void {
  const project = () => {
    const currentSession = session;
    useSessionStore.getState().syncFromCoreState({
      connected: Boolean(getConnected()),
      transportConnected: getTransportConnected() ?? null,
      busy: Boolean(getBusy()),
      stopping: Boolean(getStopping()),
      readOnly: Boolean(currentSession?.readOnly),
      deviceId: typeof currentSession?.device?.id === "string" ? currentSession.device.id : "",
      sidebar: (getSidebar() as SidebarState | null) ?? null,
      ...(Array.isArray(currentSession?.instances) ? { instances: currentSession.instances as ReadonlyArray<WorkspaceInstanceSummary> } : {}),
    });
  };
  project();
  return coreStateStore.subscribe(project);
}
