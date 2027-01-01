// 图片离线程转码 Worker（image.worker.ts）：
// 1. 兼容剪贴板原图复制（直接传入 Blob，返回 PNG Blob）；
// 2. OPT-031（阶段 4 · 4-3）：支持编辑区非直通图片附件（BMP / AVIF / ICO 等，不含 SVG）离线程解码与 PNG 编码，
//    解码后立即执行 width/height <= 16384、总像素 <= 1e8 尺寸安全校验与 PNG 魔数头核验，始终在 finally 中释放 ImageBitmap。

export const IMAGE_WORKER_MAX_DIMENSION = 16384;
export const IMAGE_WORKER_MAX_PIXELS = 100_000_000;

export interface AttachmentWorkerTranscodeRequest {
  readonly kind: "attachment-png";
  readonly blob: Blob;
}

export type AttachmentWorkerTranscodeResponse =
  | {
      readonly ok: true;
      readonly blob: Blob;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly ok: false;
      readonly errorCode: "DIMENSION_EXCEEDED" | "DECODE_FAILED" | "CANVAS_UNAVAILABLE" | "ENCODE_FAILED" | "INVALID_PNG";
      readonly message: string;
    };

function hasPngMagicHeader(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

function isAttachmentTranscodeRequest(input: unknown): input is AttachmentWorkerTranscodeRequest {
  return Boolean(
    input &&
      typeof input === "object" &&
      (input as { readonly kind?: unknown }).kind === "attachment-png" &&
      (input as { readonly blob?: unknown }).blob instanceof Blob,
  );
}

export function createImageWorkerHandler(post: (payload: unknown) => void) {
  return async ({ data }: { readonly data: { readonly taskId: string; readonly input: unknown } }): Promise<void> => {
    const { taskId, input } = data;
    if (isAttachmentTranscodeRequest(input)) {
      let bitmap: ImageBitmap | null = null;
      try {
        bitmap = await createImageBitmap(input.blob);
      } catch {
        post({
          taskId,
          result: {
            ok: false,
            errorCode: "DECODE_FAILED",
            message: "图片内容损坏，或当前客户端无法解码此格式，请转换为 PNG 或 JPEG",
          } satisfies AttachmentWorkerTranscodeResponse,
        });
        return;
      }

      try {
        const width = bitmap.width;
        const height = bitmap.height;
        if (!width || !height || width > IMAGE_WORKER_MAX_DIMENSION || height > IMAGE_WORKER_MAX_DIMENSION || width * height > IMAGE_WORKER_MAX_PIXELS) {
          post({
            taskId,
            result: {
              ok: false,
              errorCode: "DIMENSION_EXCEEDED",
              message: "图片尺寸过大，最大边不能超过 16384 像素",
            } satisfies AttachmentWorkerTranscodeResponse,
          });
          return;
        }
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext("2d");
        if (!context) {
          post({
            taskId,
            result: {
              ok: false,
              errorCode: "CANVAS_UNAVAILABLE",
              message: "当前客户端无法转换图片，请转换为 PNG 或 JPEG 后添加",
            } satisfies AttachmentWorkerTranscodeResponse,
          });
          return;
        }
        context.drawImage(bitmap, 0, 0);
        const output = await canvas.convertToBlob({ type: "image/png" });
        if (!output || !output.size) {
          post({
            taskId,
            result: {
              ok: false,
              errorCode: "ENCODE_FAILED",
              message: "图片转换失败，请转换为 PNG 或 JPEG 后添加",
            } satisfies AttachmentWorkerTranscodeResponse,
          });
          return;
        }
        const header = new Uint8Array(await output.slice(0, 16).arrayBuffer());
        if (!hasPngMagicHeader(header)) {
          post({
            taskId,
            result: {
              ok: false,
              errorCode: "INVALID_PNG",
              message: "图片转换未生成有效 PNG，未添加附件",
            } satisfies AttachmentWorkerTranscodeResponse,
          });
          return;
        }
        post({
          taskId,
          result: {
            ok: true,
            blob: output,
            width,
            height,
          } satisfies AttachmentWorkerTranscodeResponse,
        });
      } catch {
        post({
          taskId,
          result: {
            ok: false,
            errorCode: "ENCODE_FAILED",
            message: "图片转换失败，请转换为 PNG 或 JPEG 后添加",
          } satisfies AttachmentWorkerTranscodeResponse,
        });
      } finally {
        bitmap.close();
      }
      return;
    }

    // 既有剪贴板原图复制路径：输入直接为 Blob，100% 保持原响应格式不变。
    try {
      const bitmap = await createImageBitmap(input as ImageBitmapSource);
      try {
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("画布不可用");
        context.drawImage(bitmap, 0, 0);
        const result = await canvas.convertToBlob({ type: "image/png" });
        post({ taskId, result });
      } finally {
        bitmap.close();
      }
    } catch {
      post({ taskId, error: true });
    }
  };
}

if (typeof self !== "undefined" && typeof self.postMessage === "function") {
  self.onmessage = createImageWorkerHandler(payload => self.postMessage(payload));
}
