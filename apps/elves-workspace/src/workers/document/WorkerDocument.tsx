import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { IncrementalMarkdownEngine, MarkdownBlock } from "../../engines/markdown/types";
import { type ComputeTarget, workerRuntime } from "../runtime/workerRuntime";
import type { DocumentPage } from "./documentModel";

let sequence = 0;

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

function createDocument(text: string, target: ComputeTarget | undefined, size: number, engine: IncrementalMarkdownEngine) {
  const id = ++sequence;
  const owner = target ?? { authEpoch: 0, scopeKey: "file", targetId: String(id), revision: String(id) };
  let links: DocumentPage["links"];
  const read = async (start: number, signal: AbortSignal) => {
    const request = (includeSource: boolean) =>
      workerRuntime.run<DocumentPage | null>("document", owner, start === 0 ? 0 : 1, { id, start, size, text: includeSource ? text : undefined }, signal);
    // 缓存因空闲回收或其他标签占用而失效时，仅补发一次本版本的源文本。
    const page = (await request(start === 0)) ?? (await request(true));
    signal.throwIfAborted();
    if (!page) throw new Error("文档索引不可用");
    if (start === 0) links = page.links;
    const blocks = page.tokens.map((token, i) => engine.renderFileToken(`${token.type}:${start + i + 1}`, token, links ?? {}));
    return { count: page.count, blocks };
  };
  return { id, read };
}

type Source = ReturnType<typeof createDocument>;
type Page = Awaited<ReturnType<Source["read"]>>;

function DeferredPage({
  source,
  start,
  length,
  visible,
  margin,
  onFailure,
  renderBlock,
}: Pick<DocumentProps, "visible" | "margin" | "onFailure" | "renderBlock"> & {
  source: Source;
  start: number;
  length: number;
}) {
  const [page, setPage] = useState<Page>();
  const first = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!visible || page || !first.current) return;
    const controller = new AbortController();
    const load = () => {
      void source
        .read(start, controller.signal)
        .then(result => {
          if (!controller.signal.aborted) setPage(result);
        })
        .catch(error => {
          if (!controller.signal.aborted && error.name !== "AbortError") onFailure();
        });
    };
    if (typeof IntersectionObserver === "undefined") {
      load();
      return () => controller.abort();
    }
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          observer.disconnect();
          load();
        }
      },
      { rootMargin: margin },
    );
    let node: Element | null = first.current;
    for (let i = 0; i < length && node; i++, node = node.nextElementSibling) observer.observe(node);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [length, margin, onFailure, page, source, start, visible]);
  if (page) return page.blocks.map(renderBlock);
  return Array.from({ length }, (_, i) => (
    <div key={start + i} ref={i === 0 ? first : undefined} className="md-viewport-slot md-viewport-placeholder" data-block-id={`pending:${start + i}`} />
  ));
}

export function WorkerDocument({ text, target, visible, engine, pageSize, margin, renderBlock, onFailure, onReady }: DocumentProps) {
  const source = useMemo(() => createDocument(text, target, pageSize, engine), [text, target, pageSize, engine]);
  useEffect(() => () => workerRuntime.discardDocument(source.id), [source]);
  const [opened, setOpened] = useState<{ source: Source; page: Page }>();
  const readyRef = useRef(onReady);
  readyRef.current = onReady;
  useLayoutEffect(() => {
    if (opened?.source === source) readyRef.current?.();
  }, [opened, source]);
  useEffect(() => {
    if (!visible || opened?.source === source) return;
    const controller = new AbortController();
    void source
      .read(0, controller.signal)
      .then(page => {
        if (!controller.signal.aborted) setOpened({ source, page });
      })
      .catch(error => {
        if (!controller.signal.aborted && error.name !== "AbortError") onFailure();
      });
    return () => controller.abort();
  }, [source, opened, onFailure, visible]);
  if (opened?.source !== source) return null;
  const { page } = opened;
  const contents = page.blocks.map(renderBlock);
  for (let start = pageSize; start < page.count; start += pageSize) {
    contents.push(
      <DeferredPage
        key={`${source.id}:${start}`}
        source={source}
        start={start}
        length={Math.min(pageSize, page.count - start)}
        visible={visible}
        margin={margin}
        renderBlock={renderBlock}
        onFailure={onFailure}
      />,
    );
  }
  return contents;
}
