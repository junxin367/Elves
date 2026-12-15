package com.junxin367.elves;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;

/**
 * 纯 Java JVM 单元测试（零外部测试框架依赖，随 Gradle debugUnitTest 编译并可由 JDK 直接执行）。
 * 覆盖 UI-013 Android 原生 HEIC/HEIF 魔数嗅探、AVIF 隔离、尺寸安全上限与文件名净化策略。
 */
public final class HeifImagePolicyTest {
    private static int passed;

    public static void main(String[] args) {
        testExclusiveHeifBrandsAlwaysDetected();
        testGenericMif1ContainerRequiresHeifHintAndExcludesAvif();
        testExtended64BitFtypBoxSupported();
        testNonHeifFilesNeverMisclassifiedEvenWithHeicExtension();
        testComputeTargetSizeRespectsLimitsAndDownsamplesLargePhotos();
        testConvertedFileNameSanitizesAndReplacesExtension();
        testDiagnosticsEventNameValid();
        System.out.println("HeifImagePolicyTest: ALL " + passed + " tests passed.");
    }

    private static void testExclusiveHeifBrandsAlwaysDetected() {
        byte[] heic = buildFtypBox("heic", "mif1", "heic");
        check(
            HeifImagePolicy.isHeifImage(heic, heic.length, "application/octet-stream", "unnamed"),
            "标准 heic 品牌即使 MIME 为 octet-stream 且无后缀也必须识别为 HEIF"
        );
        byte[] heix = buildFtypBox("heix", "mif1", "heix");
        check(
            HeifImagePolicy.isHeifImage(heix, heix.length, null, null),
            "10-bit heix 品牌必须识别为 HEIF"
        );
        byte[] compatOnly = buildFtypBox("mif1", "miaf", "heic");
        check(
            HeifImagePolicy.isHeifImage(compatOnly, compatOnly.length, null, "IMG_001"),
            "major_brand=mif1 但 compatible_brands 含 heic 时必须识别为 HEIF"
        );
        byte[] sequence = buildFtypBox("hevc", "msf1", "hevc");
        check(
            HeifImagePolicy.isHeifImage(sequence, sequence.length, "", ""),
            "hevc 序列品牌必须识别为 HEIF"
        );
        passed++;
    }

    private static void testGenericMif1ContainerRequiresHeifHintAndExcludesAvif() {
        byte[] avifMajor = buildFtypBox("avif", "mif1", "miaf");
        check(
            !HeifImagePolicy.isHeifImage(avifMajor, avifMajor.length, "image/avif", "photo.avif"),
            "AVIF 主品牌绝不能误判为 HEIF"
        );
        byte[] avifWithWrongHint = buildFtypBox("mif1", "avif", "miaf");
        check(
            !HeifImagePolicy.isHeifImage(avifWithWrongHint, avifWithWrongHint.length, "image/heic", "fake.heic"),
            "含 avif 兼容品牌的文件即使改名 .heic 也绝不能劫持为 HEIF"
        );
        byte[] avis = buildFtypBox("avis", "msf1", "miaf");
        check(
            !HeifImagePolicy.isHeifImage(avis, avis.length, "image/heif", "anim.heif"),
            "avis 动画品牌绝不能误判为 HEIF"
        );
        byte[] mif1WithHeifMime = buildFtypBox("mif1", "miaf");
        check(
            HeifImagePolicy.isHeifImage(mif1WithHeifMime, mif1WithHeifMime.length, "image/heif; charset=binary", "photo"),
            "纯 mif1 容器配合 image/heif MIME 应识别为 HEIF"
        );
        check(
            HeifImagePolicy.isHeifImage(mif1WithHeifMime, mif1WithHeifMime.length, null, "CAMERA_01.HIF"),
            "纯 mif1 容器配合 .hif 扩展名应识别为 HEIF"
        );
        check(
            !HeifImagePolicy.isHeifImage(mif1WithHeifMime, mif1WithHeifMime.length, "application/octet-stream", "blob.bin"),
            "无 HEIF 专属品牌且无 HEIF MIME/后缀的通用 mif1 容器不应误判"
        );
        passed++;
    }

    private static void testExtended64BitFtypBoxSupported() {
        byte[] ext = buildExtended64FtypBox("heic", "mif1");
        check(
            HeifImagePolicy.isHeifImage(ext, ext.length, null, null),
            "64 位扩展盒尺寸的 heic ftyp 必须正确解析"
        );
        byte[] extAvif = buildExtended64FtypBox("avif", "mif1");
        check(
            !HeifImagePolicy.isHeifImage(extAvif, extAvif.length, "image/heic", "x.heic"),
            "64 位扩展盒尺寸的 avif ftyp 不得误判为 HEIF"
        );
        byte[] truncated = new byte[20];
        truncated[3] = 1;
        truncated[4] = 'f';
        truncated[5] = 't';
        truncated[6] = 'y';
        truncated[7] = 'p';
        check(
            !HeifImagePolicy.isHeifImage(truncated, truncated.length, "image/heic", "x.heic"),
            "截断的 64 位 ftyp 盒必须返回 false"
        );
        passed++;
    }

    private static void testNonHeifFilesNeverMisclassifiedEvenWithHeicExtension() {
        byte[] jpeg = new byte[] {
            (byte) 0xff, (byte) 0xd8, (byte) 0xff, (byte) 0xe0,
            0, 16, 'J', 'F', 'I', 'F', 0, 1, 1, 0, 0, 1
        };
        check(
            !HeifImagePolicy.isHeifImage(jpeg, jpeg.length, "image/heic", "renamed.heic"),
            "JPEG 字节即使伪装成 .heic 和 image/heic 也绝不能误判为 HEIF"
        );
        byte[] png = new byte[] {
            (byte) 0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a,
            0, 0, 0, 13, 'I', 'H', 'D', 'R'
        };
        check(
            !HeifImagePolicy.isHeifImage(png, png.length, "image/heif", "renamed.heif"),
            "PNG 字节绝不能误判为 HEIF"
        );
        byte[] mp4 = buildFtypBox("isom", "iso2", "mp41");
        check(
            !HeifImagePolicy.isHeifImage(mp4, mp4.length, "video/mp4", "clip.mp4"),
            "MP4 视频容器绝不能误判为 HEIF"
        );
        check(!HeifImagePolicy.isHeifImage(null, 0, "image/heic", "a.heic"), "null 缓冲返回 false");
        check(!HeifImagePolicy.isHeifImage(new byte[8], 8, "image/heic", "a.heic"), "过短缓冲返回 false");
        passed++;
    }

    private static void testComputeTargetSizeRespectsLimitsAndDownsamplesLargePhotos() {
        checkNull(HeifImagePolicy.computeTargetSize(0, 100), "宽为 0 必须拒绝");
        checkNull(HeifImagePolicy.computeTargetSize(100, -1), "高为负必须拒绝");
        checkNull(HeifImagePolicy.computeTargetSize(16_385, 100), "宽超 16384 必须拒绝");
        checkNull(HeifImagePolicy.computeTargetSize(100, 16_385), "高超 16384 必须拒绝");
        checkNull(HeifImagePolicy.computeTargetSize(12_000, 10_000), "总像素超 1 亿必须拒绝");

        int[] phone12Mp = HeifImagePolicy.computeTargetSize(4032, 3024);
        check(phone12Mp != null && phone12Mp[0] == 4032 && phone12Mp[1] == 3024, "12MP 照片应保持 1:1 原分辨率");

        int[] phone24Mp = HeifImagePolicy.computeTargetSize(5712, 4284);
        check(phone24Mp != null && phone24Mp[0] == 5712 && phone24Mp[1] == 4284, "24MP 照片应保持 1:1 原分辨率");

        int[] phone50Mp = HeifImagePolicy.computeTargetSize(8160, 6120);
        check(phone50Mp != null, "50MP 合法照片应返回安全下采样目标尺寸");
        check(phone50Mp[0] < 8160 && phone50Mp[1] < 6120, "超 25MP 照片应等比缩小");
        // 产品规定解码目标不超过 25MP，不能用生产常量本身作为期望值。
        check((long) phone50Mp[0] * phone50Mp[1] <= 25_000_000L, "缩小后总像素不得超 25MP 上限");
        double origRatio = 8160.0 / 6120.0;
        double scaledRatio = (double) phone50Mp[0] / (double) phone50Mp[1];
        check(Math.abs(origRatio - scaledRatio) < 0.01, "缩小后宽高比应保持一致");
        passed++;
    }

    private static void testConvertedFileNameSanitizesAndReplacesExtension() {
        checkEquals("IMG_20261212.jpg", HeifImagePolicy.convertedFileName("IMG_20261212.HEIC", false), "HEIC 转不透明 JPEG 应保留主名并改后缀为 .jpg");
        checkEquals("sticker.png", HeifImagePolicy.convertedFileName("sticker.heif", true), "透明 HEIF 转 PNG 应改后缀为 .png");
        checkEquals("shot.jpg", HeifImagePolicy.convertedFileName("../../DCIM/Camera/shot.hif", false), "路径穿越前缀必须剥离");
        checkEquals("photo.jpg", HeifImagePolicy.convertedFileName(".../.heic", false), "清空后的文件名应回退为 photo.jpg");
        checkEquals("photo.png", HeifImagePolicy.convertedFileName(null, true), "空文件名应回退为 photo.png");
        checkEquals("a_b.jpg", HeifImagePolicy.convertedFileName("a:b?*<>|.heic".replace(':', '_'), false), "非法字符应被清除");
        String longName = "a".repeat(120) + ".heic";
        String convertedLong = HeifImagePolicy.convertedFileName(longName, false);
        check(convertedLong.length() == 84 && convertedLong.endsWith(".jpg"), "超长主名应安全截断为 80 字符加后缀");
        passed++;
    }

    private static void testDiagnosticsEventNameValid() {
        check(DiagnosticsPolicy.validName("native.heif-convert"), "诊断事件名 native.heif-convert 必须满足 DiagnosticsPolicy 白名单格式");
        passed++;
    }

    private static byte[] buildFtypBox(String majorBrand, String... compatBrands) {
        int size = 16 + compatBrands.length * 4;
        ByteBuffer buf = ByteBuffer.allocate(size);
        buf.putInt(size);
        buf.put("ftyp".getBytes(StandardCharsets.US_ASCII));
        buf.put(majorBrand.getBytes(StandardCharsets.US_ASCII));
        buf.putInt(0);
        for (String brand : compatBrands) {
            buf.put(brand.getBytes(StandardCharsets.US_ASCII));
        }
        return buf.array();
    }

    private static byte[] buildExtended64FtypBox(String majorBrand, String... compatBrands) {
        int size = 24 + compatBrands.length * 4;
        ByteBuffer buf = ByteBuffer.allocate(size);
        buf.putInt(1);
        buf.put("ftyp".getBytes(StandardCharsets.US_ASCII));
        buf.putLong(size);
        buf.put(majorBrand.getBytes(StandardCharsets.US_ASCII));
        buf.putInt(0);
        for (String brand : compatBrands) {
            buf.put(brand.getBytes(StandardCharsets.US_ASCII));
        }
        return buf.array();
    }

    private static void check(boolean condition, String message) {
        if (!condition) {
            throw new AssertionError(message);
        }
    }

    private static void checkNull(Object actual, String message) {
        if (actual != null) {
            throw new AssertionError(message + " (actual=" + actual + ")");
        }
    }

    private static void checkEquals(Object expected, Object actual, String message) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError(message + " (expected=" + expected + ", actual=" + actual + ")");
        }
    }
}
