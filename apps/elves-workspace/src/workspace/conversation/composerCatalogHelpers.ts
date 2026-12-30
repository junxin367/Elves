import type { AuthControllerState } from "../runtime/authController";
import { type SkillCatalogEntry, resolveSkillCatalogCacheKey, resolveWorkspaceSkillsLoadParams } from "../runtime/composerCatalogController";
import type { ComposerController, ModelCatalogSnapshot } from "../runtime/composerController";
import type { ComposerModelCatalogMeta, FastModeControllerDeps } from "../useWorkspaceRootAux";
import { readNonEmptyString } from "../workspaceViewProjectors";
import type { SlashAutocompleteItem } from "./composerAutocompleteModel";
import type { ComposerModelCapability, ConversationBackend } from "./index";

export const EMPTY_SLASH_AUTOCOMPLETE_ITEMS: readonly SlashAutocompleteItem[] = Object.freeze([]);

export interface SkillCatalogUiState {
  readonly scopeKey: string;
  readonly items: readonly SlashAutocompleteItem[];
  readonly loading: boolean;
  readonly errorMessage: string;
}

export interface InstanceModelCatalogEntry {
  readonly instanceId: string;
  readonly snap: ModelCatalogSnapshot | null;
  readonly error: string;
}

export function mapSkillCatalogEntriesToSlashItems(skills: readonly SkillCatalogEntry[], fallbackBackend: ConversationBackend): SlashAutocompleteItem[] {
  return skills
    .filter(skill => typeof skill?.name === "string" && skill.name.trim().length > 0 && typeof skill?.path === "string" && skill.path.trim().length > 0)
    .map(skill => ({
      id: `skill:${skill.name}:${skill.path}`,
      kind: "skill",
      name: skill.name,
      displayName: typeof skill.displayName === "string" && skill.displayName.trim() ? skill.displayName.trim() : undefined,
      description: typeof skill.description === "string" ? skill.description : "",
      argumentHint: typeof skill.argumentHint === "string" && skill.argumentHint.trim() ? skill.argumentHint.trim() : undefined,
      path: skill.path,
      backend: skill.backend === "codex" || skill.backend === "claude" || skill.backend === "antigravity" ? skill.backend : fallbackBackend,
    }));
}

export function buildComposerModelCatalogMeta(
  snap: Pick<ModelCatalogSnapshot, "models" | "loadedAt" | "fastModeAvailability" | "fastModelAliases" | "fastModeOwner"> | null,
  fallbackModels: readonly ComposerModelCapability[],
  error: string,
): ComposerModelCatalogMeta {
  return {
    models: snap && snap.models.length > 0 ? snap.models : fallbackModels,
    loadedAt: snap?.loadedAt ?? 0,
    ready: Boolean(snap && snap.loadedAt > 0),
    fastModeAvailability: snap?.fastModeAvailability ?? null,
    fastModelAliases: snap?.fastModelAliases ?? null,
    ...(snap?.fastModeOwner ? { fastModeOwner: snap.fastModeOwner } : {}),
    error,
  };
}

export function makeSkillCatalogUiState(
  scopeKey: string,
  items: readonly SlashAutocompleteItem[] = EMPTY_SLASH_AUTOCOMPLETE_ITEMS,
  loading = false,
  errorMessage = "",
): SkillCatalogUiState {
  return { scopeKey, items, loading, errorMessage };
}

export function peekMappedSkillCatalogItems(
  composer: ComposerController | null | undefined,
  primaryKey: string,
  fallbackKey: string,
  backend: ConversationBackend,
): readonly SlashAutocompleteItem[] | null {
  const peek = composer?.catalog?.peekCachedSkillCatalog;
  const cached = peek?.(primaryKey) ?? (fallbackKey !== primaryKey ? peek?.(fallbackKey) : null) ?? null;
  return cached ? mapSkillCatalogEntriesToSlashItems(cached.skills ?? [], backend) : null;
}

export function subscribeSkillCatalogScopeUpdates(
  composer: ComposerController | null | undefined,
  primaryKey: string,
  fallbackKey: string,
  getBackend: () => ConversationBackend,
  onInvalidate: () => void,
  onSnapshot?: (state: SkillCatalogUiState) => void,
): (() => void) | undefined {
  const subscribe = composer?.catalog?.subscribeSkillCatalog;
  if (typeof subscribe !== "function") return undefined;
  return subscribe(event => {
    if (event.scopeKey === "__invalidated__") {
      onInvalidate();
    } else if (onSnapshot && (event.scopeKey === primaryKey || event.scopeKey === fallbackKey)) {
      onSnapshot(makeSkillCatalogUiState(primaryKey, mapSkillCatalogEntriesToSlashItems(event.snapshot.skills ?? [], getBackend())));
    }
  });
}

export function peekInstanceModelCatalog(
  composer: ComposerController | null | undefined,
  instanceId: string,
  backend: ConversationBackend,
  enabled: boolean,
): InstanceModelCatalogEntry {
  return {
    instanceId,
    snap: enabled ? (composer?.catalog?.peekCachedModels?.(instanceId, backend, { notifyHydrated: false }) ?? null) : null,
    error: enabled ? (composer?.getModelLoadError?.(instanceId) ?? "") : "",
  };
}

export function subscribeInstanceModelCatalog(composer: ComposerController | null | undefined, targetId: string, onBump: () => void): () => void {
  const bump = (changedId?: string | null) => {
    if (!changedId || changedId === targetId) onBump();
  };
  const u1 = composer?.subscribeModelCatalog?.(bump);
  const u2 = composer?.catalog?.subscribeModelHydrated?.(ev => bump(ev.instanceId));
  return () => {
    u1?.();
    u2?.();
  };
}

export function runInstanceFastCatalogLoad(params: {
  readonly composer: ComposerController | null | undefined;
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly threadId: string;
  readonly visible: boolean;
  readonly connected: boolean;
  readonly fastSupported: boolean;
  readonly setCatalogState: (next: InstanceModelCatalogEntry | ((prev: InstanceModelCatalogEntry) => InstanceModelCatalogEntry)) => void;
}): (() => void) | undefined {
  const { composer, backend, instanceId, threadId, visible, connected, fastSupported, setCatalogState } = params;
  if (!fastSupported || !instanceId || !threadId) return undefined;
  const entry = peekInstanceModelCatalog(composer, instanceId, backend, true);
  setCatalogState(entry);
  const availPending = (entry.snap?.fastModeAvailability as { readonly available?: unknown } | null | undefined)?.available === null;
  if (!visible || !connected || (entry.snap && !availPending) || typeof composer?.loadModels !== "function") return undefined;
  let cancelled = false;
  void composer
    .loadModels({ backend, instanceId, threadId, background: true })
    .then(snap => {
      if (!cancelled) setCatalogState({ instanceId, snap, error: "" });
    })
    .catch(error => {
      if (!cancelled) {
        setCatalogState(prev => ({
          instanceId,
          snap: prev.instanceId === instanceId ? prev.snap : null,
          error: error instanceof Error && error.message ? error.message : (composer?.getModelLoadError?.(instanceId) ?? ""),
        }));
      }
    });
  return () => {
    cancelled = true;
  };
}

export function formatSkillCatalogLoadError(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "读取 Skill 列表失败";
}

export function isFastModeCapabilitiesEnabled(backend: ConversationBackend, capabilities: AuthControllerState["capabilities"]): boolean {
  return backend === "codex" && capabilities.fastMode === true && capabilities.serviceFastMode === true;
}

export function buildFastModeControllerDeps(params: {
  readonly getContext: FastModeControllerDeps["getContext"];
  readonly getComposer: () => ComposerController;
  readonly onPersistDraftFast?: (enabled: boolean) => void;
  readonly onApplyThreadFast: (threadId: string, enabled: boolean) => void;
  readonly onReloadThread: (threadId: string) => Promise<unknown>;
  readonly onWritingChange: () => void;
  readonly showNotice: (message: string, isError?: boolean) => void;
}): FastModeControllerDeps {
  return {
    getContext: params.getContext,
    setFastMode: (tid, enabled, extra) => params.getComposer().setFastMode(tid, enabled, extra),
    onPersistDraftFast: params.onPersistDraftFast ?? (() => {}),
    onApplyThreadFast: params.onApplyThreadFast,
    onReloadModels: async forceReload => {
      const cur = params.getContext();
      await params.getComposer()?.loadModels?.({
        backend: cur.backend,
        instanceId: cur.instanceId,
        threadId: cur.creating ? undefined : (cur.threadId ?? undefined),
        forceReload,
      });
    },
    onReloadThread: params.onReloadThread,
    onWritingChange: params.onWritingChange,
    showNotice: params.showNotice,
  };
}

export interface SideSkillsCatalogParams {
  readonly composer: ComposerController;
  readonly authenticated: boolean;
  readonly authScope: string;
  readonly capabilities: AuthControllerState["capabilities"];
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly threadId: string;
  readonly cwd?: string;
  readonly visible: boolean;
  readonly paneOnline: boolean;
  readonly isReadOnly: boolean;
  readonly isEphemeral: boolean;
  readonly isClosed: boolean;
  readonly sideExpiredMode: "expired" | "idle_released" | null;
  readonly missing: boolean;
  readonly missingChecking: boolean;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
}

export function resolveSideSkillsScope(params: SideSkillsCatalogParams) {
  const effectiveCwd = readNonEmptyString(params.cwd) ?? readNonEmptyString(params.rawThread?.cwd) ?? "";
  const primaryKey = resolveSkillCatalogCacheKey({
    backend: params.backend,
    instanceId: params.instanceId,
    threadId: params.threadId,
    cwd: effectiveCwd || undefined,
  });
  const fallbackKey = effectiveCwd
    ? resolveSkillCatalogCacheKey({ backend: params.backend, instanceId: params.instanceId, threadId: params.threadId })
    : primaryKey;
  const blocked = !params.authenticated || !params.threadId || params.missing || params.missingChecking || params.isClosed || Boolean(params.sideExpiredMode);
  const raw = params.rawThread;
  const syncKey = JSON.stringify([
    blocked,
    primaryKey,
    fallbackKey,
    params.authScope,
    params.visible,
    params.isReadOnly,
    params.paneOnline,
    params.capabilities.claudeSessions,
    params.capabilities.antigravitySessions,
    params.isEphemeral,
    readNonEmptyString(raw?.id),
    readNonEmptyString(raw?.instanceId),
    readNonEmptyString(raw?.viewKind),
    raw?.ephemeral,
    raw?.sideThreadClosed === true,
    raw?.sideThreadExpired === true,
    raw?.sideIdleReleased === true,
  ]);
  return { effectiveCwd, primaryKey, fallbackKey, blocked, syncKey };
}

export function buildSkillThreadMeta(rawThread: Readonly<Record<string, unknown>> | null | undefined, fallbackEphemeral?: boolean) {
  if (!rawThread) return null;
  const id = readNonEmptyString(rawThread.id);
  if (!id && fallbackEphemeral === undefined) return null;
  return {
    id,
    instanceId: readNonEmptyString(rawThread.instanceId),
    viewKind: readNonEmptyString(rawThread.viewKind),
    ephemeral: typeof rawThread.ephemeral === "boolean" ? rawThread.ephemeral : fallbackEphemeral,
    sideThreadClosed: rawThread.sideThreadClosed === true,
    sideThreadExpired: rawThread.sideThreadExpired === true,
    sideIdleReleased: rawThread.sideIdleReleased === true,
  };
}

export function runSideSkillsLoad(
  params: SideSkillsCatalogParams,
  scope: { readonly effectiveCwd: string; readonly primaryKey: string; readonly fallbackKey: string; readonly blocked: boolean },
  force: boolean,
  setSkillState: (updater: (prev: SkillCatalogUiState) => SkillCatalogUiState) => void,
): (() => void) | undefined {
  const { effectiveCwd, primaryKey, fallbackKey, blocked } = scope;
  if (blocked) {
    setSkillState(prev =>
      prev.scopeKey === primaryKey && prev.items.length === 0 && !prev.loading && !prev.errorMessage ? prev : makeSkillCatalogUiState(primaryKey),
    );
    return undefined;
  }
  const cachedItems = peekMappedSkillCatalogItems(params.composer, primaryKey, fallbackKey, params.backend);
  setSkillState(prev =>
    cachedItems ? makeSkillCatalogUiState(primaryKey, cachedItems) : prev.scopeKey === primaryKey ? prev : makeSkillCatalogUiState(primaryKey),
  );
  const loadSkillsFn = params.composer?.loadSkills;
  if (!params.visible || params.isReadOnly || typeof loadSkillsFn !== "function") return undefined;
  const baseTarget = resolveWorkspaceSkillsLoadParams({
    authenticated: params.authenticated,
    creating: false,
    selectedThreadId: params.threadId,
    selectedProjectId: null,
    activeBackend: params.backend,
    activeInstanceId: params.instanceId,
    capabilities: { claudeSessions: params.capabilities.claudeSessions, antigravitySessions: params.capabilities.antigravitySessions },
    threadMissing: params.missing,
    threadMissingChecking: params.missingChecking,
    threadMeta: buildSkillThreadMeta(params.rawThread, params.isEphemeral),
  });
  if (!baseTarget) return undefined;
  let cancelled = false;
  if (!cachedItems) {
    setSkillState(prev =>
      prev.scopeKey === primaryKey && prev.items.length > 0
        ? { ...prev, loading: false, errorMessage: "" }
        : makeSkillCatalogUiState(primaryKey, EMPTY_SLASH_AUTOCOMPLETE_ITEMS, true),
    );
  }
  void loadSkillsFn({
    ...baseTarget,
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    paneScope: true,
    ...(force ? { forceReload: true, background: false } : { background: true }),
  })
    .then(snap => {
      if (!cancelled) setSkillState(() => makeSkillCatalogUiState(primaryKey, mapSkillCatalogEntriesToSlashItems(snap.skills ?? [], baseTarget.backend)));
    })
    .catch(error => {
      if (cancelled) return;
      const msg = formatSkillCatalogLoadError(error);
      setSkillState(prev =>
        prev.scopeKey === primaryKey && prev.items.length > 0
          ? { ...prev, loading: false, errorMessage: "" }
          : makeSkillCatalogUiState(primaryKey, EMPTY_SLASH_AUTOCOMPLETE_ITEMS, false, msg),
      );
    });
  return () => {
    cancelled = true;
  };
}
