// 图片媒体共用右键菜单，避免缩略图、消息正文和放大预览出现不同的操作。

import { copyImage } from "./clipboard.js";
import { COMPACT_CONTEXT_MENU_MIN_WIDTH } from "./menu-parts.js";
import { openPopup } from "./popup.js";

export function bindImageContextMenu(trigger, image, { host = null } = {}) {
  if (!trigger?.addEventListener || !image || trigger.imageContextMenuBound) return;
  trigger.imageContextMenuBound = true;
  trigger.addEventListener("contextmenu", event => {
    event.preventDefault();
    event.stopPropagation();
    // 用户要求三处图片展示都能复制原图；方案 B 紧凑自适应宽度统一下限 112px，消除 4 字文案右侧空白。
    trigger.menuOptions = [{
      value: "copyImage",
      label: "复制图片",
      icon: "copy",
      action: () => void copyImage(image)
    }];
    trigger.popupClassName = "media-context-popup thread-row-popup";
    trigger.popupWidth = COMPACT_CONTEXT_MENU_MIN_WIDTH;
    trigger.popupAutoWidth = true;
    openPopup(trigger, {
      position: { x: event.clientX, y: event.clientY },
      focus: false,
      host
    });
  });
}
