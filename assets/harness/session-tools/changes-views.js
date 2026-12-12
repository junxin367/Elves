import { safeInlineImageSource } from "../attachments.js";
import { createWorkspaceBranch, displayWorkspaceName, displayWorkspacePath, setWorkspaceBranch } from "../session-files.js";
import { createButton } from "../ui/button.js";
import {
  byteSize,
  control,
  detailKey,
  detailResponse,
  displayedPath,
  fileParts,
  groupKey,
  imageSource,
  node,
  reconcileDomChildren,
  sections,
  status,
  statusLabel,
  summary,
  validRoot,
  validStored,
} from "./changes-protocol.js";

// 变更文件列表与详情视图渲染器：负责原位复用列表渲染、60ms 悬停预热与 500ms 触屏长按菜单手势，
// 以及差异详情加载、骨架占位、文本/图片/元数据渲染与滚动锚点保活。
export function createChangesViews({
  getContext,
  openImagePreview,
  onFileContextMenu,
  embedded = null,
  navigationOwner,
  store,
  dom,
  hooks,
}) {
  const {
    changesStatus,
    fileSearch,
    fileSearchControl,
    fileList,
    rootLocation,
    detail,
    detailTitle,
    detailLocation,
    detailControls,
    diffStats,
    wrapButton,
    wrapButtonSkel,
    detailNotice,
    detailControlsScroll,
  } = dom;

  let activeImagePreview = null;
  let wrapDiff = false;
  const fileTriggers = new Map();
  const activePressCleanups = new Set();

  const closeImagePreview = () => {
    activeImagePreview?.close?.();
    activeImagePreview = null;
  };

  const clearActiveLongPresses = () => {
    for (const cleanup of [...activePressCleanups]) cleanup();
    activePressCleanups.clear();
  };

  const clearFileTriggers = () => {
    fileTriggers.clear();
  };

  const getFileTrigger = id => fileTriggers.get(id);

  function toggleWrapDiff() {
    wrapDiff = !wrapDiff;
    wrapButton.setAttribute("aria-pressed", String(wrapDiff));
    detail.classList.toggle("session-tools-diff-wrap", wrapDiff);
    if (store.state.project) {
      store.state.project.ui.wrap = wrapDiff;
      store.markViewChanged(store.state.project);
    }
  }

  function saveListScroll() {
    if (!store.state.project || store.state.displayedProject !== store.state.project) return;
    store.state.project.ui.scrollTop = fileList.scrollTop;
    store.markViewChanged(store.state.project);
  }

  function saveDetailScroll() {
    const record = store.state.detailRecord;
    if (!record) return;
    record.scrollTop = detail.scrollTop;
    record.scrollLeft = record.view?.querySelector(".session-tools-diff")?.scrollLeft || 0;
  }

  function attachList(p) {
    if (store.state.project !== p) return;
    if (p.list && !p.rendered) {
      renderFiles(p, true);
      return;
    }
    store.state.files = p.list?.files || [];
    store.state.changesLoaded = !!p.list;
    fileSearch.value = p.ui.query;
    fileSearchControl.sync();
    wrapDiff = p.ui.wrap;
    wrapButton.setAttribute("aria-pressed", String(wrapDiff));
    detail.classList.toggle("session-tools-diff-wrap", wrapDiff);
    rootLocation.set(p.list?.root || "当前会话工作目录", p.list?.git);
    if (store.state.displayedProject !== p) {
      fileList.replaceChildren(p.listView);
      store.state.displayedProject = p;
    }
    fileTriggers.clear();
    for (const [id, button] of p.buttons) fileTriggers.set(id, button);
    fileList.scrollTop = p.ui.scrollTop;
    status(changesStatus, p.list ? summary(p) : "正在读取当前项目变更…");
  }

  function searchFiles() {
    if (!store.state.project) return;
    store.state.project.ui.query = fileSearch.value;
    store.state.project.ui.scrollTop = 0;
    store.state.project.searchCollapsed.clear();
    renderFiles(store.state.project);
    fileList.scrollTop = 0;
    store.markViewChanged(store.state.project);
  }

  function applyFold(p, section) {
    const group = p.groups.get(section);
    if (!group) return;
    const expanded = p.ui.query.trim() ? !p.searchCollapsed.has(section) : !p.ui.collapsed[section];
    group.toggle.setAttribute("aria-expanded", String(expanded));
    group.body.hidden = !expanded;
  }

  function renderFiles(p = store.state.project, restoreScroll = false) {
    if (!p) return;
    const query = p.ui.query.trim().toLocaleLowerCase();
    const signature = JSON.stringify([p.list?.revision || "", query]);
    if (signature === p.rendered) {
      for (const key of p.groups.keys()) applyFold(p, key);
      return;
    }
    const scrollTop =
      !restoreScroll && store.state.project === p && store.state.displayedProject === p ? fileList.scrollTop : p.ui.scrollTop;
    const focused = [...p.buttons].find(([, button]) => button === document.activeElement)?.[0];
    const anchor =
      !restoreScroll && store.state.project === p
        ? [...p.buttons].find(([, button]) => button.getBoundingClientRect().bottom > fileList.getBoundingClientRect().top)
        : null;
    const anchorOffset = anchor ? anchor[1].getBoundingClientRect().top - fileList.getBoundingClientRect().top : 0;
    const previousButtons = new Map(p.buttons);
    const previousGroups = new Map(p.groups);
    const previousRepos = p.repos || (p.repos = new Map());
    p.rendered = signature;
    p.buttons.clear();
    p.groups.clear();
    const source = p.list?.files || [];
    const visible = source.filter(
      file =>
        !query ||
        `${displayedPath(file)} ${displayWorkspacePath(file.oldPath)} ${file.path} ${file.oldPath || ""}`
          .toLocaleLowerCase()
          .includes(query),
    );
    const listChildren = [];
    if (source.length && !visible.length) listChildren.push(node("p", "session-tools-empty", "没有匹配的变更文件。"));
    const repositories = p.list?.repositories || [{ path: "", root: p.list?.root || "" }];
    const nextRepos = new Map();
    for (const repository of repositories) {
      const repositoryFiles = visible.filter(file => (file.repository || "") === repository.path);
      if (!repositoryFiles.length && !repository.error) continue;
      const useRepoSection = repositories.length > 1 || repository.path || repository.error;
      const repoKey = `${repository.path || ""}\u0000${repository.root || ""}`;
      let repoEntry = useRepoSection ? previousRepos.get(repoKey) : null;
      const repoChildren = [];
      if (useRepoSection) {
        const repoSig = JSON.stringify([
          repository.path || "",
          repository.root || "",
          repositoryFiles.length,
          repository.git || null,
          repository.error || "",
          !!repository.truncated,
        ]);
        if (!repoEntry) {
          repoEntry = { section: node("section", "session-tools-repository"), headerNodes: [], headerSig: "" };
        }
        if (repoEntry.headerSig !== repoSig) {
          repoEntry.headerSig = repoSig;
          const heading = node("h2", "session-tools-repository-heading");
          heading.append(
            node(
              "span",
              "session-tools-repository-label",
              `${displayWorkspaceName(repository.path || repository.root.split(/[\\/]/).filter(Boolean).at(-1)) || "当前仓库"} · ${repositoryFiles.length}`,
            ),
            createWorkspaceBranch(repository.git),
          );
          heading.title = displayWorkspacePath(repository.root);
          repoEntry.headerNodes = [heading];
          if (repository.error) repoEntry.headerNodes.push(node("p", "session-tools-status error-text", repository.error));
          else if (repository.truncated) repoEntry.headerNodes.push(node("p", "session-tools-warning", "此仓库仅显示部分变更。"));
        }
        repoChildren.push(...repoEntry.headerNodes);
        nextRepos.set(repoKey, repoEntry);
      }
      for (const [section, label] of sections) {
        const key = groupKey(repository.path, section);
        const entries = repositoryFiles.filter(file => file.section === section);
        if (!entries.length) continue;
        let groupEntry = previousGroups.get(key);
        const headingText = `${label} · ${entries.length}`;
        if (!groupEntry?.group) {
          const group = node("section", "session-tools-file-group"),
            title = node("h3");
          const body = node("div", "session-tools-file-group-body");
          body.id = `session-tools-group-${navigationOwner}-${p.number}-${p.groups.size}`;
          const toggle = control(
            "",
            headingText,
            () => {
              if (store.state.project !== p || hooks.isDisposed()) return;
              if (p.ui.query.trim()) {
                if (p.searchCollapsed.has(key)) p.searchCollapsed.delete(key);
                else p.searchCollapsed.add(key);
              } else p.ui.collapsed[key] = !p.ui.collapsed[key];
              applyFold(p, key);
              p.ui.scrollTop = fileList.scrollTop;
              store.markViewChanged(p);
            },
            "session-tools-group-toggle",
          );
          toggle.setAttribute("aria-controls", body.id);
          const chevron = node("span", "session-tools-group-chevron", "›");
          chevron.setAttribute("aria-hidden", "true");
          const labelSpan = node("span", "session-tools-group-label", headingText);
          toggle.append(chevron, labelSpan);
          title.append(toggle);
          group.append(title, body);
          groupEntry = { group, toggle, labelSpan, body };
        } else {
          if (groupEntry.labelSpan && groupEntry.labelSpan.textContent !== headingText) groupEntry.labelSpan.textContent = headingText;
          if (groupEntry.toggle.title !== headingText) groupEntry.toggle.title = headingText;
          if (groupEntry.toggle.getAttribute("aria-label") !== headingText) groupEntry.toggle.setAttribute("aria-label", headingText);
        }
        p.groups.set(key, groupEntry);
        applyFold(p, key);
        const bodyChildren = [];
        for (const file of entries) {
          const fileKey = detailKey(file);
          const fileSig = JSON.stringify([
            label,
            file.path,
            file.oldPath || "",
            file.status || "",
            file.section || "",
            file.repository || "",
          ]);
          let button = previousButtons.get(fileKey);
          // 单个文件变动触发 revision 更新时，按 fileKey 原位复用未变动文件按钮，消除其他文件上的 hover 高亮闪烁。
          if (!button) {
            const openChangeItem = () => {
              const currentFile = button._changeFile || file;
              if (!store.ownsProject(p)) return;
              if (embedded?.onOpenChange) embedded.onOpenChange(currentFile, p.list);
              else void loadDetail(currentFile);
            };
            button = control(
              "",
              `${label}：${displayedPath(file)}`,
              event => {
                const suppressedUntil = Number(button.dataset?.workspaceFileClickSuppressedUntil) || 0;
                if (suppressedUntil > Date.now()) {
                  delete button.dataset.workspaceFileClickSuppressedUntil;
                  event?.preventDefault?.();
                  return;
                }
                openChangeItem();
              },
              "session-tools-file",
            );
            // 用户要求“变更”右键/手机长按使用会话同款右键菜单，独立预览仍保留仓库及暂存分区，不把多仓库同名文件替换成工作区文件预览。
            if (typeof onFileContextMenu === "function") {
              let press = null;
              let lastLongPressOpenedAt = 0;
              const cancelPress = (suppressClick = false) => {
                if (!press) return;
                clearTimeout(press.timer);
                press.controller?.abort();
                if (typeof activePressCleanups !== "undefined") activePressCleanups.delete(press.cleanup);
                if ((suppressClick || press.opened) && button.dataset) {
                  button.dataset.workspaceFileClickSuppressedUntil = String(Date.now() + 1200);
                }
                press = null;
              };
              const buildChangeMenuPayload = () => {
                const currentFile = button._changeFile || file;
                if (!store.ownsProject(p)) return null;
                const repo = currentFile.repository || "";
                const repoInfo = (p.list?.repositories || []).find(item => (item.path || "") === repo);
                return {
                  kind: "change",
                  path: currentFile.path,
                  status: currentFile.status || "",
                  section: currentFile.section,
                  repository: repo,
                  root: p.list?.root || "",
                  repositoryRoot: repoInfo?.root || "",
                  open: openChangeItem,
                };
              };
              let hoverPrefetchTimer = null;
              const clearHoverPrefetch = () => {
                if (hoverPrefetchTimer !== null) {
                  clearTimeout(hoverPrefetchTimer);
                  hoverPrefetchTimer = null;
                }
              };
              const prefetchChangeMenu = () => {
                if (typeof onFileContextMenu.prefetch !== "function" || !button.isConnected) return;
                const payload = buildChangeMenuPayload();
                if (payload) void onFileContextMenu.prefetch(payload, { ...getContext() });
              };
              const openChangeMenu = event => {
                clearHoverPrefetch();
                const payload = buildChangeMenuPayload();
                if (!payload) return;
                onFileContextMenu(event, payload, { ...getContext() });
              };
              // 与正文文件链接、文件树一致：鼠标短暂停留 60ms 防抖预热变更能力，pointerleave 立即取消。
              button.addEventListener("pointerenter", event => {
                if (event.pointerType !== "mouse" || typeof onFileContextMenu.prefetch !== "function") return;
                clearHoverPrefetch();
                hoverPrefetchTimer = setTimeout(() => {
                  hoverPrefetchTimer = null;
                  prefetchChangeMenu();
                }, 60);
              });
              button.addEventListener("pointerleave", clearHoverPrefetch);
              button.addEventListener("pointerdown", event => {
                if (event.button === 2) {
                  clearHoverPrefetch();
                  prefetchChangeMenu();
                  return;
                }
                if (event.isPrimary === false || event.button !== 0 || !["touch", "pen"].includes(event.pointerType)) return;
                cancelPress(false);
                if (button.dataset) delete button.dataset.workspaceFileClickSuppressedUntil;
                prefetchChangeMenu();
                const controller = typeof AbortController === "function" ? new AbortController() : null;
                const cleanup = () => cancelPress(false);
                const current = (press = {
                  pointerId: event.pointerId,
                  x: event.clientX,
                  y: event.clientY,
                  opened: false,
                  controller,
                  cleanup,
                  timer: setTimeout(() => {
                    if (press !== current) return;
                    if (!button.isConnected || button.closest?.("[hidden]") || button.closest?.("[inert]")) {
                      cancelPress(false);
                      return;
                    }
                    current.opened = true;
                    lastLongPressOpenedAt = Date.now();
                    if (button.dataset) button.dataset.workspaceFileClickSuppressedUntil = String(lastLongPressOpenedAt + 1200);
                    openChangeMenu({
                      currentTarget: button,
                      clientX: current.x,
                      clientY: current.y,
                      preventDefault() {},
                      stopPropagation() {},
                    });
                  }, 500),
                });
                if (typeof activePressCleanups !== "undefined") activePressCleanups.add(cleanup);
                if (controller && typeof window !== "undefined" && typeof window.addEventListener === "function") {
                  window.addEventListener(
                    "scroll",
                    () => {
                      if (!current.opened || !button.isConnected || button.closest?.("[hidden]") || button.closest?.("[inert]"))
                        cancelPress(false);
                    },
                    { capture: true, signal: controller.signal },
                  );
                }
              });
              button.addEventListener("pointermove", event => {
                if (press && event.pointerId === press.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10)
                  cancelPress(false);
              });
              button.addEventListener("pointerup", event => {
                if (!press || event.pointerId !== press.pointerId) return;
                if (press.opened) {
                  event.preventDefault();
                  event.stopImmediatePropagation?.();
                }
                cancelPress(press.opened);
              });
              button.addEventListener("pointercancel", () => cancelPress(false));
              button.addEventListener("contextmenu", event => {
                const alreadyOpened = !!press?.opened || Date.now() - lastLongPressOpenedAt < 800;
                cancelPress(alreadyOpened);
                if (alreadyOpened) {
                  event.preventDefault();
                  event.stopPropagation();
                  return;
                }
                openChangeMenu(event);
              });
              button.addEventListener("keydown", event => {
                if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                  cancelPress(false);
                  openChangeMenu(event);
                }
              });
            }
          }
          button._changeFile = file;
          if (button._changeFileSig !== fileSig) {
            button._changeFileSig = fileSig;
            const accessible = `${label}：${displayedPath(file)}`;
            button.title = accessible;
            button.setAttribute("aria-label", accessible);
            const parts = fileParts(file),
              copy = node("span", "session-tools-file-copy");
            const directory = file.oldPath ? `${parts.directory} · 原路径：${displayWorkspacePath(file.oldPath)}` : parts.directory;
            copy.append(node("strong", "session-tools-file-name", parts.name), node("span", "session-tools-file-directory", directory));
            copy.title = file.oldPath ? `${displayWorkspacePath(file.oldPath)} → ${displayedPath(file)}` : displayedPath(file);
            const badge = node("span", "session-tools-file-status", statusLabel(file.status));
            badge.setAttribute("data-status", file.status);
            button.replaceChildren(
              node("span", "session-tools-file-icon", "▤"),
              copy,
              badge,
              node("span", "session-tools-file-chevron", "›"),
            );
          }
          p.buttons.set(fileKey, button);
          bodyChildren.push(button);
        }
        reconcileDomChildren(groupEntry.body, bodyChildren);
        if (useRepoSection) repoChildren.push(groupEntry.group);
        else listChildren.push(groupEntry.group);
      }
      if (useRepoSection) {
        reconcileDomChildren(repoEntry.section, repoChildren);
        listChildren.push(repoEntry.section);
      }
    }
    p.repos = nextRepos;
    reconcileDomChildren(p.listView, listChildren);
    p.ui.scrollTop = scrollTop;
    if (store.state.project === p) {
      attachList(p);
      if (anchor && p.buttons.has(anchor[0]))
        fileList.scrollTop += p.buttons.get(anchor[0]).getBoundingClientRect().top - fileList.getBoundingClientRect().top - anchorOffset;
      p.ui.scrollTop = fileList.scrollTop;
      if (focused && document.activeElement !== p.buttons.get(focused)) p.buttons.get(focused)?.focus({ preventScroll: true });
    }
  }

  function setDetailNotice(message, failed = false) {
    status(detailNotice, message, failed);
    detailNotice.hidden = !message;
  }

  function clearDetailControls() {
    detailControls.hidden = true;
    diffStats.replaceChildren();
    wrapButton.hidden = false;
    wrapButton.disabled = false;
    wrapButtonSkel.hidden = true;
  }

  function detailAnchor() {
    const top = detail.getBoundingClientRect().top;
    const row = [...detail.querySelectorAll(".session-tools-diff-line")].find(row => row.getBoundingClientRect().bottom > top);
    return row
      ? {
          text: row.querySelector("code")?.textContent,
          number: Number(row.querySelector(".session-tools-line-number")?.textContent),
          offset: row.getBoundingClientRect().top - top,
        }
      : null;
  }

  function restoreDetailAnchor(anchor) {
    const candidates = [...detail.querySelectorAll(".session-tools-diff-line")].filter(
      row => row.querySelector("code")?.textContent === anchor.text,
    );
    candidates.sort(
      (a, b) =>
        Math.abs(Number(a.querySelector(".session-tools-line-number")?.textContent) - anchor.number) -
        Math.abs(Number(b.querySelector(".session-tools-line-number")?.textContent) - anchor.number),
    );
    if (candidates[0]) detail.scrollTop += candidates[0].getBoundingClientRect().top - detail.getBoundingClientRect().top - anchor.offset;
  }

  function showDetailSkeleton() {
    // 遵循 DESIGN.md 第 26/28/101 条与用户要求：首次读取文件差异时保持工具栏占位高度并渲染纯骨架（右侧换行按钮同步以骨架块占位，不同行混搭），
    // 避免先隐藏工具栏再突然弹出顶推代码正文，也不在上方重复显示“正在读取文件差异…”。
    saveDetailScroll();
    store.state.detailRecord = null;
    detailControls.hidden = false;
    const statSkel = node("span", "ui-skel");
    if (statSkel.style) {
      statSkel.style.width = "56px";
      statSkel.style.height = "13px";
    }
    diffStats.replaceChildren(statSkel);
    wrapButton.hidden = true;
    wrapButton.disabled = true;
    wrapButtonSkel.hidden = false;
    const diffSkel = node("div", "session-tools-diff-skeleton");
    diffSkel.setAttribute("aria-hidden", "true");
    for (const w of ["65%", "48%", "86%", "92%", "54%"]) {
      const line = node("span", "ui-skel");
      if (line.style) {
        line.style.width = w;
        line.style.height = "12px";
      }
      diffSkel.append(line);
    }
    detail.replaceChildren(diffSkel);
    setDetailNotice("");
  }

  function scrollDiffToLine(line) {
    if (!Number.isSafeInteger(line) || line <= 0) return;
    const row =
      detail.querySelector(`.session-tools-diff-line[data-new-line="${line}"]`) ||
      detail.querySelector(`.session-tools-diff-line[data-old-line="${line}"]`);
    if (!row) return;
    row.scrollIntoView?.({ block: "center", behavior: "smooth" });
    row.classList.remove("quote-locate-pulse");
    void row.offsetWidth;
    row.classList.add("quote-locate-pulse");
    window.setTimeout(() => row.classList.remove("quote-locate-pulse"), 1600);
  }

  function renderDiff(diff, host) {
    if (!diff) {
      host.append(node("p", "session-tools-status", "没有可显示的文本差异。"));
      return null;
    }
    const output = node("div", "session-tools-diff");
    output.tabIndex = 0;
    output.setAttribute("aria-label", "文本差异，可横向滚动");
    // OPT-011：向 Diff 容器与每行挂载结构化路径、分区、仓库及独立旧/新行号，避免跨删增选区行号跳变。
    const currentFile = store.state.selectedFile;
    if (currentFile?.path) {
      output.dataset.quoteFilePath = currentFile.repository ? `${currentFile.repository}/${currentFile.path}` : currentFile.path;
    }
    if (currentFile?.section) output.dataset.quoteDiffSection = currentFile.section;
    if (currentFile?.repository) output.dataset.quoteDiffRepo = currentFile.repository;
    const diffCtx = getContext?.() || {};
    if (typeof diffCtx.threadId === "string" && diffCtx.threadId) {
      output.dataset.quoteSourceThreadId = diffCtx.threadId;
    }
    let before = null,
      after = null,
      additions = 0,
      deletions = 0,
      lineNumberDigits = 2;
    const lines = String(diff).split("\n");
    if (lines.at(-1) === "") lines.pop();
    const fragment = document.createDocumentFragment();
    for (const line of lines) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      let kind = "meta",
        lineNumber = "",
        oldLineNum = null,
        newLineNum = null;
      if (hunk) {
        before = Number(hunk[1]);
        after = Number(hunk[2]);
        kind = "hunk";
      } else if (before !== null && line.startsWith("+")) {
        kind = "add";
        newLineNum = after;
        lineNumber = String(after++);
        ++additions;
      } else if (before !== null && line.startsWith("-")) {
        kind = "delete";
        oldLineNum = before;
        lineNumber = String(before++);
        ++deletions;
      } else if (before !== null && line.startsWith(" ")) {
        kind = "context";
        oldLineNum = before++;
        newLineNum = after;
        lineNumber = String(after++);
      }
      const row = node("div", `session-tools-diff-line ${kind}`);
      row.dataset.diffKind = kind;
      if (oldLineNum !== null) row.dataset.oldLine = String(oldLineNum);
      if (newLineNum !== null) row.dataset.newLine = String(newLineNum);
      if (lineNumber) {
        lineNumberDigits = Math.max(lineNumberDigits, lineNumber.length);
        row.append(node("span", "session-tools-line-number", lineNumber));
      }
      row.append(node("code", "", line));
      fragment.append(row);
    }
    output.style.setProperty("--line-number-width", `${lineNumberDigits + 1.2}ch`);
    output.append(fragment);
    host.append(output);
    return [node("span", "session-tools-additions", `+${additions}`), node("span", "session-tools-deletions", `−${deletions}`)];
  }

  function renderImages(result, file, host) {
    const comparison = node("div", "session-tools-image-comparison");
    for (const [side, label] of [
      ["before", "修改前"],
      ["after", "修改后"],
    ]) {
      const value = result[side];
      const source = safeInlineImageSource(value?.dataUrl, { allowSvg: true });
      const figure = node("figure");
      figure.append(node("figcaption", "", label));
      if (value?.exists === false) figure.append(node("p", "session-tools-empty", "此侧不存在文件"));
      else if (imageSource(value?.dataUrl) && source) {
        const link = node("a", "session-tools-image-link");
        link.href = source;
        const image = node("img");
        image.alt = `${displayWorkspacePath(file.path)} · ${label}`;
        image.src = source;
        link.append(image);
        link.addEventListener("click", event => {
          event.preventDefault();
          event.stopPropagation();
          closeImagePreview();
          activeImagePreview = openImagePreview?.(link, image) || null;
        });
        image.addEventListener(
          "error",
          () => {
            link.replaceWith(node("p", "session-tools-status error-text", "图片无法解码，请刷新后重试。"));
          },
          { once: true },
        );
        figure.append(link, node("small", "muted", `${value.mime || "图片"} · ${byteSize(value.size)}`));
      } else figure.append(node("p", "session-tools-status", "图片预览不可用，可能超出读取大小限制。"));
      comparison.append(figure);
    }
    host.append(comparison);
  }

  function renderMetadata(result, host) {
    for (const [side, label] of [
      ["before", "修改前"],
      ["after", "修改后"],
    ]) {
      const value = result[side];
      if (!value) continue;
      host.append(
        node(
          "p",
          "session-tools-hint",
          value.exists === false
            ? `${label}：文件不存在`
            : `${label}：${value.mime || value.type || "二进制文件"} · ${byteSize(value.size)}`,
        ),
      );
    }
  }

  function paintDetail(record, file) {
    const previousRecord = store.state.detailRecord;
    const sameFile =
      previousRecord &&
      previousRecord !== record &&
      previousRecord.response.root === record.response.root &&
      detailKey(previousRecord.response) === detailKey(record.response);
    const anchor = sameFile ? detailAnchor() : null;
    if (previousRecord !== record) saveDetailScroll();
    if (sameFile) {
      record.scrollTop = previousRecord.scrollTop;
      record.scrollLeft = previousRecord.scrollLeft;
    }
    record.used = Date.now();
    if (record.response.git) setWorkspaceBranch(detailLocation.branch, record.response.git);
    if (!record.view) {
      const result = record.response,
        view = node("div", "session-tools-detail-content");
      if (result.truncated) view.append(node("p", "session-tools-warning", result.message || "文件较大，差异或预览已截断。"));
      else if (result.message && ["text", "image"].includes(result.kind)) view.append(node("p", "session-tools-hint", result.message));
      if (result.kind === "text") record.stats = renderDiff(result.diff || "", view);
      else if (result.kind === "image") renderImages(result, file, view);
      else {
        view.append(
          node(
            "p",
            "session-tools-status",
            result.message || (result.kind === "binary" ? "二进制文件，无法进行文本比较。" : "该文件类型暂不支持预览。"),
          ),
        );
        renderMetadata(result, view);
      }
      record.view = view;
    }
    if (detail.firstElementChild !== record.view) {
      detail.replaceChildren(record.view);
      detail.scrollTop = record.scrollTop;
      const output = record.view.querySelector(".session-tools-diff");
      if (output) output.scrollLeft = record.scrollLeft;
      diffStats.replaceChildren(...(record.stats || []));
      wrapButton.hidden = false;
      wrapButton.disabled = false;
      wrapButtonSkel.hidden = true;
      detailControls.hidden = !record.stats;
      if (anchor) restoreDetailAnchor(anchor);
    }
    store.state.detailRecord = record;
    store.trimMemory();
  }

  async function loadDetail(file, { recordHistory = true, background = false, fresh = false, targetLine = null } = {}) {
    const p = store.state.project;
    if (hooks.isDisposed() || !store.state.authorized || !p) return;
    file = p.list?.files.find(entry => detailKey(entry) === detailKey(file));
    if (!file) return;
    store.saveCurrentView();
    const { epoch, controller } = store.beginDetailRequest();
    const generation = p.generation,
      id = detailKey(file);
    const signature = JSON.stringify([file.status, file.oldPath || ""]);
    const current = () =>
      !hooks.isDisposed() &&
      store.state.authorized &&
      hooks.isOpened() &&
      hooks.isDetailVisible() &&
      store.ownsProject(p) &&
      p.generation === generation &&
      epoch === store.state.detailEpoch &&
      !controller.signal.aborted;
    if (!hooks.isDetailVisible() || !store.state.selectedFile || detailKey(store.state.selectedFile) !== id) detailControlsScroll.reset();
    if (!store.state.selectedFile || detailKey(store.state.selectedFile) !== id) store.state.deferredDetail = null;
    store.state.selectedFile = file;
    const parts = fileParts(file);
    detailTitle.textContent = parts.name;
    detailTitle.title = displayedPath(file);
    const repository = p.list?.repositories?.find(repository => repository.path === (file.repository || ""));
    detailLocation.set(file.repository ? `${file.repository} / ${parts.directory}` : parts.directory, repository?.git || p.list?.git);
    let cached = p.details.get(id);
    if (cached && cached.response.root !== p.list.root) {
      p.details.delete(id);
      p.detailIds.delete(id);
      store.mutation(p, "workspace-detail", JSON.stringify([p.id, id]), "remove");
      cached = null;
    }
    if (cached) {
      if (!background) paintDetail(cached, file);
      setDetailNotice("");
    } else {
      showDetailSkeleton();
    }
    if (!background) hooks.showDetail({ recordHistory });
    try {
      if (!cached && p.allowRestore) {
        const saved = await store.readStore(p, "workspace-detail", JSON.stringify([p.id, id]));
        if (!current()) return;
        const response = validStored(saved, p, "workspace-detail", id) && detailResponse(saved.response, file);
        if (response && response.root === p.list?.root) {
          cached = store.rememberDetail(p, file, response, false);
          paintDetail(cached, file);
          setDetailNotice("");
        } else if (saved) store.mutation(p, "workspace-detail", JSON.stringify([p.id, id]), "remove");
      }
      if (!current()) return;
      const payload = {
        ...p.target,
        ...store.livePayload(fresh),
        path: file.path,
        section: file.section,
        ...(file.repository != null ? { repository: file.repository } : {}),
      };
      let result = await store.request(
        "/api/workspace/change",
        { ...payload, ...(cached ? { ifRevision: cached.response.revision } : {}) },
        controller.signal,
      );
      if (!current()) return;
      store.observeLive(result);
      if (validRoot(result?.root) && result.root !== p.list?.root) {
        store.invalidateProject(p, "工作目录已变化，请返回列表后重新打开文件。");
        setDetailNotice("工作目录已变化，请返回列表后重新打开文件。", true);
        void store.refreshChanges();
        return;
      }
      const latestFile = p.list?.files.find(entry => detailKey(entry) === id);
      if (!latestFile) {
        store.forgetDetail(p, id);
        return;
      }
      if (JSON.stringify([latestFile.status, latestFile.oldPath || ""]) !== signature) {
        void loadDetail(latestFile, { recordHistory: false });
        return;
      }
      if (result?.notModified === true) {
        if (cached && result.revision === cached.response.revision && result.root === cached.response.root && result.root === p.list.root) {
          setDetailNotice("");
          if (targetLine) scrollDiffToLine(targetLine);
          return;
        }
        result = await store.request("/api/workspace/change", payload, controller.signal);
        if (!current()) return;
      }
      const response = detailResponse(result, file);
      if (!response) throw new Error("文件差异响应无效，请重新打开文件。");
      if (response.root !== p.list?.root) {
        store.invalidateProject(p, "工作目录已变化，请返回列表后重新打开文件。");
        setDetailNotice("工作目录已变化，请返回列表后重新打开文件。", true);
        void store.refreshChanges();
        return;
      }
      saveDetailScroll();
      const record = store.rememberDetail(p, file, response);
      if (store.readingSelection(detail)) store.state.deferredDetail = { p, file, record };
      else {
        paintDetail(record, file);
        setDetailNotice("");
        if (targetLine) scrollDiffToLine(targetLine);
      }
    } catch (error) {
      if (error?.name === "AbortError" || !current()) return;
      if (error.code === 409 && error.message === "该文件的变更状态已更新，请刷新变更列表") {
        if (!store.readingSelection(detail)) store.forgetDetail(p, id);
        store.scheduleLive(350, true);
      } else if ([403, 404, 409, 422].includes(error.code)) {
        store.invalidateProject(p, `读取差异失败：${error.message}`);
        setDetailNotice(`读取差异失败：${error.message}`, true);
      } else if (cached && p.details.get(id) === cached) {
        setDetailNotice(`正在显示上次缓存：${error.message}`, true);
      } else {
        clearDetailControls();
        setDetailNotice(`读取差异失败：${error.message}`, true);
        detail.replaceChildren(
          createButton({
            label: "重试",
            ariaLabel: "重新读取该文件差异",
            variant: "text",
            size: "sm",
            onClick: () => void loadDetail(file),
          }),
        );
      }
    } finally {
      store.finishDetailRequest(controller);
    }
  }

  return {
    getWrapDiff: () => wrapDiff,
    toggleWrapDiff,
    closeImagePreview,
    clearActiveLongPresses,
    clearFileTriggers,
    getFileTrigger,
    saveListScroll,
    saveDetailScroll,
    attachList,
    searchFiles,
    renderFiles,
    setDetailNotice,
    clearDetailControls,
    showDetailSkeleton,
    paintDetail,
    loadDetail,
    dispose() {
      closeImagePreview();
      clearActiveLongPresses();
      fileTriggers.clear();
    },
  };
}
