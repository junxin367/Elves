// 图片媒体共用右键菜单，避免缩略图、消息正文和放大预览出现不同的操作。

import { copyImage } from "./clipboard.js";
import { COMPACT_CONTEXT_MENU_MIN_WIDTH } from "./menu-parts.js";
import { openPopup, resolveContextMenuPopupOptions } from "./popup.js";

export function bindImageContextMenu(trigger, image, { host = null } = {}) {
  if (!trigger?.addEventListener || !image || trigger.imageContextMenuBound) return;
  trigger.imageContextMenuBound = true;
  trigger.addEventListener("contextmenu", event => {
    event.preventDefault();
    event.stopPropagation();
    // 用户要求三处图片展示都能复制原图；方案 B 紧凑自适应宽度统一下限 112px，消除 4 字文案右侧空白。
    // 允许 image 传入函数，支持 Mermaid 主题切换替换内部 <img> 后仍准确复制当前最新图表。
    trigger.menuOptions = [
      {
        value: "copyImage",
        label: "复制图片",
        icon: "copy",
        action: () => {
          const target = typeof image === "function" ? image() : image;
          if (target) void copyImage(target);
        },
      },
    ];
    trigger.popupClassName = "media-context-popup thread-row-popup";
    trigger.popupWidth = COMPACT_CONTEXT_MENU_MIN_WIDTH;
    trigger.popupAutoWidth = true;
    // 统一经 resolveContextMenuPopupOptions 归一化坐标、focus 与 restoreFocus：指针右键不抢焦点、不回焦；键盘 Shift+F10/ContextMenu 聚焦首项并保留回焦。
    openPopup(trigger, resolveContextMenuPopupOptions(event, { host }));
  });
}
