package com.junxin367.elves;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.graphics.ImageDecoder;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.provider.OpenableColumns;
import android.util.Size;

import androidx.core.content.FileProvider;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;

/**
 * Android 原生 HEIC/HEIF 附件透明转码器（UI-013 方案 A）：
 * - 在后台检查选择器返回的每个 URI 真实文件头；非 HEIC/HEIF 原样透传，保留多选顺序；
 * - 真实 HEIC/HEIF 通过 Android 9+ 系统 ImageDecoder 解码（自动按 EXIF 扶正、校验尺寸与像素上限），
 *   转为 JPEG（含透明通道时转 PNG）写入应用私有独立缓存目录 converted-images/，
 *   经独立 ConvertedImageFileProvider 以 content:// URI 回传给 WebView，绝不修改手机原图；
 * - 统一管理启动清理、过期批次清理与取消/失败时的即时清理。
 */
final class HeifImageConverter {
    private static final String CACHE_DIR_NAME = "converted-images";
    private static final String AUTHORITY_SUFFIX = ".converted-images";
    private static final long BATCH_TTL_MS = 30L * 60L * 1000L;
    private static final int JPEG_QUALITY = 92;
    private static final AtomicBoolean STARTUP_CLEANED = new AtomicBoolean(false);

    private final Context appContext;
    private final File cacheRoot;
    private final String authority;

    HeifImageConverter(Context context) {
        this.appContext = context.getApplicationContext();
        this.cacheRoot = new File(this.appContext.getCacheDir(), CACHE_DIR_NAME);
        this.authority = this.appContext.getPackageName() + AUTHORITY_SUFFIX;
    }

    /** 进程冷启动时清理上次进程遗留的全部临时转码目录（ValueCallback 不会跨进程存活）。 */
    void cleanupAtStartupOnce() {
        if (!STARTUP_CLEANED.compareAndSet(false, true)) {
            return;
        }
        cleanupAllBatches();
    }

    /** 清理超过 TTL 的历史转码批次，避免长期使用累积缓存。 */
    void cleanupExpiredBatches() {
        if (!cacheRoot.isDirectory()) {
            return;
        }
        long cutoff = System.currentTimeMillis() - BATCH_TTL_MS;
        File[] children = cacheRoot.listFiles();
        if (children == null) {
            return;
        }
        for (File child : children) {
            if (isContained(cacheRoot, child) && child.lastModified() < cutoff) {
                deleteRecursively(child);
            }
        }
    }

    void cleanupBatchDir(File batchDir) {
        if (batchDir != null && isContained(cacheRoot, batchDir)) {
            deleteRecursively(batchDir);
        }
    }

    BatchResult prepareSelectedUris(Uri[] inputUris, BooleanSupplier cancelled) {
        long startedAt = SystemClock.elapsedRealtime();
        if (inputUris == null || inputUris.length == 0) {
            return BatchResult.empty(0L);
        }
        cleanupExpiredBatches();

        ContentResolver resolver = appContext.getContentResolver();
        List<Uri> output = new ArrayList<>(inputUris.length);
        File batchDir = null;
        int convertedCount = 0;
        int failedCount = 0;
        boolean unsupportedPlatform = false;
        String lastFailureReason = "";
        Throwable lastFailureError = null;
        long lastOutputBytes = 0L;
        int lastWidth = 0;
        int lastHeight = 0;
        String lastOutputMime = "unknown";

        for (int index = 0; index < inputUris.length; index++) {
            if (cancelled.getAsBoolean()) {
                cleanupBatchDir(batchDir);
                return BatchResult.cancelled(
                    inputUris.length,
                    SystemClock.elapsedRealtime() - startedAt
                );
            }
            Uri uri = inputUris[index];
            if (uri == null) {
                continue;
            }
            String declaredMime = safeGetType(resolver, uri);
            String displayName = safeDisplayName(resolver, uri);
            byte[] header = new byte[HeifImagePolicy.HEADER_SNIFF_BYTES];
            int headerLen = readHeaderBytes(resolver, uri, header);
            if (!HeifImagePolicy.isHeifImage(header, headerLen, declaredMime, displayName)) {
                output.add(uri);
                continue;
            }
            if (Build.VERSION.SDK_INT < 28) {
                failedCount++;
                unsupportedPlatform = true;
                lastFailureReason = "unsupported";
                continue;
            }
            if (batchDir == null) {
                batchDir = createBatchDir();
                if (batchDir == null) {
                    failedCount++;
                    lastFailureReason = "failed";
                    continue;
                }
            }
            File slotDir = new File(batchDir, Integer.toString(index));
            if (!slotDir.mkdirs() && !slotDir.isDirectory()) {
                failedCount++;
                lastFailureReason = "failed";
                continue;
            }
            try {
                ConvertedItem item = convertHeifToFile(resolver, uri, displayName, slotDir);
                if (cancelled.getAsBoolean()) {
                    cleanupBatchDir(batchDir);
                    return BatchResult.cancelled(
                        inputUris.length,
                        SystemClock.elapsedRealtime() - startedAt
                    );
                }
                Uri contentUri = FileProvider.getUriForFile(appContext, authority, item.file);
                output.add(contentUri);
                convertedCount++;
                lastOutputBytes = item.bytes;
                lastWidth = item.width;
                lastHeight = item.height;
                lastOutputMime = item.mime;
            } catch (IllegalArgumentException invalid) {
                deleteRecursively(slotDir);
                failedCount++;
                lastFailureReason = "invalid-payload";
                lastFailureError = invalid;
            } catch (IOException | RuntimeException | OutOfMemoryError failure) {
                deleteRecursively(slotDir);
                failedCount++;
                lastFailureReason = "failed";
                lastFailureError = failure;
            }
        }

        if (convertedCount == 0 && batchDir != null) {
            cleanupBatchDir(batchDir);
            batchDir = null;
        }
        Uri[] finalUris = output.isEmpty() ? null : output.toArray(new Uri[0]);
        return new BatchResult(
            finalUris,
            batchDir,
            inputUris.length,
            convertedCount,
            failedCount,
            unsupportedPlatform,
            false,
            SystemClock.elapsedRealtime() - startedAt,
            lastFailureReason,
            lastFailureError,
            lastOutputBytes,
            lastWidth,
            lastHeight,
            lastOutputMime
        );
    }

    private ConvertedItem convertHeifToFile(
        ContentResolver resolver,
        Uri sourceUri,
        String displayName,
        File slotDir
    ) throws IOException {
        if (Build.VERSION.SDK_INT < 28) {
            throw new UnsupportedOperationException("Android 9+ required for HEIF ImageDecoder");
        }
        ImageDecoder.Source source = ImageDecoder.createSource(resolver, sourceUri);
        Bitmap bitmap = ImageDecoder.decodeBitmap(source, (decoder, info, ignored) -> {
            // Bitmap.compress 需要软件像素缓冲，避免硬件 Bitmap 抛 IllegalStateException；
            // 统一输出到 sRGB，避免手机 P3/HDR HEIC 转为无 ICC Profile 的 JPEG 后发灰偏色。
            decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
            decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB));
            Size size = info.getSize();
            int[] target = HeifImagePolicy.computeTargetSize(size.getWidth(), size.getHeight());
            if (target == null) {
                throw new IllegalArgumentException("HEIF image dimensions exceed safety limits");
            }
            if (target[0] != size.getWidth() || target[1] != size.getHeight()) {
                decoder.setTargetSize(target[0], target[1]);
            }
        });
        try {
            int width = bitmap.getWidth();
            int height = bitmap.getHeight();
            // 部分 Android 厂商 HEIF 解码器会对不透明照片仍返回 hasAlpha=true；
            // 二次扫描实际非不透明像素，确保不透明拍照压为紧凑 JPEG，仅真实透明图输出 PNG。
            boolean hasAlpha = bitmap.hasAlpha() && hasNonOpaquePixel(bitmap);
            String fileName = HeifImagePolicy.convertedFileName(displayName, hasAlpha);
            File outputFile = new File(slotDir, fileName);
            Bitmap.CompressFormat format = hasAlpha
                ? Bitmap.CompressFormat.PNG
                : Bitmap.CompressFormat.JPEG;
            int quality = hasAlpha ? 100 : JPEG_QUALITY;
            boolean ok;
            try (BufferedOutputStream out = new BufferedOutputStream(new FileOutputStream(outputFile))) {
                ok = bitmap.compress(format, quality, out);
                out.flush();
            }
            long bytes = outputFile.length();
            if (!ok || bytes <= 0L) {
                outputFile.delete();
                throw new IOException("Failed to encode converted HEIF image");
            }
            return new ConvertedItem(
                outputFile,
                bytes,
                width,
                height,
                hasAlpha ? "image/png" : "image/jpeg"
            );
        } finally {
            bitmap.recycle();
        }
    }

    private static boolean hasNonOpaquePixel(Bitmap bitmap) {
        int width = bitmap.getWidth();
        int height = bitmap.getHeight();
        if (width <= 0 || height <= 0) {
            return false;
        }
        int[] row = new int[width];
        for (int y = 0; y < height; y++) {
            bitmap.getPixels(row, 0, width, 0, y, width, 1);
            for (int x = 0; x < width; x++) {
                if ((row[x] >>> 24) != 0xFF) {
                    return true;
                }
            }
        }
        return false;
    }

    private File createBatchDir() {
        if (!cacheRoot.isDirectory() && !cacheRoot.mkdirs() && !cacheRoot.isDirectory()) {
            return null;
        }
        File dir = new File(cacheRoot, "batch-" + UUID.randomUUID());
        return dir.mkdirs() ? dir : null;
    }

    private void cleanupAllBatches() {
        if (!cacheRoot.isDirectory()) {
            return;
        }
        File[] children = cacheRoot.listFiles();
        if (children == null) {
            return;
        }
        for (File child : children) {
            if (isContained(cacheRoot, child)) {
                deleteRecursively(child);
            }
        }
    }

    private static int readHeaderBytes(ContentResolver resolver, Uri uri, byte[] buffer) {
        try (InputStream in = resolver.openInputStream(uri)) {
            if (in == null) {
                return 0;
            }
            int total = 0;
            while (total < buffer.length) {
                int read = in.read(buffer, total, buffer.length - total);
                if (read < 0) {
                    break;
                }
                total += read;
            }
            return total;
        } catch (IOException | RuntimeException ignored) {
            return 0;
        }
    }

    private static String safeGetType(ContentResolver resolver, Uri uri) {
        try {
            return resolver.getType(uri);
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static String safeDisplayName(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(
            uri,
            new String[] { OpenableColumns.DISPLAY_NAME },
            null,
            null,
            null
        )) {
            if (cursor != null && cursor.moveToFirst()) {
                int column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (column >= 0) {
                    return cursor.getString(column);
                }
            }
        } catch (RuntimeException ignored) {
            // 部分自定义 Provider 不支持 OpenableColumns 查询，安全回退默认文件名。
        }
        return uri.getLastPathSegment();
    }

    private static boolean isContained(File root, File candidate) {
        try {
            String rootPath = root.getCanonicalPath() + File.separator;
            return candidate.getCanonicalPath().startsWith(rootPath);
        } catch (IOException ignored) {
            return false;
        }
    }

    private static void deleteRecursively(File target) {
        if (target == null || !target.exists()) {
            return;
        }
        if (Files.isSymbolicLink(target.toPath())) {
            target.delete();
            return;
        }
        File[] children = target.listFiles();
        if (children != null) {
            for (File child : children) {
                deleteRecursively(child);
            }
        }
        target.delete();
    }

    private static final class ConvertedItem {
        final File file;
        final long bytes;
        final int width;
        final int height;
        final String mime;

        ConvertedItem(File file, long bytes, int width, int height, String mime) {
            this.file = file;
            this.bytes = bytes;
            this.width = width;
            this.height = height;
            this.mime = mime;
        }
    }

    static final class BatchResult {
        final Uri[] uris;
        final File batchDir;
        final int inputCount;
        final int convertedCount;
        final int failedCount;
        final boolean unsupportedPlatform;
        final boolean cancelled;
        final long durationMs;
        final String lastFailureReason;
        final Throwable lastFailureError;
        final long lastOutputBytes;
        final int lastWidth;
        final int lastHeight;
        final String lastOutputMime;

        BatchResult(
            Uri[] uris,
            File batchDir,
            int inputCount,
            int convertedCount,
            int failedCount,
            boolean unsupportedPlatform,
            boolean cancelled,
            long durationMs,
            String lastFailureReason,
            Throwable lastFailureError,
            long lastOutputBytes,
            int lastWidth,
            int lastHeight,
            String lastOutputMime
        ) {
            this.uris = uris;
            this.batchDir = batchDir;
            this.inputCount = inputCount;
            this.convertedCount = convertedCount;
            this.failedCount = failedCount;
            this.unsupportedPlatform = unsupportedPlatform;
            this.cancelled = cancelled;
            this.durationMs = durationMs;
            this.lastFailureReason = lastFailureReason;
            this.lastFailureError = lastFailureError;
            this.lastOutputBytes = lastOutputBytes;
            this.lastWidth = lastWidth;
            this.lastHeight = lastHeight;
            this.lastOutputMime = lastOutputMime;
        }

        static BatchResult empty(long durationMs) {
            return new BatchResult(
                null, null, 0, 0, 0, false, false, durationMs, "", null, 0L, 0, 0, "unknown"
            );
        }

        static BatchResult cancelled(int inputCount, long durationMs) {
            return new BatchResult(
                null, null, inputCount, 0, 0, false, true, durationMs, "cancelled", null, 0L, 0, 0, "unknown"
            );
        }
    }
}
