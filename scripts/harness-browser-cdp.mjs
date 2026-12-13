/**
 * 无头 Chromium 浏览器测试共享 CDP 客户端与轻量 WebSocket 帧协议工具（ARCH-R30）。
 * 统一替代分散在各浏览器回归脚本中的重复 CdpClient / encodeWsTextFrame / createWsFrameDecoder 实现。
 */

import assert from "node:assert/strict";
import "./harness-test-safety.mjs";

export class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.eventListeners = new Map();
    this.exceptions = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", err => reject(err), { once: true });
    });
    this.ws.addEventListener("message", event => {
      const msg = JSON.parse(String(event.data));
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails;
        this.exceptions.push(d?.exception?.description || d?.text || "Runtime.exceptionThrown");
      }
      if (msg.method) {
        const listeners = this.eventListeners.get(msg.method);
        if (listeners) {
          for (const handler of [...listeners]) {
            handler(msg.params || {});
          }
        }
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
    this.ws.addEventListener("close", () => {
      const err = new Error("CDP WebSocket closed");
      for (const { reject } of this.pending.values()) {
        reject(err);
      }
      this.pending.clear();
      const closeListeners = this.eventListeners.get("__close__");
      if (closeListeners) {
        for (const handler of [...closeListeners]) {
          handler(err);
        }
      }
    });
  }

  on(method, handler) {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
    return () => this.off(method, handler);
  }

  off(method, handler) {
    const set = this.eventListeners.get(method);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this.eventListeners.delete(method);
  }

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: result => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: err => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * 导航至目标 URL 并严格等待新文档提交（Page.frameNavigated 匹配 loaderId）且触发 Page.loadEventFired 后再返回，
   * 避免复用页面的子测试在旧文档尚未卸载时误命中残留 DOM（ARCH-R29 并发竞态根因修复）。
   */
  async navigateAndWaitLoad(url, timeoutMs = 15000, _fromBlank = false) {
    const result = await new Promise((resolve, reject) => {
      const events = [];
      let navResult = null;
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        this.off("Page.frameNavigated", onFrameNavigated);
        this.off("Page.loadEventFired", onLoadEventFired);
        this.off("__close__", onClose);
      };

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };

      const checkDone = () => {
        if (!navResult?.loaderId) return;
        const navIdx = events.findIndex(item => item.type === "nav" && item.frameId === navResult.frameId && item.loaderId === navResult.loaderId);
        if (navIdx < 0) return;
        if (events.some((item, idx) => idx > navIdx && item.type === "load")) {
          finish(resolve, navResult);
        }
      };

      const onFrameNavigated = params => {
        if (params?.frame && !params.frame.parentId) {
          events.push({ type: "nav", frameId: params.frame.id, loaderId: params.frame.loaderId });
          checkDone();
        }
      };

      const onLoadEventFired = () => {
        events.push({ type: "load" });
        checkDone();
      };

      const onClose = err => {
        finish(reject, err || new Error(`CDP WebSocket closed during Page.navigate(${url})`));
      };

      const timer = setTimeout(() => {
        finish(reject, new Error(`CDP timeout waiting for Page.loadEventFired: ${url}`));
      }, timeoutMs);

      this.on("Page.frameNavigated", onFrameNavigated);
      this.on("Page.loadEventFired", onLoadEventFired);
      this.on("__close__", onClose);

      this.send("Page.navigate", { url }).then(
        res => {
          navResult = res;
          if (navResult?.errorText) {
            finish(reject, new Error(`Page.navigate failed (${url}): ${navResult.errorText}`));
            return;
          }
          if (!navResult?.loaderId) {
            finish(resolve, navResult);
            return;
          }
          checkDone();
        },
        err => finish(reject, err),
      );
    });

    if (!result?.loaderId && !_fromBlank && url !== "about:blank") {
      await this.navigateAndWaitLoad("about:blank", timeoutMs, true);
      return this.navigateAndWaitLoad(url, timeoutMs, true);
    }
    return result;
  }

  async eval(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Runtime error";
      throw new Error(`Browser eval failed: ${text}`);
    }
    return result.result?.value;
  }

  async clickSelector(selector) {
    const box = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const topEl = document.elementFromPoint(cx, cy);
      return {
        x: cx,
        y: cy,
        w: rect.width,
        h: rect.height,
        hitSelf: !!topEl && (topEl === el || el.contains(topEl)),
        topTag: topEl ? topEl.tagName + "." + (topEl.className || "") + "#" + (topEl.id || "") : "",
      };
    })()`);
    assert.ok(box && box.w > 0 && box.h > 0, `待点击元素不可见或不存在：${selector}`);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, button: "none" });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
    return box;
  }

  async pressEscape() {
    await this.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }

  async pressEnter({ ctrl = false, shift = false } = {}) {
    const modifiers = (ctrl ? 2 : 0) | (shift ? 8 : 0);
    await this.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      modifiers,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      modifiers,
    });
  }

  close() {
    this.eventListeners.clear();
    const err = new Error("CDP client closed");
    for (const { reject } of this.pending.values()) {
      reject(err);
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {}
  }
}

export function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

export function createWsFrameDecoder(onMessage) {
  let buf = Buffer.alloc(0);
  return chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      buf = buf.subarray(offset + maskLen + len);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      if (opcode === 0x01) {
        try {
          onMessage(JSON.parse(payload.toString("utf8")));
        } catch {}
      }
    }
  };
}
