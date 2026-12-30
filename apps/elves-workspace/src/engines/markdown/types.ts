// Elves NSH 5 算法增量 Markdown 引擎核心类型定义（零 DOM 依赖；建于 marked@18.1.1 + dompurify@3.4.17 之上）

import type { Token } from "marked";
import type { RemoteImageAssetLike, RemoteVideoAssetLike } from "./attachments";
import type {
  CreateDOMPurifyFn,
  ImplicitFileVerdict,
  InlineQuoteInputLike,
  MarkdownRenderOptions,
  MarkdownRendererInstance,
  SkillDescriptorLike,
} from "./markdownRenderer";

export type { ImplicitFileVerdict, InlineQuoteInputLike, MarkdownRenderOptions, SkillDescriptorLike };

/**
 * NSH Algorithm ⑤: CodeParts 不可变代码行分桶（256 行 / 16 行 / <16 行尾部余行）。
 * - majorBuckets：每桶固定 256 行；
 * - minorBuckets：每桶固定 16 行（最多 15 桶）；
 * - tailLines：< 16 行活跃尾部完整行。
 */
export interface CodeLineBucket {
  readonly startLine: number;
  readonly lines: readonly string[];
  readonly text: string;
}

export interface CodeParts {
  readonly majorBuckets: readonly CodeLineBucket[];
  readonly minorBuckets: readonly CodeLineBucket[];
  readonly tailLines: readonly string[];
  readonly totalLines: number;
}

/**
 * NSH Algorithm ②: CodePrefix（PR #4216）顶层围栏代码块检查点状态。
 */
export interface CodeFenceState {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly marker: "`" | "~";
  readonly fenceLength: number;
  readonly info: string;
  readonly rawLanguage: string;
  readonly safeDataCodeLang: string;
  readonly language: string;
  readonly closed: boolean;
  readonly isMermaid: boolean;
  readonly raw: string;
  readonly codeText: string;
  readonly committedLines: readonly string[];
  readonly partialTailLine: string | null;
  readonly codeParts: CodeParts;
}

/**
 * NSH Algorithm ③: TablePrefix 不可变表格行（由 marked + DOMPurify 单行产出，对象引用 === 严格复用）。
 */
export interface TableRowBlock {
  readonly id: string;
  readonly raw: string;
  /** 完整 <tr>...</tr>\n 片段（与 marked 输出逐字节一致） */
  readonly trHtml: string;
  /** <tr> 内部 DOMPurify 净化后的 <td>...</td> 单元格 HTML */
  readonly trInnerHtml: string;
}

export interface TablePrefixState {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly colCount: number;
  readonly headerLine: string;
  readonly delimLine: string;
  /** <thead> 内部 DOMPurify 净化后的 <tr>...</tr> HTML */
  readonly theadInnerHtml: string;
  /** 完整 <thead>\n...\n</thead>\n 片段 */
  readonly theadHtml: string;
  readonly committedRows: readonly TableRowBlock[];
  readonly activeRow: TableRowBlock | null;
  readonly raw: string;
}

export type MarkdownBlockKind = "html" | "code" | "table";

export interface HtmlMarkdownBlock {
  readonly id: string;
  readonly kind: "html";
  readonly tokenType: string;
  readonly raw: string;
  /** 未裁剪的 DOMPurify 净化 HTML（直接拼接等于 markdown() 全文输出） */
  readonly rawHtml: string;
  /** 去掉首尾空白后的 DOMPurify 净化 HTML（供块级容器挂载） */
  readonly html: string;
}

export interface CodeMarkdownBlock {
  readonly id: string;
  readonly kind: "code";
  readonly tokenType: "code";
  readonly raw: string;
  readonly rawHtml: string;
  readonly html: string;
  readonly rawLanguage: string;
  readonly safeDataCodeLang: string;
  readonly language: string;
  readonly closed: boolean;
  readonly isMermaid: boolean;
  readonly codeText: string;
  readonly committedLines: readonly string[];
  readonly partialTailLine: string | null;
  readonly codeParts: CodeParts;
}

export interface TableMarkdownBlock {
  readonly id: string;
  readonly kind: "table";
  readonly tokenType: "table";
  readonly raw: string;
  readonly rawHtml: string;
  readonly html: string;
  readonly theadInnerHtml: string;
  readonly committedRows: readonly TableRowBlock[];
  readonly activeRow: TableRowBlock | null;
  readonly closed: boolean;
}

export type MarkdownBlock = HtmlMarkdownBlock | CodeMarkdownBlock | TableMarkdownBlock;

export interface IncrementalMarkdownEngineOptions extends MarkdownRenderOptions {
  readonly remoteImages?: readonly RemoteImageAssetLike[];
  readonly remoteVideos?: readonly RemoteVideoAssetLike[];
  /** UI-043：流式态未闭合反引号挂起隐式文件链接升级（MarkdownView 传 true，默认 false 保持旧单测逐字节一致） */
  readonly deferUnclosedCodeFileLink?: boolean;
  /** 可选外部注入渲染器实例（用于单测或复用共享渲染器） */
  readonly renderer?: MarkdownRendererInstance;
  /** 可选外部注入 DOMPurify 工厂（用于 Node 单元测试校验 hook） */
  readonly createDOMPurify?: CreateDOMPurifyFn;
}

export interface IncrementalUpdateOptions {
  readonly streaming?: boolean;
}

export interface IncrementalMarkdownStats {
  /** 累计送入 marked lexer 分词的字符总数（核心 OPT-027 验收指标） */
  readonly totalLexedChars: number;
  /** 本次 update 送入 marked lexer 的字符数 */
  readonly lastUpdateLexedChars: number;
  /** 触发全文退回重算的次数 */
  readonly fullReparseCount: number;
  /** 命中 CodePrefix 快路径的更新次数 */
  readonly codePrefixHits: number;
  /** 命中 TablePrefix 快路径的更新次数 */
  readonly tablePrefixHits: number;
  /** 命中边界前缀复用的更新次数 */
  readonly prefixReuseHits: number;
}

export interface IncrementalMarkdownSnapshot {
  readonly settledBlocks: readonly MarkdownBlock[];
  readonly tailBlocks: readonly MarkdownBlock[];
  readonly blocks: readonly MarkdownBlock[];
  readonly boundary: number;
  readonly hasDefinitions: boolean;
  readonly source: string;
  readonly effectiveText: string;
  readonly streaming: boolean;
  readonly stats: IncrementalMarkdownStats;
}

export interface LongDocumentParseProgress {
  readonly snapshot: IncrementalMarkdownSnapshot;
  readonly cursor: number;
  readonly totalLength: number;
  readonly done: boolean;
}

export interface IncrementalMarkdownEngine {
  renderFileToken(id: string, token: Token, links: Record<string, { href: string | null; title: string | null }>): MarkdownBlock;
  update(nextText: string, options?: IncrementalUpdateOptions): IncrementalMarkdownSnapshot;
  /** 供大 Markdown 文件（OPT-029 fileDocument:true）按安全空行分片分段解析首屏与后续块 */
  beginLongParse(fullText: string, chunkSizeChars?: number): LongDocumentParseProgress;
  stepLongParse(budgetMs?: number, now?: () => number): LongDocumentParseProgress;
  getSnapshot(): IncrementalMarkdownSnapshot;
  getStats(): IncrementalMarkdownStats;
  reset(): void;
}
