// Elves 整壳会话执行域运行时控制器统一出口（纯 TypeScript，零 React UI 依赖）：
// 聚合导出鉴权、会话读取与演进、输入发送与目录、审批与队列四大运行时控制器及统一组合工厂。

import { type AuthController, type AuthControllerOptions, type ConversationTransportDeps, createAuthController } from "./authController";
import { type ApprovalController, type ApprovalControllerOptions, createApprovalController } from "./approvalController";
import { type ComposerController, type ComposerControllerOptions, createComposerController } from "./composerController";
import { type ConversationController, type ConversationControllerOptions, createConversationController } from "./conversationController";

export * from "./authController";
export * from "./conversationController";
export * from "./composerController";
export * from "./approvalController";

export interface ConversationRuntimeBundleOptions {
  readonly transport: ConversationTransportDeps;
  readonly auth?: Omit<AuthControllerOptions, "transport">;
  readonly conversation?: Omit<ConversationControllerOptions, "transport">;
  readonly composer?: Omit<ComposerControllerOptions, "transport">;
  readonly approval?: Omit<ApprovalControllerOptions, "transport">;
}

export interface ConversationRuntimeBundle {
  readonly auth: AuthController;
  readonly conversation: ConversationController;
  readonly composer: ComposerController;
  readonly approval: ApprovalController;
  readonly recoverReceipts: () => Promise<void>;
  readonly dispose: () => void;
}

/**
 * 组合创建会话执行闭环四控制器套件：
 * 自动将业务控制器的 401 回调接线到 auth.handleUnauthorized，并在授权重置时同步清理输入区目录与额度缓存。
 */
export function createConversationRuntimeBundle(options: ConversationRuntimeBundleOptions): ConversationRuntimeBundle {
  let authRef: AuthController | null = null;
  let composerRef: ComposerController | null = null;
  let recovery: Promise<void> | null = null;

  const wiredTransport: ConversationTransportDeps = {
    ...options.transport,
    getAuthScope: () => authRef?.getState().authScope || options.transport.getAuthScope?.() || "",
    getAuthEpoch: () => authRef?.getState().authEpoch ?? options.transport.getAuthEpoch?.() ?? 1,
    isReadOnly: threadId => (authRef?.getState().readOnly === true ? true : options.transport.isReadOnly?.(threadId) === true),
    onUnauthorized: error => {
      options.transport.onUnauthorized?.(error);
      void authRef?.handleUnauthorized(error);
    },
  };

  const auth = createAuthController({
    ...options.auth,
    transport: wiredTransport,
    onAfterAuthReset: context => {
      composerRef?.clearCaches();
      recovery = null;
      approval.dispose();
      // 按 6072e9be6 恢复（LP-0557）：先触发宿主 onAfterAuthReset（经 disconnect() -> bumpBinding() 以「会话绑定代次变更」中止主面板在途读并推进代次），
      // 再执行 conversation.resetForAuthChange() 清理其余计时器与压缩状态。
      options.auth?.onAfterAuthReset?.(context);
      conversation.resetForAuthChange();
    },
  });
  authRef = auth;

  const conversation = createConversationController({
    ...options.conversation,
    transport: wiredTransport,
  });

  const composer = createComposerController({
    ...options.composer,
    transport: wiredTransport,
  });
  composerRef = composer;

  const approval = createApprovalController({
    ...options.approval,
    transport: wiredTransport,
  });

  return {
    auth,
    conversation,
    composer,
    approval,
    recoverReceipts: () => {
      if (recovery) return recovery;
      // 同一窗口同步信号合并；每类只读查询独立结算，一个实例失败不阻断其他实例。
      const run = Promise.allSettled([
        composer.recoverPendingSends(approval.verifySteerQueuedReceipt),
        approval.recoverPendingActions(),
        approval.recoverAsyncQuestionReceipts(),
        conversation.recoverPendingCompactions(),
      ]).then(() => {
        if (recovery === run) recovery = null;
      });
      recovery = run;
      return run;
    },
    dispose: () => {
      approval.dispose();
      composer.dispose();
      conversation.dispose();
      auth.dispose();
    },
  };
}
