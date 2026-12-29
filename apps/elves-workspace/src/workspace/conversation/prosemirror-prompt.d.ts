declare module "*assets/harness/features/composer/prosemirror-prompt.js" {
  export interface ProseMirrorExtractedSkill {
    name: string;
    path: string;
    displayName?: string;
    backend?: string;
    unresolved?: boolean;
    _offset?: number;
    _order?: number;
  }

  export interface ProseMirrorExtractedFileMention {
    path: string;
    isDir?: boolean;
    isAbsolute?: boolean;
    unresolved?: boolean;
    projectId?: string;
    _offset?: number;
    _order?: number;
  }

  export interface ProseMirrorExtractedInlineQuote {
    id: string;
    kind?: "message" | "code";
    text: string;
    role?: string;
    sourceMessageId?: string;
    sourceThreadId?: string;
    language?: string;
    _offset?: number;
    _order?: number;
  }

  export interface ProseMirrorExtractedState {
    text: string;
    skills: ProseMirrorExtractedSkill[];
    fileMentions: ProseMirrorExtractedFileMention[];
    inlineQuotes: ProseMirrorExtractedInlineQuote[];
    hasGoal: boolean;
    scheduledAtMs: number | null;
    hasCompact?: boolean;
  }

  export interface ProseMirrorEditorViewLike {
    readonly state: {
      readonly doc: unknown;
      readonly selection: { readonly from: number; readonly to: number; readonly empty: boolean };
    };
    readonly isDestroyed: boolean;
    focus: () => void;
    destroy: () => void;
  }

  export interface ProseMirrorPromptController {
    readonly view: ProseMirrorEditorViewLike;
    getDisabled: () => boolean;
    setDisabled: (next: boolean) => void;
    syncEditable: () => void;
    resetState: (doc?: unknown, options?: { silent?: boolean }) => void;
    undo: () => boolean;
    redo: () => boolean;
    closeHistoryGroup: () => void;
    destroy: () => void;
  }

  export interface ProseMirrorPromptHooks {
    isReadOnly?: () => boolean;
    allowSkills?: () => boolean;
    allowedSkillBackend?: () => string;
    allowGoal?: () => boolean;
    allowScheduled?: () => boolean;
    allowCompact?: () => boolean;
    allowAbsoluteFileMentions?: () => boolean;
    resolveProjectName?: (projectId: string) => string;
    getCurrentProjectId?: () => string;
    onDocChanged?: (info: {
      doc: unknown;
      state: unknown;
      extracted: ProseMirrorExtractedState;
      isHistoryStep: boolean;
      inputType: string;
      composing: boolean;
      syncSource: string;
    }) => void;
    onSelectionChanged?: (info: { state: unknown; composing: boolean }) => void;
    onKeydown?: (view: ProseMirrorEditorViewLike, event: KeyboardEvent) => boolean | undefined;
    resolveEnterAction?: (event: KeyboardEvent) => "send" | "newline" | "ignore" | "none";
    onPaste?: (view: ProseMirrorEditorViewLike, event: ClipboardEvent) => boolean | undefined;
    onDrop?: (view: ProseMirrorEditorViewLike, event: DragEvent) => boolean | undefined;
    onUndoAtEmptyHistory?: () => void;
    onCompositionStart?: () => void;
    onCompositionEnd?: (event: CompositionEvent) => void;
  }

  export function mountProseMirrorPrompt(prompt: HTMLElement, hooks?: ProseMirrorPromptHooks): ProseMirrorPromptController;
  export function destroyProseMirrorPrompt(prompt: HTMLElement): void;
  export function getPromptPmView(prompt: HTMLElement): ProseMirrorPromptController | null;
  export function buildDocFromParts(
    text?: string,
    skills?: ReadonlyArray<unknown>,
    goalMode?: boolean,
    scheduledAt?: number | null,
    fileMentions?: ReadonlyArray<unknown>,
    inlineQuotes?: ReadonlyArray<unknown>,
    compactMode?: boolean,
    options?: { readonly allowAbsoluteFileMentions?: boolean },
  ): unknown;
  export function extractStateFromDoc(doc: unknown, options?: { readonly allowAbsoluteFileMentions?: boolean }): ProseMirrorExtractedState;
  export interface ProseMirrorSlashSnapshot {
    value: string;
    selectionStart: number;
    selectionEnd: number;
    collapsed: boolean;
    minStart: number;
    tokenOffsets: Set<number> | null;
    pmFrom: number;
    pmTo: number;
  }

  export function readPmSlashSnapshot(state: unknown, view?: unknown): ProseMirrorSlashSnapshot;
  export function applyPmSkillAtSlash(
    ctrl: ProseMirrorPromptController | null | undefined,
    range: { pmFrom?: number; pmTo?: number; queryStart?: number; queryEnd?: number },
    skill: unknown,
  ): { appendedSpace: boolean; caretPos: number } | null;
  export function insertPmSkillAtSlash(
    prompt: HTMLElement,
    range: { pmFrom?: number; pmTo?: number; queryStart?: number; queryEnd?: number },
    skill: unknown,
  ): { appendedSpace: boolean; caretPos: number } | null;
  export function insertPmCompactAtSlash(
    prompt: HTMLElement,
    range: { pmFrom?: number; pmTo?: number; queryStart?: number; queryEnd?: number },
  ): { active: boolean; caretPos: number } | null;
  export function insertPmFileMentionAtCaret(prompt: HTMLElement, fileMention: unknown): unknown;
  export function applyPmFileMentionAtRange(
    ctrl: ProseMirrorPromptController | null | undefined,
    range: { pmFrom?: number; pmTo?: number; queryStart?: number; queryEnd?: number },
    fileMention: unknown,
  ): { appendedSpace?: boolean; caretPos?: number; limitReached?: boolean; path?: string; isDir?: boolean } | null;
  export function insertPmFileMentionAtRange(
    prompt: HTMLElement,
    range: { pmFrom?: number; pmTo?: number; queryStart?: number; queryEnd?: number },
    fileMention: unknown,
  ): { appendedSpace?: boolean; caretPos?: number; limitReached?: boolean; path?: string; isDir?: boolean } | null;
  export function insertPmInlineQuoteAtCaret(prompt: HTMLElement, rawQuote: unknown): unknown;
  export function insertPmInlineQuoteAtRange(
    prompt: HTMLElement,
    range: { pmFrom?: number; pmTo?: number; queryStart?: number; queryEnd?: number },
    rawQuote: unknown,
  ): unknown;
  export function removePmInlineQuoteById(prompt: HTMLElement, quoteId: string): boolean;
}
