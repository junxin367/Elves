// 只转码剪贴板原图，不接收 URL、授权或上传配置；解码和编码同线程串行。
self.onmessage = async ({ data }) => {
  const { taskId, input } = data;
  try {
    const bitmap = await createImageBitmap(input);
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("画布不可用");
      context.drawImage(bitmap, 0, 0);
      const result = await canvas.convertToBlob({ type: "image/png" });
      self.postMessage({ taskId, result });
    } finally {
      bitmap.close();
    }
  } catch {
    self.postMessage({ taskId, error: true });
  }
};

export {};
