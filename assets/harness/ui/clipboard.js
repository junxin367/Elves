// 剪贴板写入：文本优先使用异步接口，图片使用原图读取后写入系统图片剪贴板。

import { remoteMediaCandidates } from "../channels.js";
import { notice } from "./notice.js";

export async function copyText(text, { silent = false } = {}) {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const previous = document.activeElement;
      const field = document.createElement("textarea");
      field.value = text;
      field.readOnly = true;
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.append(field);
      try { field.select(); if (!document.execCommand("copy")) throw new Error("copy failed"); }
      finally { field.remove(); previous?.focus?.({ preventScroll: true }); }
    }
    if (!silent) notice("已复制");
    return true;
  }
  catch {
    notice("无法访问剪贴板，请手动选择内容复制", true);
    return false;
  }
}

export async function readClipboardText() {
  if (typeof navigator.clipboard?.readText !== "function") {
    return { ok: false, text: "", error: new Error("当前环境不支持读取剪贴板") };
  }
  try {
    const text = await navigator.clipboard.readText();
    return { ok: true, text: typeof text === "string" ? text : "" };
  } catch (error) {
    return { ok: false, text: "", error };
  }
}

export async function readClipboardContent() {
  if (typeof navigator.clipboard?.read === "function") {
    try {
      const items = await navigator.clipboard.read();
      const texts = [];
      const images = [];
      let index = 0;
      for (const item of items || []) {
        const types = Array.isArray(item?.types) ? item.types : [];
        if (types.includes("text/plain")) {
          const blob = await item.getType("text/plain");
          texts.push(await blob.text());
        }
        const imageType = types.find(type => /^image\/(png|jpeg|webp|gif|bmp)$/i.test(type));
        if (imageType) {
          const blob = await item.getType(imageType);
          const ext = imageType.split("/")[1].toLowerCase().replace("jpeg", "jpg");
          const file = typeof File === "function"
            ? new File([blob], `clipboard-image-${++index}.${ext}`, { type: imageType })
            : Object.assign(blob, { name: `clipboard-image-${++index}.${ext}` });
          images.push(file);
        }
      }
      if (texts.length || images.length) {
        return { ok: true, text: texts.join("\n"), images };
      }
      return { ok: true, text: "", images: [] };
    } catch {
      // 部分浏览器或权限策略不支持 clipboard.read() 时回退到纯文本 readText()。
    }
  }
  const fallback = await readClipboardText();
  return { ok: fallback.ok, text: fallback.text, images: [], error: fallback.error };
}

function decodeDataUrlBlob(dataUrl) {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("图片数据地址无效");
  const header = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const parts = header.split(";").map(part => part.trim()).filter(Boolean);
  const isBase64 = parts.some(part => part.toLowerCase() === "base64");
  const mime = (parts.find(part => part.includes("/")) || "application/octet-stream").toLowerCase();
  if (isBase64) {
    const binary = atob(payload.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(payload)], { type: mime });
}

function blobToDataUrl(blob) {
  if (typeof FileReader === "function") {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => typeof reader.result === "string"
        ? resolve(reader.result) : reject(new Error("图片编码失败"));
      reader.onerror = () => reject(new Error("图片编码失败"));
      reader.readAsDataURL(blob);
    });
  }
  return blob.arrayBuffer().then(buffer => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return `data:${blob.type || "application/octet-stream"};base64,${btoa(binary)}`;
  });
}

async function rasterizeViaImage(blob, sourceDataUrl = "") {
  const dataUrl = sourceDataUrl || await blobToDataUrl(blob);
  const ImageCtor = globalThis.Image;
  if (typeof ImageCtor !== "function") throw new Error("当前环境不支持图片转换");
  const element = new ImageCtor();
  await new Promise((resolve, reject) => {
    element.onload = resolve;
    element.onerror = () => reject(new Error("图片解码失败"));
    // 使用 data: URL 满足 CSP img-src 'self' data:，避免 blob: URL 违规。
    element.src = dataUrl;
  });
  const width = element.naturalWidth || element.width || 512;
  const height = element.naturalHeight || element.height || 512;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法创建画布上下文");
  context.drawImage(element, 0, 0, width, height);
  return await new Promise((resolve, reject) => {
    canvas.toBlob(value => value ? resolve(value) : reject(new Error("图片转换失败")), "image/png");
  });
}

async function imageBlob(image) {
  const source = image?.originalImageSource
    || image?.getAttribute?.("data-remote-media")
    || image?.currentSrc
    || image?.getAttribute?.("src")
    || image?.src;
  if (!source) throw new Error("图片地址不可用");
  let blob = null, lastError = null;
  const isDataUrl = /^data:/i.test(source);
  // 严格 CSP（connect-src 'self'）禁止 fetch("data:...")，内联图片直接在内存中解码为 Blob。
  if (isDataUrl) {
    blob = decodeDataUrlBlob(source);
  } else {
    const candidates = /^\/api\/(?:images|input-files)\//.test(source)
      ? remoteMediaCandidates(source) : [source];
    for (const candidate of candidates) {
      try {
        const response = await fetch(candidate, {
          cache: "no-store", credentials: "include", redirect: "error"
        });
        if (!response.ok) throw new Error(`图片读取失败（${response.status}）`);
        blob = await response.blob();
        break;
      } catch (error) {
        lastError = error;
      }
    }
  }
  if (!blob) throw lastError || new Error("图片读取失败");
  const mime = String(blob.type || "").toLowerCase().split(";", 1)[0].trim();
  if (!mime.startsWith("image/")) throw new Error("读取到的内容不是图片");
  if (mime === "image/png") return blob;
  // Chromium 不支持 createImageBitmap 直接解码 image/svg+xml，SVG 或解码失败时改用 Image + Canvas 光栅化为 PNG。
  if (mime !== "image/svg+xml" && typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      try {
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext("2d").drawImage(bitmap, 0, 0);
        return await new Promise((resolve, reject) => {
          canvas.toBlob(value => value ? resolve(value) : reject(new Error("图片转换失败")), "image/png");
        });
      } finally {
        bitmap.close?.();
      }
    } catch {}
  }
  return await rasterizeViaImage(blob, isDataUrl ? source : "");
}

export async function copyImage(image) {
  try {
    if (!navigator.clipboard?.write || !globalThis.ClipboardItem)
      throw new Error("当前环境不支持图片剪贴板");
    // 在用户点击的同步调用栈内立即向 ClipboardItem 传入 Promise，避免异步读取/转码耗时导致浏览器用户手势过期；
    // 若运行环境不支持 Promise 形式的 ClipboardItem，则回退为等待 Blob 完成后再写入。
    const pngPromise = imageBlob(image);
    pngPromise.catch(() => {});
    let wrote = false;
    try {
      await navigator.clipboard.write([new globalThis.ClipboardItem({ "image/png": pngPromise })]);
      wrote = true;
    } catch (directError) {
      const blob = await pngPromise;
      try {
        await navigator.clipboard.write([new globalThis.ClipboardItem({ "image/png": blob })]);
        wrote = true;
      } catch {
        throw directError;
      }
    }
    if (!wrote) throw new Error("图片写入剪贴板失败");
    notice("图片已复制");
    return true;
  } catch {
    notice("无法复制图片，请检查剪贴板权限后重试", true);
    return false;
  }
}
