import { SkeletonBox, SkeletonLine } from "@elves/ui";

const SKELETON_CARD_CLASS = "rounded-[var(--radius-popup,12px)] border border-line bg-card p-5 sm:p-6 pointer-events-none select-none";

/**
 * 远程会话配置页首屏整行纯骨架态（对齐 6072e9be6 三段分区结构）：
 * 严格遵循 DESIGN.md 第 28 / 101 / 102 条：
 * - 结构与三张业务分区卡片（远程会话网页、公网入口、访问密钥与设备授权）高度接近；
 * - 每一行均为整行纯骨架，不混搭真实文字或真实控件，也不额外叠加「正在读取…」文案。
 */
export function RemoteAccessSkeleton() {
  return (
    <div data-testid="remote-access-skeleton" role="status" aria-busy="true" aria-label="远程会话配置加载中" className="flex flex-col gap-5">
      {/* 分区 1：远程会话网页骨架 */}
      <div data-workspace-surface="card" className={SKELETON_CARD_CLASS}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <SkeletonLine variant="h2" width={128} />
            <SkeletonLine variant="sm" width="62%" />
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <SkeletonBox rounded="switch" />
            <SkeletonBox width={96} height={36} rounded="control" />
          </div>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-3">
          {["bind", "port", "expiry"].map(slot => (
            <div key={slot} className="flex flex-col gap-2">
              <SkeletonLine variant="sm" width={88} />
              <SkeletonBox width="100%" height={36} rounded="control" />
              <SkeletonLine variant="sub" width="76%" />
            </div>
          ))}
        </div>
      </div>

      {/* 分区 2：公网入口骨架 */}
      <div data-workspace-surface="card" className={SKELETON_CARD_CLASS}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex flex-wrap items-center gap-3">
              <SkeletonLine variant="h2" width={104} />
              <SkeletonBox width={156} height={30} rounded="control" />
            </div>
            <SkeletonLine variant="sm" width="58%" />
          </div>
          <SkeletonBox width={148} height={24} rounded="pill" />
        </div>

        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_80px_80px]">
          {["server", "token", "serverPort", "remotePort"].map(slot => (
            <div key={slot} className="flex flex-col gap-2">
              <SkeletonLine variant="sm" width={64} />
              <SkeletonBox width="100%" height={36} rounded="control" />
            </div>
          ))}
        </div>

        <div className="mt-4 flex flex-col gap-2">
          <SkeletonLine variant="sm" width={92} />
          <SkeletonBox width="100%" height={36} rounded="control" />
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <SkeletonLine variant="sm" width="44%" />
          <div className="flex items-center gap-2">
            <SkeletonBox width={120} height={36} rounded="control" />
            <SkeletonBox width={96} height={36} rounded="control" />
            <SkeletonBox width={108} height={36} rounded="control" />
          </div>
        </div>
      </div>

      {/* 分区 3：访问密钥与设备授权骨架 */}
      <div data-workspace-surface="card" className={SKELETON_CARD_CLASS}>
        <div className="flex flex-col gap-1.5">
          <SkeletonLine variant="h2" width={148} />
          <SkeletonLine variant="sm" width="60%" />
        </div>

        <div className="mt-4 flex flex-col gap-2">
          <SkeletonLine variant="sm" width={96} />
          <div className="flex flex-wrap items-center gap-2.5">
            <SkeletonBox className="min-w-[180px] flex-1" height={36} rounded="control" />
            <SkeletonBox width={68} height={36} rounded="control" />
            <SkeletonBox width={68} height={36} rounded="control" />
          </div>
          <SkeletonLine variant="sub" width="54%" />
        </div>

        <div className="mt-4 flex flex-col divide-y divide-line border-t border-line pt-1">
          {["dev-1", "dev-2"].map(slot => (
            <div key={slot} className="flex items-center justify-between gap-3 py-3">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <SkeletonBox width={32} height={32} rounded="lg" />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <SkeletonLine variant="sm" width={140} />
                  <SkeletonLine variant="sub" width={240} />
                </div>
              </div>
              <SkeletonBox width={60} height={32} rounded="control" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
