// Elves 输入区附件策略、统一暂存上传、超长粘贴折叠与旧桌面暂存原图自动转内联纯逻辑模块（对齐原 assets/harness/attachments.js）：
// 复用 assets/harness/transfer-inputs.js、assets/harness/local-inputs.js 与 localInputsBridge.ts，严禁复刻底层校验。

import { captureTransferInputs, hasTransferFiles, readTransferInputs, stageTransferredInputs } from "../../../../../assets/harness/transfer-inputs.js";
import {
  type AttachmentFetchFn,
  type AttachmentStageOptions,
  type DroppedTransferRawInput,
  type DroppedTransferReadResult,
  MAX_COMPOSER_IMAGE_COUNT,
  countAttachmentEntries,
  isFileEntry,
  isInlineImageEntry,
  toInlineImageAttachment,
  validateAttachmentBatch,
} from "./composerAttachmentsHelpers";
import type { ComposerAttachmentRef } from "./conversationCoreModel";
import {
  CONVERTIBLE_IMAGE_MIMES,
  DESKTOP_RASTER_EXTENSIONS,
  type ExtendedComposerAttachmentRef,
  IMAGE_FILE_EXTENSIONS_RE,
  MAX_FILE_ATTACHMENTS,
  MAX_INLINE_FILES_TOTAL_BYTES,
  MAX_INLINE_IMAGE_BYTES,
  MAX_STAGED_ENTRIES,
  SUPPORTED_IMAGE_MIMES,
  attachmentName,
  buildStagedImageUrl,
  buildStagedVideoUrl,
  canonicalImageMime,
  convertInputImage,
  detectImageMime,
  isImageInputFile,
  isVideoFileName,
  normalizeRawDesktopInput,
  readImageFile,
  validateLocalInputs,
  validateSvgBytes,
} from "./localInputsBridge";

export { captureTransferInputs, hasTransferFiles, readTransferInputs, stageTransferredInputs };
export {
  type AttachmentFetchFn,
  type AttachmentStageOptions,
  type AttachmentTileSpec,
  type DroppedTransferRawInput,
  type DroppedTransferReadResult,
  EXTRA_DECODABLE_IMAGE_MIMES,
  type FoldPastedTextOptions,
  type FoldPastedTextResult,
  MAX_COMPOSER_IMAGE_COUNT,
  PASTED_TEXT_FOLD_THRESHOLD_CHARS,
  PREVIEW_ONLY_ICO_MIMES,
  type StageTransferredInputsFn,
  type StagedInputCapabilities,
  countAttachmentEntries,
  foldPastedTextAsync,
  foldPastedTextToAttachment,
  isAcceptedImageMime,
  nextPastedTextFileName,
  resolveAttachmentTileSpec,
  serializeComposerFilesPayload,
  serializeComposerImagesPayload,
  shouldFoldPastedText,
  supportsUnifiedStagedImageInput,
  validateAttachmentBatch,
} from "./composerAttachmentsHelpers";

// 按 6072e9be6 恢复（LP-0114 / LP-0392）：旧位置 assets/harness/attachments.js:1616-1656
export async function verifyStagedImage(
  reference: { readonly name: string; readonly size?: number; readonly staged?: { readonly id: string; readonly index: number; readonly entries: number } },
  mime: string,
  options: AttachmentStageOptions = {},
): Promise<ExtendedComposerAttachmentRef> {
  const fetchFn = options.fetchImpl ?? (globalThis.fetch as unknown as AttachmentFetchFn);
  let legacyDesktop = false;
  let url = buildStagedImageUrl({ staged: reference.staged, legacyDesktop });
  if (!url) throw new Error("暂存图片回执不完整，请重新添加");
  let response = await fetchFn(url, { method: "HEAD", signal: options.signal, cache: "no-store", redirect: "error", credentials: "same-origin" });
  if (response.status === 404 && !options.unifiedStagedInputs && options.allowDesktopImages) {
    legacyDesktop = true;
    url = buildStagedImageUrl({ staged: reference.staged, legacyDesktop });
    if (!url) throw new Error("暂存图片回执不完整，请重新添加");
    response = await fetchFn(url, { method: "HEAD", signal: options.signal, cache: "no-store", redirect: "error", credentials: "same-origin" });
  }
  if (!response.ok || response.headers.get("Content-Type") !== mime) {
    throw new Error("暂存图片无法读取、格式不一致或尺寸过大");
  }
  return {
    id: `staged-image:${reference.staged!.id}:${reference.staged!.index}:${legacyDesktop ? "legacy" : "unified"}`,
    kind: "staged-image",
    name: reference.name,
    mime,
    sizeBytes: reference.size,
    previewUrl: url,
    staged: reference.staged,
    ...(legacyDesktop ? { legacyDesktop: true } : {}),
  };
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { readonly name?: unknown }).name === "AbortError");
}

export async function stageOrReadImage(file: Blob & { readonly name?: string }, options: AttachmentStageOptions = {}): Promise<ExtendedComposerAttachmentRef> {
  const inlineId = () => `inline-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  if (!options.staged || !(file instanceof Blob) || !file.size) {
    return toInlineImageAttachment(await readImageFile(file, { signal: options.signal }), inlineId());
  }
  const declared = canonicalImageMime(file.type);
  let mime = detectImageMime(new Uint8Array(await file.slice(0, 256).arrayBuffer()));
  if (!mime && (declared === "image/svg+xml" || /\.svg$/iu.test(file.name || ""))) mime = "image/svg+xml";
  if ((SUPPORTED_IMAGE_MIMES.has(declared) || CONVERTIBLE_IMAGE_MIMES.has(declared)) && declared !== mime) {
    throw new Error("图片扩展类型与实际内容不一致");
  }
  let uploadBlob: Blob = file;
  if (!SUPPORTED_IMAGE_MIMES.has(mime)) {
    if (!options.unifiedStagedInputs || !CONVERTIBLE_IMAGE_MIMES.has(mime)) {
      return toInlineImageAttachment(await readImageFile(file, { signal: options.signal }), inlineId());
    }
    // OPT-031：仅 SVG 需要主线程读取字节执行 validateSvgBytes；BMP/AVIF/ICO 等直接以零拷贝 Blob 切片送入 image.worker，避免主线程大缓冲区拷贝。
    let sourceBlob: Blob;
    if (mime === "image/svg+xml") {
      const bytes = new Uint8Array(await file.arrayBuffer());
      sourceBlob = new Blob([bytes], { type: mime });
      await validateSvgBytes(bytes, sourceBlob, 4 * 1024 * 1024);
    } else {
      sourceBlob = file.type === mime ? file : file.slice(0, file.size, mime);
    }
    uploadBlob = (await convertInputImage(sourceBlob, { enforceInlineLimit: false, signal: options.signal })).blob;
    mime = "image/png";
  }
  const ext = DESKTOP_RASTER_EXTENSIONS[mime] || "png";
  let name = attachmentName(file.name, `图片.${ext}`);
  if (!new RegExp(`\\.${ext === "jpg" ? "(?:jpe?g)" : ext}$`, "iu").test(name)) name = `${name.replace(/\.[^.]+$/u, "")}.${ext}`;
  const stageFn = options.stageTransferredInputsImpl ?? stageTransferredInputs;
  const endpoint = options.unifiedStagedInputs ? "/api/input-files" : "/api/desktop/input-files";
  const [reference] = await stageFn(
    [{ kind: "file", name, size: uploadBlob.size, files: [{ path: name, size: uploadBlob.size }], directories: [] }],
    [uploadBlob],
    options.signal,
    { endpoint },
  );
  if (!reference) throw new Error("暂存图片回执不完整，请重新添加");
  return verifyStagedImage(reference, mime, options);
}

// 按 6072e9be6 恢复（LP-0114 / LP-0391 / LP-0392）：旧位置 assets/harness/attachments.js:1837-1891
export async function readImageFilesBatch(
  files: readonly (Blob & { readonly name?: string })[],
  options: AttachmentStageOptions = {},
): Promise<{ readonly attachments: readonly ExtendedComposerAttachmentRef[]; readonly errors: readonly string[]; readonly aborted?: boolean }> {
  const candidates = [...files];
  if (!candidates.length) return { attachments: [], errors: [] };
  if (options.isDisabled || options.isLocked || options.isReading) {
    const msg = options.isLocked
      ? options.removableRemote
        ? "编辑排队消息时只能删除原图片，不能添加图片"
        : "编辑时保留原附件，不能增删图片"
      : "当前不能添加图片";
    return { attachments: [], errors: [msg] };
  }
  const existing = options.existingAttachments ?? [];
  if (existing.filter(entry => !isFileEntry(entry)).length + candidates.length > MAX_COMPOSER_IMAGE_COUNT) {
    return { attachments: [], errors: [`每条消息最多添加 ${MAX_COMPOSER_IMAGE_COUNT} 张图片`] };
  }
  const staged = Boolean(options.unifiedStagedInputs || options.allowDesktopImages);
  const currentBytes = existing.reduce((sum, entry) => sum + (isInlineImageEntry(entry) ? (entry.sizeBytes ?? 0) : 0), 0);
  if (!staged && currentBytes + candidates.reduce((sum, file) => sum + (file?.size ?? 0), 0) > MAX_INLINE_FILES_TOTAL_BYTES) {
    return { attachments: [], errors: ["图片总大小不能超过 12 MiB"] };
  }
  const next: ExtendedComposerAttachmentRef[] = [];
  const errors: string[] = [];
  for (const file of candidates) {
    if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) {
      return { attachments: [], errors: [], aborted: true };
    }
    try {
      next.push(await stageOrReadImage(file, { ...options, staged }));
    } catch (error) {
      if (options.signal?.aborted || (options.isCurrent && !options.isCurrent()) || isAbortError(error)) {
        return { attachments: [], errors: [], aborted: true };
      }
      errors.push(`${attachmentName(file?.name)}：${error instanceof Error ? error.message : "无法添加图片"}`);
    }
    if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) {
      return { attachments: [], errors: [], aborted: true };
    }
  }
  try {
    validateAttachmentBatch(existing, [], next, { allowStaged: staged });
  } catch (error) {
    return { attachments: [], errors: [error instanceof Error ? error.message : "无法添加图片"] };
  }
  return { attachments: next, errors: errors.length > 0 && next.length > 0 ? [`已添加 ${next.length} 张图片；${errors.join("；")}`] : errors };
}

// 用户要求从其他实例切换到 Claude/Antigravity 时仍能正常发送图片；先同步附件禁用态，再自动把暂存原图转为内联图。（LP-0485 按 6072e9be6 恢复）
// 按 6072e9be6 恢复（LP-0114 / LP-0394 / LP-0485）：旧位置 assets/harness/attachments.js:2104-2185 & features/composer/composer-view-model.js:753-760
export function canInlineStagedImages(params: {
  readonly attachments: readonly ExtendedComposerAttachmentRef[];
  readonly unifiedStagedInputs?: boolean;
  readonly isDisabled?: boolean;
  readonly isLocked?: boolean;
  readonly isReading?: boolean;
  readonly canStageImages?: boolean;
  readonly canReadDesktopImages?: boolean;
  readonly attemptedForVersion?: boolean;
}): boolean {
  if (params.unifiedStagedInputs || params.isDisabled) return false;
  return Boolean(
    !params.isLocked &&
      !params.isReading &&
      !params.canStageImages &&
      params.canReadDesktopImages &&
      !params.attemptedForVersion &&
      params.attachments.some(entry => entry.kind === "staged-image"),
  );
}

export async function inlineStagedImages(
  attachments: readonly ExtendedComposerAttachmentRef[],
  options: {
    readonly isDisabled?: boolean;
    readonly signal?: AbortSignal;
    readonly isCurrent?: () => boolean;
    readonly fetchImpl?: AttachmentFetchFn;
  } = {},
): Promise<{
  readonly changed: boolean;
  readonly aborted?: boolean;
  readonly nextAttachments: readonly ExtendedComposerAttachmentRef[];
  readonly note: string;
}> {
  if (options.isDisabled) {
    return { changed: false, nextAttachments: attachments, note: "" };
  }
  const fetchFn = options.fetchImpl ?? (globalThis.fetch as unknown as AttachmentFetchFn);
  let inlineBytes = attachments.reduce((sum, entry) => sum + (isInlineImageEntry(entry) ? (entry.sizeBytes ?? 0) : 0), 0);
  const next = [...attachments];
  const errors: string[] = [];
  let changed = false;

  for (let index = 0; index < next.length; index += 1) {
    const entry = next[index];
    if (!entry || entry.kind !== "staged-image") continue;
    const size = entry.sizeBytes ?? 0;
    if (size > MAX_INLINE_IMAGE_BYTES) {
      errors.push(`${entry.name}：单张图片不能超过 5 MiB`);
      continue;
    }
    if (inlineBytes + size > MAX_INLINE_FILES_TOTAL_BYTES) {
      errors.push(`${entry.name}：图片总大小不能超过 12 MiB`);
      continue;
    }
    const url = buildStagedImageUrl(entry);
    if (!url) {
      errors.push(`${entry.name}：本机图片引用无效，请重新添加`);
      continue;
    }
    try {
      const response = await fetchFn(url, { signal: options.signal, cache: "no-store", redirect: "error", credentials: "same-origin" });
      if (options.isCurrent && !options.isCurrent()) return { changed: false, aborted: true, nextAttachments: attachments, note: "" };
      if (!response.ok) throw new Error("本机图片暂存已失效，请重新添加");
      const blob = await response.blob!();
      if (options.isCurrent && !options.isCurrent()) return { changed: false, aborted: true, nextAttachments: attachments, note: "" };
      const mime = entry.mime || canonicalImageMime(response.headers?.get?.("Content-Type") || blob.type || "");
      const converted = await readImageFile(Object.assign(new Blob([blob], { type: mime }), { name: entry.name }), { signal: options.signal });
      if (options.signal?.aborted || (options.isCurrent && !options.isCurrent()))
        return { changed: false, aborted: true, nextAttachments: attachments, note: "" };
      if (inlineBytes + converted.size > MAX_INLINE_FILES_TOTAL_BYTES) throw new Error("图片总大小不能超过 12 MiB");
      next[index] = toInlineImageAttachment(converted, entry.id);
      inlineBytes += converted.size;
      changed = true;
    } catch (error) {
      if (options.signal?.aborted || (options.isCurrent && !options.isCurrent()) || isAbortError(error)) {
        return { changed: false, aborted: true, nextAttachments: attachments, note: "" };
      }
      errors.push(`${entry.name}：${error instanceof Error && error.message ? error.message : "无法读取本机暂存图片"}`);
    }
  }
  if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) return { changed: false, aborted: true, nextAttachments: attachments, note: "" };
  const note =
    next.some(entry => entry.kind === "staged-image") && errors.length > 0
      ? `${errors.join("；")}。当前实例仅支持单张不超过 5 MiB、总计不超过 12 MiB 的内联图片，原图已保留，可移除后发送或切回本机 Codex。`
      : "";
  return { changed, nextAttachments: changed ? next : attachments, note };
}

// 按 6072e9be6 恢复（LP-0114 C2-0211/C2-0217）：旧位置 assets/harness/attachments.js:1989-2015
export async function classifyLocalInputsBatch(
  rawInputs: readonly Record<string, unknown>[],
  options: AttachmentStageOptions = {},
): Promise<{
  readonly files: readonly ExtendedComposerAttachmentRef[];
  readonly images: readonly ExtendedComposerAttachmentRef[];
  readonly aborted?: boolean;
}> {
  const checked = validateLocalInputs(rawInputs, { allowStaged: Boolean(options.allowStaged) }) as Array<{
    kind: "file" | "folder";
    name: string;
    size: number;
    staged?: { id: string; index: number; entries: number };
    files?: { path: string; data: string }[];
    directories?: string[];
  }>;
  const pendingInlineImages: (Blob & { name: string })[] = [];
  const files: ExtendedComposerAttachmentRef[] = [];
  const images: ExtendedComposerAttachmentRef[] = [];
  const extToMime: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

  for (let i = 0; i < checked.length; i += 1) {
    const entry = checked[i];
    if (!entry) continue;
    const ext = entry.name.split(".").at(-1)?.toLowerCase() ?? "";
    const stagedMime = options.classifyImages && options.canStageImages && entry.kind === "file" && entry.staged ? extToMime[ext] || null : null;
    if (stagedMime) {
      images.push(await verifyStagedImage(entry, stagedMime, options));
      if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) return { files: [], images: [], aborted: true };
    } else if (options.classifyImages && !entry.staged && entry.kind === "file" && IMAGE_FILE_EXTENSIONS_RE.test(entry.name) && entry.files?.[0]) {
      const bytes = Uint8Array.from(atob(entry.files[0].data), ch => ch.charCodeAt(0));
      pendingInlineImages.push(Object.assign(new Blob([bytes]), { name: entry.name }));
    } else {
      const normalized = normalizeRawDesktopInput(entry, `local-${i}`);
      if (normalized) files.push(normalized);
    }
  }
  const existing = options.existingAttachments ?? [];
  const batchOpts = { allowStaged: Boolean(options.allowStaged) };
  validateAttachmentBatch(
    existing,
    files,
    [...images, ...pendingInlineImages.map((f, idx) => ({ id: `pre-${idx}`, kind: "image" as const, name: f.name, sizeBytes: f.size }))],
    batchOpts,
  );
  for (const file of pendingInlineImages) {
    if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) return { files: [], images: [], aborted: true };
    try {
      const read = await readImageFile(file, { signal: options.signal });
      if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) return { files: [], images: [], aborted: true };
      images.push(toInlineImageAttachment(read, `clip-img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`));
      validateAttachmentBatch(existing, files, images, batchOpts);
    } catch (error) {
      if (options.signal?.aborted || (options.isCurrent && !options.isCurrent()) || isAbortError(error)) {
        return { files: [], images: [], aborted: true };
      }
      throw error;
    }
  }
  validateAttachmentBatch(existing, files, images, batchOpts);
  return { files, images };
}

export { closeAllOpenMediaPreviewDialogs, isClickOutsideTransformedMedia, type MediaPreviewRect } from "./localInputsBridge";

/** 用户要求拖入图片、文件及完整目录；在回调内取得入口，不能等异步操作后再读取受保护的 DataTransfer。 */
export function captureDropAttachmentsSync(dataTransfer: DataTransfer | null | undefined): {
  readonly hasFiles: boolean;
  readonly entries: readonly unknown[];
  readonly files: readonly File[];
} {
  if (!dataTransfer || !hasTransferFiles(dataTransfer)) return { hasFiles: false, entries: [], files: [] };
  return { hasFiles: true, entries: captureTransferInputs(dataTransfer) as unknown[], files: Array.from(dataTransfer.files ?? []) };
}

type ReadTransferInputsFn = (
  captured: readonly unknown[],
  options?: { readonly isImageFile?: (file: File) => boolean; readonly isCurrent?: () => boolean; readonly forStaged?: boolean },
) => Promise<{ readonly images: readonly File[]; readonly inputs: readonly DroppedTransferRawInput[]; readonly blobs?: readonly Blob[] }>;

// 按 6072e9be6 恢复（LP-0166 / LP-0114 / LP-0299）：旧位置 assets/harness/attachments.js:1586-1591,1919-1973,2204-2209
export async function readDroppedTransferAttachments(
  captured: { readonly hasFiles: boolean; readonly entries: readonly unknown[]; readonly files: readonly File[] },
  options: AttachmentStageOptions = {},
): Promise<DroppedTransferReadResult> {
  const isUnified = options.unifiedStagedInputs === true;
  const useStagedFiles = Boolean(isUnified || options.desktopStagedSupported);
  const stageImages = Boolean(isUnified || options.allowDesktopImages);
  const batch = await (readTransferInputs as unknown as ReadTransferInputsFn)(captured.entries, {
    isImageFile: (file: File) => isImageInputFile(file),
    isCurrent: options.isCurrent,
    forStaged: useStagedFiles,
  });

  const existing = options.existingAttachments ?? [];
  const mappedPre: ExtendedComposerAttachmentRef[] = batch.inputs.map((entry, idx) => ({
    id: `drop-pre-${idx}`,
    kind: entry.kind,
    name: entry.name,
    sizeBytes: entry.size,
    files: entry.files?.map(f => ({ path: f.path, data: f.data ?? "" })),
    directories: entry.directories,
  }));
  if (useStagedFiles) {
    const { rootCount, entryCount } = countAttachmentEntries(existing, mappedPre);
    if (rootCount > MAX_FILE_ATTACHMENTS) throw new Error("每条消息最多添加 16 个文件或文件夹");
    if (entryCount > MAX_STAGED_ENTRIES) throw new Error("每条消息最多包含 512 个文件和目录项");
  }
  const checkInputs = useStagedFiles ? [] : mappedPre;
  validateAttachmentBatch(
    existing,
    checkInputs,
    batch.images.map((file, idx) => ({ id: `img-pre-${idx}`, kind: stageImages ? "staged-image" : "image", name: file.name, sizeBytes: file.size })),
    { allowStaged: useStagedFiles },
  );

  const images: ExtendedComposerAttachmentRef[] = [];
  for (const file of batch.images) {
    if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) return { attachments: [], rawInputs: [], blobs: [], errors: [] };
    images.push(
      await stageOrReadImage(file, {
        staged: stageImages,
        unifiedStagedInputs: isUnified,
        allowDesktopImages: options.allowDesktopImages,
        signal: options.signal,
        stageTransferredInputsImpl: options.stageTransferredInputsImpl,
        fetchImpl: options.fetchImpl,
      }),
    );
    if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) return { attachments: [], rawInputs: [], blobs: [], errors: [] };
    validateAttachmentBatch(existing, checkInputs, images, { allowStaged: useStagedFiles });
  }

  let finalRawInputs: readonly DroppedTransferRawInput[] = batch.inputs;
  if (useStagedFiles && batch.inputs.length > 0 && (options.stageTransferredInputsImpl || typeof globalThis.fetch === "function")) {
    const stageFn = options.stageTransferredInputsImpl ?? stageTransferredInputs;
    const endpoint = isUnified ? "/api/input-files" : "/api/desktop/input-files";
    finalRawInputs = await stageFn(batch.inputs, batch.blobs ?? [], options.signal, { endpoint });
    if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) return { attachments: [], rawInputs: [], blobs: [], errors: [] };
  }

  const fileAttachments: ExtendedComposerAttachmentRef[] = finalRawInputs.map((entry, index) => {
    const uid = entry.staged ? `staged-${entry.kind}:${entry.staged.id}:${entry.staged.index}` : `drop-entry-${Date.now().toString(36)}-${index}`;
    const isVideo = entry.kind === "file" && isVideoFileName(entry.name);
    return {
      id: uid,
      kind: entry.kind === "folder" ? "folder" : entry.staged ? "file" : isVideo ? "video" : "file",
      name: entry.name,
      sizeBytes: entry.size,
      staged: entry.staged,
      previewUrl: entry.staged && isVideo ? (buildStagedVideoUrl(entry, false) ?? undefined) : undefined,
      posterUrl: entry.staged && isVideo ? (buildStagedVideoUrl(entry, true) ?? undefined) : undefined,
      files: entry.staged ? undefined : entry.files?.map(f => ({ path: f.path, data: f.data ?? "" })),
      directories: entry.staged ? undefined : entry.directories,
    };
  });
  validateAttachmentBatch(existing, fileAttachments, images, { allowStaged: useStagedFiles });
  return { attachments: [...fileAttachments, ...images], rawInputs: finalRawInputs, blobs: batch.blobs ?? [], errors: [] };
}

/** 统一拖放入口：支持传入已同步捕获的 captured 入口，避免桥接回退路径丢失 DataTransfer 捕获结果。 */
export async function dispatchDropAttachments(
  params: AttachmentStageOptions & {
    readonly dataTransfer: DataTransfer | null | undefined;
    readonly captured?: { readonly hasFiles: boolean; readonly entries: readonly unknown[]; readonly files: readonly File[] };
    readonly isDisabled: boolean;
    readonly canManageAttachments: boolean;
    readonly existingCount: number;
    readonly onAddAttachments?: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
  },
): Promise<void> {
  if (!params.onAddAttachments) return;
  // 按 6072e9be6 恢复（LP-0393）：旧位置 assets/harness/attachments.js:1920-1922；禁用、锁定或读取中拖入附件明确提示原因。
  if (params.isDisabled || params.isLocked || params.isReading || !params.canManageAttachments) {
    if (params.captured?.hasFiles || (params.dataTransfer && hasTransferFiles(params.dataTransfer))) {
      params.onAddAttachments([], "当前不能添加附件，请先完成读取或退出编辑");
    }
    return;
  }
  let captured: { readonly hasFiles: boolean; readonly entries: readonly unknown[]; readonly files: readonly File[] };
  try {
    captured = params.captured ?? captureDropAttachmentsSync(params.dataTransfer);
  } catch (error) {
    // 按 6072e9be6 恢复（LP-0394）：旧位置 assets/harness/attachments.js:2208
    params.onAddAttachments([], error instanceof Error && error.message ? error.message : "无法读取拖入的附件");
    return;
  }
  if (!captured.hasFiles) return;
  try {
    const result = await readDroppedTransferAttachments(captured, params);
    if (params.signal?.aborted || (params.isCurrent && !params.isCurrent())) return;
    if (result.attachments.length > 0 || result.errors.length > 0) {
      params.onAddAttachments(result.attachments, result.errors.join("；") || undefined);
    }
  } catch (error) {
    if (isAbortError(error) || params.signal?.aborted) return;
    if (params.isCurrent && !params.isCurrent()) return;
    // 按 6072e9be6 恢复（LP-0393）：旧位置 assets/harness/attachments.js:1963
    params.onAddAttachments([], error instanceof Error && error.message ? error.message : "无法读取附件，请重新拖入或粘贴");
  }
}

export { MAX_INLINE_FILES_TOTAL_BYTES, MAX_INLINE_IMAGE_BYTES };
