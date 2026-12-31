import { type ReactNode, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { IncrementalMarkdownEngine, MarkdownBlock } from "../../engines/markdown/types";
import { type ComputeTarget, workerRuntime } from "../runtime/workerRuntime";
import { observeSharedDeferredPageEndpoints } from "./deferredPageObserver";
import type { DocumentPage } from "./documentModel";

let sequence = 0;
function nextDocumentInstanceId(): number {
  sequence += 1;
  return sequence;
}
const KNOWN_WORKER_DOCUMENT_LIMIT = 4;
const knownWorkerDocumentKeys = new Set<string>();
let knownWorkerAuthEpochKey = "";

function syncKnownWorkerAuthEpoch(epochKey: string): void {
  if (epochKey === knownWorkerAuthEpochKey) return;
  knownWorkerAuthEpochKey = epochKey;
  knownWorkerDocumentKeys.clear();
}

function hasKnownWorkerDocumentKey(epochKey: string, docKey: string): boolean {
  syncKnownWorkerAuthEpoch(epochKey);
  return knownWorkerDocumentKeys.has(docKey);
}

function rememberWorkerDocumentKey(epochKey: string, docKey: string): void {
  syncKnownWorkerAuthEpoch(epochKey);
  knownWorkerDocumentKeys.delete(docKey);
  knownWorkerDocumentKeys.add(docKey);
  while (knownWorkerDocumentKeys.size > KNOWN_WORKER_DOCUMENT_LIMIT) {
    const oldest = knownWorkerDocumentKeys.values().next().value;
    if (oldest === undefined) break;
    knownWorkerDocumentKeys.delete(oldest);
  }
}

function hashDocumentSourceKey(text: string): string {
  let primary = 2166136261;
  let secondary = 2654435761;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    primary = Math.imul(primary ^ unit, 16777619);
    secondary = Math.imul(secondary ^ (unit + (index & 0xff)), 2246822519);
  }
  const hi = ((primary ^ (primary >>> 16)) >>> 0).toString(36);
  const lo = ((secondary ^ (secondary >>> 15)) >>> 0).toString(36);
  return `${text.length}:${hi}:${lo}`;
}

interface DocumentProps {
  text: string;
  target?: ComputeTarget;
  visible: boolean;
  engine: IncrementalMarkdownEngine;
  pageSize: number;
  margin: string;
  renderBlock: (block: MarkdownBlock) => ReactNode;
  onFailure: () => void;
  onReady?: () => void;
}

interface VisibilityBus {
  readonly isVisible: () => boolean;
  readonly setVisible: (next: boolean) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

function createVisibilityBus(initialVisible: boolean): VisibilityBus {
  let current = initialVisible;
  const listeners = new Set<() => void>();
  return {
    isVisible: () => current,
    setVisible: (next: boolean) => {
      if (current === next) return;
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function createDocument(instanceId: number, text: string, target: ComputeTarget | undefined, size: number, engine: IncrementalMarkdownEngine) {
  const key = hashDocumentSourceKey(text);
  const owner = target ?? { authEpoch: workerRuntime.authEpoch, scopeKey: "file", targetId: `doc:${instanceId}`, revision: key };
  let links: DocumentPage["links"];
  const read = async (start: number, signal: AbortSignal) => {
    const epochKey = `${workerRuntime.authEpoch}:${target?.authEpoch ?? 0}`;
    const request = (includeSource: boolean) =>
      workerRuntime.run<DocumentPage | null>(
        "document",
        owner,
        start === 0 ? 0 : 1,
        { key, authEpoch: epochKey, start, size, text: includeSource ? text : undefined },
        signal,
      );
    // 卸载保留最近 4 份文档指纹于 Worker LRU；二次重开命中已知指纹时先零拷贝读缓存，Worker 空闲回收或驱逐后仅补发一次源文本。
    const cacheFirst = start > 0 || hasKnownWorkerDocumentKey(epochKey, key);
    const page = (await request(!cacheFirst)) ?? (cacheFirst ? await request(true) : null);
    signal.throwIfAborted();
    if (!page) throw new Error("文档索引不可用");
    rememberWorkerDocumentKey(epochKey, key);
    if (start === 0) links = page.links;
    const blocks = page.tokens.map((token, i) => engine.renderFileToken(`${token.type}:${start + i + 1}`, token, links ?? {}));
    return { count: page.count, blocks };
  };
  return { instanceId, key, owner, read };
}

type Source = ReturnType<typeof createDocument>;
type Page = Awaited<ReturnType<Source["read"]>>;

// 阶段 3.7（空载热点 #1/#3）：DeferredPage 经 memo + visibilityBus 隔绝面板隐藏/展开时的 visible 抖动，
// 避免右侧 4 标签推栏收起/展开时触发 34 个分页与 200+ 已渲染 Markdown 块同步重渲染（420 组件）。
const DeferredPage = memo(function DeferredPage({
  source,
  start,
  length,
  visibilityBus,
  margin,
  onFailure,
  renderBlock,
}: Pick<DocumentProps, "margin" | "onFailure" | "renderBlock"> & {
  source: Source;
  start: number;
  length: number;
  visibilityBus: VisibilityBus;
}) {
  const [page, setPage] = useState<Page>();
  const first = useRef<HTMLDivElement | null>(null);
  const last = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (page || !first.current) return;
    let active = true;
    let unobserve: (() => void) | null = null;
    // 卸载时仅静默丢弃后续回包，不主动 abort 已进入 Worker 的轻量分页切片读：
    // 避免触发 workerRuntime.drop("document") 终止线程而意外销毁 4 槽指纹 LRU；授权变更仍由 workerRuntime.signal 统一中止。
    const load = () => {
      if (!active) return;
      void source
        .read(start, workerRuntime.signal)
        .then(result => {
          if (active) setPage(result);
        })
        .catch(error => {
          if (active && error.name !== "AbortError") onFailure();
        });
    };
    const syncObservation = () => {
      if (!active || !first.current) return;
      if (visibilityBus.isVisible()) {
        if (!unobserve) {
          const endpoints: Element[] = [first.current];
          if (last.current && last.current !== first.current) endpoints.push(last.current);
          unobserve = observeSharedDeferredPageEndpoints(endpoints, margin, start, load);
        }
      } else if (unobserve) {
        unobserve();
        unobserve = null;
      }
    };
    const unsubscribe = visibilityBus.subscribe(syncObservation);
    syncObservation();
    return () => {
      active = false;
      unsubscribe();
      unobserve?.();
    };
  }, [length, margin, onFailure, page, source, start, visibilityBus]);
  const renderedBlocks = useMemo(() => (page ? page.blocks.map(renderBlock) : null), [page, renderBlock]);
  if (renderedBlocks) return renderedBlocks;
  return Array.from({ length }, (_, i) => (
    <div
      key={start + i}
      ref={i === 0 ? first : i === length - 1 ? last : undefined}
      className="md-viewport-slot md-viewport-placeholder"
      data-block-id={`pending:${start + i}`}
    />
  ));
});

export function WorkerDocument({ text, target, visible, engine, pageSize, margin, renderBlock, onFailure, onReady }: DocumentProps) {
  const [instanceId] = useState(nextDocumentInstanceId);
  const [visibilityBus] = useState<VisibilityBus>(() => createVisibilityBus(visible));
  const source = useMemo(() => createDocument(instanceId, text, target, pageSize, engine), [instanceId, text, target, pageSize, engine]);
  const [opened, setOpened] = useState<{ source: Source; page: Page }>();
  const readyRef = useRef(onReady);
  useLayoutEffect(() => {
    readyRef.current = onReady;
  });
  useEffect(() => {
    visibilityBus.setVisible(visible);
  }, [visibilityBus, visible]);
  useLayoutEffect(() => {
    if (opened?.source === source) readyRef.current?.();
  }, [opened, source]);
  useEffect(() => {
    return () => {
      workerRuntime.cancelQueued("document", source.owner);
    };
  }, [source]);
  useEffect(() => {
    if (!visible || opened?.source === source) return;
    let active = true;
    // 使用 workerRuntime.signal 而非局部 AbortController，避免快速切签/关签终止共享 document.worker 连带清空其余 3 份文档 LRU。
    void source
      .read(0, workerRuntime.signal)
      .then(page => {
        if (active) setOpened({ source, page });
      })
      .catch(error => {
        if (active && error.name !== "AbortError") onFailure();
      });
    return () => {
      active = false;
    };
  }, [source, opened, onFailure, visible]);

  const renderedContent = useMemo(() => {
    if (opened?.source !== source) return null;
    const { page } = opened;
    const contents = page.blocks.map(renderBlock);
    for (let start = pageSize; start < page.count; start += pageSize) {
      contents.push(
        <DeferredPage
          key={`${source.instanceId}:${source.key}:${start}`}
          source={source}
          start={start}
          length={Math.min(pageSize, page.count - start)}
          visibilityBus={visibilityBus}
          margin={margin}
          renderBlock={renderBlock}
          onFailure={onFailure}
        />,
      );
    }
    return contents;
  }, [margin, onFailure, opened, pageSize, renderBlock, source, visibilityBus]);

  return renderedContent;
}
