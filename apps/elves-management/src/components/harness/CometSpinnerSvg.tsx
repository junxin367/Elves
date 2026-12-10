// 代理管理器共享星轨彗星加载图形：与 Harness ui/icons.js sessionActive 保持同一 16×16 SVG 路径，
// 动画由 virtual:harness-ui-components.css 中的 @harness-shared-ui comet-spinner 单一真源驱动。
export function CometSpinnerSvg() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle className="session-active-track" cx="8" cy="8" r="5.5" strokeWidth="1.2" />
      <g className="session-active-rotor">
        <circle cx="8" cy="8" r="5.5" pathLength={100} strokeWidth="1.2" strokeDasharray="58 42" strokeDashoffset="-42" opacity=".2" />
        <circle cx="8" cy="8" r="5.5" pathLength={100} strokeWidth="1.5" strokeDasharray="36 64" strokeDashoffset="-64" opacity=".46" />
        <circle cx="8" cy="8" r="5.5" pathLength={100} strokeWidth="1.8" strokeDasharray="17 83" strokeDashoffset="-83" opacity=".84" />
        <circle className="session-active-halo" cx="13.5" cy="8" r="2.5" fill="currentColor" stroke="none" />
        <circle cx="13.5" cy="8" r="1.55" fill="currentColor" stroke="none" />
      </g>
    </svg>
  );
}
