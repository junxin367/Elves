package com.junxin367.elves;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Android 原生 HEIC/HEIF 识别、尺寸安全校验与输出命名纯策略（零 Android 运行时依赖，可独立 JVM 单测）。
 *
 * 用户要求（UI-013，2026-12-12）：Android App 选择手机拍摄的 HEIC/HEIF 照片时在原生层解码并转为
 * JPEG（含透明通道时转为 PNG）再交给工作区，保留原图不改写，不误劫持 AVIF 或普通图片。
 */
final class HeifImagePolicy {
    // 与 docs/product-standards/core/product-behavior.md「图片输入格式」对齐的安全上限。
    static final int MAX_IMAGE_DIMENSION = 16_384;
    static final long MAX_IMAGE_PIXELS = 100_000_000L;
    // 单张 ARGB_8888 Bitmap 约占 4 字节/像素；25MP 约 100 MiB，既无损保留主流 12MP/16MP/24MP
    // 手机照片原分辨率，又避免 48MP–100MP 高像素照片在 WebView 进程内解码触发 OOM。
    static final long MAX_DECODE_PIXELS = 25_000_000L;
    static final int HEADER_SNIFF_BYTES = 512;
    private static final int MAX_FILENAME_BASE_CHARS = 80;

    private static final Set<String> EXCLUSIVE_HEIF_BRANDS = new HashSet<>(Arrays.asList(
        "heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs"
    ));
    private static final Set<String> GENERIC_IMAGE_CONTAINER_BRANDS = new HashSet<>(Arrays.asList(
        "mif1", "msf1"
    ));
    private static final Set<String> AVIF_BRANDS = new HashSet<>(Arrays.asList(
        "avif", "avis"
    ));
    private static final Set<String> HEIF_MIMES = new HashSet<>(Arrays.asList(
        "image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence"
    ));

    private HeifImagePolicy() {
    }

    /**
     * 依据 ISO BMFF ftyp 盒实际字节判断是否为 HEIC/HEIF 图像：
     * 1. 只要包含 avif/avis 品牌一律返回 false，确保不劫持原有前端 AVIF 转码路径；
     * 2. 包含 heic/heix/hevc/hevx/heim/heis/hevm/hevs 专属品牌直接返回 true；
     * 3. 仅包含通用容器品牌 mif1/msf1 时，须同时匹配 HEIF MIME 或 .heic/.heif/.hif 后缀；
     * 4. 非 ftyp 文件（如普通 JPEG/PNG/WebP/GIF，即便改名 .heic）一律返回 false。
     */
    static boolean isHeifImage(byte[] header, int length, String declaredMime, String displayName) {
        if (header == null || length < 16 || length > header.length) {
            return false;
        }
        if (header[4] != 'f' || header[5] != 't' || header[6] != 'y' || header[7] != 'p') {
            return false;
        }
        long rawBoxSize = readUint32BE(header, 0);
        int majorBrandOffset = 8;
        int compatibleStart = 16;
        int limit;
        if (rawBoxSize == 0L) {
            limit = Math.min(length, HEADER_SNIFF_BYTES);
        } else if (rawBoxSize == 1L) {
            // ISO BMFF 64 位扩展盒尺寸：bytes[8..16) 为 largesize，major_brand 位于 bytes[16..20)，
            // minor_version 位于 bytes[20..24)，compatible_brands 从偏移 24 起。
            if (length < 24) {
                return false;
            }
            long largeSize = readUint64BE(header, 8);
            if (largeSize < 24L) {
                return false;
            }
            majorBrandOffset = 16;
            compatibleStart = 24;
            limit = (int) Math.min(largeSize, Math.min(length, HEADER_SNIFF_BYTES));
        } else if (rawBoxSize < 16L) {
            return false;
        } else {
            limit = (int) Math.min(rawBoxSize, Math.min(length, HEADER_SNIFF_BYTES));
        }

        boolean hasExclusiveHeif = false;
        boolean hasGenericContainer = false;

        String majorBrand = readFourCC(header, majorBrandOffset);
        if (AVIF_BRANDS.contains(majorBrand)) {
            return false;
        }
        if (EXCLUSIVE_HEIF_BRANDS.contains(majorBrand)) {
            hasExclusiveHeif = true;
        } else if (GENERIC_IMAGE_CONTAINER_BRANDS.contains(majorBrand)) {
            hasGenericContainer = true;
        }

        for (int offset = compatibleStart; offset + 4 <= limit; offset += 4) {
            String brand = readFourCC(header, offset);
            if (AVIF_BRANDS.contains(brand)) {
                return false;
            }
            if (EXCLUSIVE_HEIF_BRANDS.contains(brand)) {
                hasExclusiveHeif = true;
            } else if (GENERIC_IMAGE_CONTAINER_BRANDS.contains(brand)) {
                hasGenericContainer = true;
            }
        }

        if (hasExclusiveHeif) {
            return true;
        }
        return hasGenericContainer && (isHeifMime(declaredMime) || hasHeifExtension(displayName));
    }

    static boolean isHeifMime(String rawMime) {
        if (rawMime == null) {
            return false;
        }
        String normalized = rawMime.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
        return HEIF_MIMES.contains(normalized);
    }

    static boolean hasHeifExtension(String displayName) {
        if (displayName == null) {
            return false;
        }
        String trimmed = displayName.trim().toLowerCase(Locale.ROOT);
        return trimmed.endsWith(".heic") || trimmed.endsWith(".heif") || trimmed.endsWith(".hif");
    }

    /**
     * 校验原图尺寸并计算安全解码目标宽高：
     * - 尺寸非法、任一边超过 16384 或总像素超过 100,000,000 时返回 null（拒绝解码）；
     * - 总像素 <= 25,000,000 时保持 1:1 原分辨率；
     * - 25,000,000 < 总像素 <= 100,000,000 时按比例温和下采样至 25,000,000 像素以内防 OOM。
     */
    static int[] computeTargetSize(int width, int height) {
        if (width <= 0 || height <= 0) {
            return null;
        }
        if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
            return null;
        }
        long pixels = (long) width * (long) height;
        if (pixels > MAX_IMAGE_PIXELS) {
            return null;
        }
        if (pixels <= MAX_DECODE_PIXELS) {
            return new int[] { width, height };
        }
        double scale = Math.sqrt((double) MAX_DECODE_PIXELS / (double) pixels);
        int targetWidth = Math.max(1, (int) Math.floor(width * scale));
        int targetHeight = Math.max(1, (int) Math.floor(height * scale));
        while ((long) targetWidth * (long) targetHeight > MAX_DECODE_PIXELS) {
            if (targetWidth >= targetHeight && targetWidth > 1) {
                targetWidth--;
            } else if (targetHeight > 1) {
                targetHeight--;
            } else {
                break;
            }
        }
        return new int[] { targetWidth, targetHeight };
    }

    /**
     * 保留原文件主名、清除路径分隔符与非法控制字符，并将扩展名替换为实际转换格式（.jpg / .png）。
     */
    static String convertedFileName(String originalDisplayName, boolean hasAlpha) {
        String ext = hasAlpha ? ".png" : ".jpg";
        String name = originalDisplayName == null ? "" : originalDisplayName.trim();
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) {
            name = name.substring(slash + 1);
        }
        StringBuilder cleaned = new StringBuilder(name.length());
        for (int index = 0; index < name.length(); index++) {
            char ch = name.charAt(index);
            if (ch < 0x20 || ch == 0x7f || ch == ':' || ch == '*' || ch == '?'
                || ch == '"' || ch == '<' || ch == '>' || ch == '|') {
                continue;
            }
            cleaned.append(ch);
        }
        String safe = cleaned.toString().trim();
        String lower = safe.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".heic")) {
            safe = safe.substring(0, safe.length() - 5);
        } else if (lower.endsWith(".heif")) {
            safe = safe.substring(0, safe.length() - 5);
        } else if (lower.endsWith(".hif")) {
            safe = safe.substring(0, safe.length() - 4);
        }
        while (safe.startsWith(".")) {
            safe = safe.substring(1);
        }
        while (safe.endsWith(".")) {
            safe = safe.substring(0, safe.length() - 1);
        }
        safe = safe.trim();
        if (safe.isEmpty()) {
            safe = "photo";
        } else if (safe.length() > MAX_FILENAME_BASE_CHARS) {
            safe = safe.substring(0, MAX_FILENAME_BASE_CHARS).trim();
            if (safe.isEmpty()) {
                safe = "photo";
            }
        }
        return safe + ext;
    }

    private static long readUint32BE(byte[] bytes, int offset) {
        return ((long) (bytes[offset] & 0xff) << 24)
            | ((long) (bytes[offset + 1] & 0xff) << 16)
            | ((long) (bytes[offset + 2] & 0xff) << 8)
            | ((long) (bytes[offset + 3] & 0xff));
    }

    private static long readUint64BE(byte[] bytes, int offset) {
        // 超过 Long.MAX_VALUE 的超大无符号尺寸在 512 字节盒头嗅探中视作越界大值截断即可，避免负数误判。
        if ((bytes[offset] & 0x80) != 0) {
            return Long.MAX_VALUE;
        }
        return (readUint32BE(bytes, offset) << 32) | readUint32BE(bytes, offset + 4);
    }

    private static String readFourCC(byte[] bytes, int offset) {
        return new String(bytes, offset, 4, StandardCharsets.US_ASCII);
    }
}
