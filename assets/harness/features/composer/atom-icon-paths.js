// 自包含行内原子芯片 SVG 路径真源（零 DOM 依赖，供编辑框内核与单测共享引用）。
export const ATOM_ICON_PATHS = Object.freeze({
  // 用户确认方案 J（双层技能卡）+ 动效 J1（星辉柔呼吸）：双层错位技能卡 + 中央四芒星柔光晕。
  skillCard:
    '<path d="M8.5 6V5a2 2 0 0 1 2-2h7.5a2 2 0 0 1 2 2v10.5a2 2 0 0 1-2 2h-1"/><rect x="4.5" y="6.5" width="12" height="14.5" rx="2.2"/><path class="skill-card-glow" d="M10.5 10.6c.25 1.85 1 2.6 2.85 2.85-1.85.25-2.6 1-2.85 2.85-.25-1.85-1-2.6-2.85-2.85 1.85-.25 2.6-1 2.85-2.85Z" fill="currentColor" stroke="none"/><path class="skill-card-star" d="M10.5 10.6c.25 1.85 1 2.6 2.85 2.85-1.85.25-2.6 1-2.85 2.85-.25-1.85-1-2.6-2.85-2.85 1.85-.25 2.6-1 2.85-2.85Z"/>',
  folder: '<path d="M3 9V5a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v2"/><path d="M3 10h18l-3 10H3a1 1 0 0 1-1-1Z"/>',
  folderClosed: '<path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2Z"/><path d="M2 10h20"/>',
  document: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/>',
  fileChange: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z"/><path d="M14 3v6h6M8 14h8m-4-4v8"/>',
  code: '<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-12-2 14"/>',
  // OPT-011：多源内容引用图标；用户选定方案 F（对话气泡引号）。
  quote: '<path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-6l-4 3v-3H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z"/><path d="M10.2 9.2 8.8 13M15.2 9.2 13.8 13"/>',
  recent: '<path d="M8 3a5 5 0 1 1-4.4 2.6"/><path d="M1.5 3.5v3h3"/><path d="M8 5v3l2 1.5"/>',
  // 用户要求定时发送态触发压缩时不直接发送，而是在编辑区渲染行内「压缩」标签（对齐 compactContext 图标）。
  compactContext: '<path d="m4 4 5 5m-4 0h4V5m11-1-5 5m4 0h-4V5M4 20l5-5m-4 0h4v4m11 1-5-5m4 0h-4v4"/>',
});
