import { Button, StateBlock, StateStage } from "@elves/ui";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { recordDiagnostic } from "../../../../assets/harness/diagnostics.js";

export interface WorkspaceErrorBoundaryProps {
  /** 当 resetKey 变化（如切换标签页、切换会话或刷新挂载）时自动清除已捕获的错误态 */
  readonly resetKey?: string | number | null;
  /** 错误降级区作用域标识，用于诊断日志与自动化验收定位 */
  readonly scopeLabel?: string;
  /** 降级提示标题 */
  readonly title?: string;
  /** 降级提示说明（未传时提供面向用户的默认恢复引导） */
  readonly description?: string;
  /** 紧凑模式（用于较窄的局部面板），默认使用 default 居中布局 */
  readonly compact?: boolean;
  /** 整页根级兜底模式（挂在非 Flex 根容器 #app 下时保留 100% 高度 4/6 线居中并避让系统安全区，防止手机端标题压住顶部状态栏） */
  readonly fullPage?: boolean;
  /** 可选关闭/返回动作（如关闭异常侧边标签或手机端返回主会话） */
  readonly onClose?: () => void;
  readonly closeLabel?: string;
  /** 可选整页刷新动作（仅根级兜底使用） */
  readonly onReloadPage?: () => void;
  /** 错误上报回调，供外层记录诊断日志 */
  readonly onError?: (error: Error, info: ErrorInfo) => void;
  readonly children: ReactNode;
}

interface WorkspaceErrorBoundaryState {
  readonly error: Error | null;
  readonly retryEpoch: number;
}

function summarizeBoundaryError(error: Error | null): string {
  const raw = typeof error?.message === "string" ? error.message.trim() : "";
  if (!raw) return "";
  return raw.length > 160 ? `${raw.slice(0, 160)}…` : raw;
}

/**
 * 工作区面板与根应用运行时错误边界：
 * - 隔离单个侧边会话、子智能体、文件/变更标签或根容器渲染异常，防止未捕获 React 错误卸载整个页面造成空白页；
 * - 复用 @elves/ui 的 StateStage / StateBlock / Button 语义组件（遵循 DESIGN.md，自动适配浅/深色主题与窄屏布局）；
 * - 始终通过 console.error 输出错误细节并触发 onError 回调，绝不静默吞错。
 */
export class WorkspaceErrorBoundary extends Component<WorkspaceErrorBoundaryProps, WorkspaceErrorBoundaryState> {
  constructor(props: WorkspaceErrorBoundaryProps) {
    super(props);
    this.state = { error: null, retryEpoch: 0 };
  }

  static getDerivedStateFromError(error: Error): Partial<WorkspaceErrorBoundaryState> {
    return { error };
  }

  override componentDidUpdate(prevProps: WorkspaceErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error !== null) {
      this.setState({ error: null });
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const scope = this.props.scopeLabel || "workspace";
    console.error(`[Elves][ErrorBoundary:${scope}] 捕获到组件渲染异常：`, error, info.componentStack);
    try {
      recordDiagnostic("react.error_boundary", {
        errorType: error?.name || "Error",
        phase: "failure",
      });
    } catch {
      /* 诊断上报失败不影响错误边界降级展示 */
    }
    this.props.onError?.(error, info);
  }

  private readonly handleRetry = () => {
    this.setState(prev => ({ error: null, retryEpoch: prev.retryEpoch + 1 }));
  };

  override render(): ReactNode {
    const { error, retryEpoch } = this.state;
    if (!error) {
      // 仅在发生过错误重试（retryEpoch > 0）时通过包装子树 key 强制重建子组件状态，首次正常渲染不增加额外节点。
      return retryEpoch > 0 ? (
        <div key={retryEpoch} className="contents">
          {this.props.children}
        </div>
      ) : (
        this.props.children
      );
    }

    const title = this.props.title ?? "视图渲染异常";
    const baseDesc = this.props.description ?? "当前视图遇到未预期的渲染错误，未影响其他会话。可点击重新加载恢复。";
    const summary = summarizeBoundaryError(error);
    const description = summary ? `${baseDesc}（${summary}）` : baseDesc;

    // 整页根级兜底（#app 非 Flex 容器）必须保留 StateStage 的 min-h-full 以启用 4:6 居中并叠加四边安全区，避免手机顶部状态栏压住标题；
    // 局部 Flex 槽位继续使用 min-h-0 flex-1，防止矮容器内撑破外层布局。
    const stageClassName = this.props.fullPage
      ? "min-h-full w-full overflow-y-auto pt-[max(16px,var(--safe-area-top,0px))] pr-[max(16px,var(--safe-area-right,0px))] pb-[max(16px,var(--safe-area-bottom,0px))] pl-[max(16px,var(--safe-area-left,0px))]"
      : "min-h-0 flex-1 overflow-y-auto px-4";

    return (
      <StateStage className={stageClassName} data-slot="workspace-error-boundary-fallback" data-boundary-scope={this.props.scopeLabel || "workspace"}>
        <StateBlock
          kind="error"
          density={this.props.compact ? "compact" : "default"}
          title={title}
          description={description}
          actions={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={this.handleRetry}>
                重新加载
              </Button>
              {this.props.onClose ? (
                <Button type="button" variant="ghost" size="sm" onClick={this.props.onClose}>
                  {this.props.closeLabel ?? "关闭标签"}
                </Button>
              ) : null}
              {this.props.onReloadPage ? (
                <Button type="button" variant="ghost" size="sm" onClick={this.props.onReloadPage}>
                  刷新页面
                </Button>
              ) : null}
            </div>
          }
        />
      </StateStage>
    );
  }
}
