package com.junxin367.elves;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.webkit.WebSettings;

import androidx.webkit.WebViewCompat;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Android System WebView 最低基线检测策略（ARCH-007）。
 * 2026-12-10 用户拍板 Android WebView 最低基线为 Chromium 99+（原生支持 CSS @layer 与 @import ... layer(...)）。
 * 低于基线时仅做轻量非阻塞中文提示，绝不崩溃、不阻断降级展示。
 */
final class WebViewVersionPolicy {
    // 2026-12-10 用户拍板 Android WebView 最低基线 Chromium 99+，保障原生 CSS Cascade Layers 完整生效。
    static final int MIN_SUPPORTED_CHROMIUM_MAJOR = 99;
    static final int UNKNOWN_MAJOR = -1;

    // Android minSdk 26 起步即 Chromium 58+；收紧可信主版本区间 [50, 500]，
    // 排除定制壳版本号（如 30.1.0）及日期/年份格式版本串（如 2024.05.1）短路跳过 UA 回退，避免误判或漏判。
    private static final int MIN_PLAUSIBLE_CHROMIUM_MAJOR = 50;
    private static final int MAX_PLAUSIBLE_CHROMIUM_MAJOR = 500;

    private static final Pattern VERSION_MAJOR_PATTERN =
        Pattern.compile("^\\s*([0-9]{1,5})(?:\\.[0-9]+|\\s*$)");
    // 兼容带后缀的包版本串（如 "124.0.6367.82-beta"、"98.0.4758.101 (arm64)"），提取纯点分数字版本供统一诊断上报。
    private static final Pattern DIAGNOSTIC_VERSION_PATTERN =
        Pattern.compile("^\\s*([0-9]{1,5}(?:\\.[0-9]+){1,4})(?=$|[\\s\\-_+(/])");
    // 左侧收紧为行首或空白/左括号/分号边界，拒绝 My-Chrome/、Vendor/Chrome/ 等连字符或斜杠伪 token，
    // 保留右侧边界与 [50, 500] 合法主版本区间回退扫描。
    private static final Pattern UA_CHROME_MAJOR_PATTERN =
        Pattern.compile("(?<=^|[\\s(;])Chrome/([0-9]{1,5})(?:\\.[0-9]+)*(?=$|[\\s;)/])");
    private static final Pattern UA_CHROME_VERSION_PATTERN =
        Pattern.compile("(?<=^|[\\s(;])Chrome/(([0-9]{1,5})(?:\\.[0-9]+)*)(?=$|[\\s;)/])");

    static final class DetectionResult {
        final int chromiumMajor;
        final String diagnosticVersion;

        DetectionResult(int chromiumMajor, String diagnosticVersion) {
            this.chromiumMajor = chromiumMajor;
            this.diagnosticVersion = (diagnosticVersion == null || diagnosticVersion.isEmpty())
                ? "unknown" : diagnosticVersion;
        }
    }

    private WebViewVersionPolicy() {}

    static DetectionResult detect(Context context) {
        if (context == null) {
            return new DetectionResult(UNKNOWN_MAJOR, "unknown");
        }
        String packageVersionName = null;
        try {
            PackageInfo info = WebViewCompat.getCurrentWebViewPackage(context);
            if (info != null) {
                packageVersionName = info.versionName;
            }
        } catch (Throwable ignored) {
            // 某些定制 ROM 或缺少 WebView 包时回退 User-Agent 探测，绝不引起启动崩溃。
        }
        String userAgent = null;
        try {
            userAgent = WebSettings.getDefaultUserAgent(context);
        } catch (Throwable ignored) {
            // UA 读取失败时回退 PackageInfo 版本，绝不引起启动崩溃。
        }
        int major = resolveChromiumMajor(userAgent, packageVersionName);
        String diagnosticVersion = resolveDiagnosticVersion(packageVersionName, userAgent);
        return new DetectionResult(major, diagnosticVersion);
    }

    static int detectChromiumMajor(Context context) {
        return detect(context).chromiumMajor;
    }

    // 优先校验 User-Agent 中由 Chromium 引擎自身上报的 Chrome/<major>，
    // 避免 OEM 定制 APK versionName 恰好落入 [50, 500] 区间时短路跳过 UA 导致误判或漏判；
    // 仅当 UA 不可用或不含合法 Chrome/<major> 时回退解析 PackageInfo.versionName。
    static int resolveChromiumMajor(String userAgent, String packageVersionName) {
        int uaMajor = parseChromeMajorFromUserAgent(userAgent);
        if (uaMajor != UNKNOWN_MAJOR) {
            return uaMajor;
        }
        return parsePlausibleMajor(packageVersionName);
    }

    // 统一诊断 webViewVersion 口径：与主版本检测同源，优先采用 UA 中的 Chrome/<ver>，
    // 缺失时回退 PackageInfo.versionName（兼容带 -beta/_oem/(arm64) 等后缀的版本串）。
    static String resolveDiagnosticVersion(String packageVersionName, String userAgent) {
        String uaVersion = parseChromeVersionFromUserAgent(userAgent);
        if (uaVersion != null) {
            return uaVersion;
        }
        String pkgVersion = parseDiagnosticPackageVersion(packageVersionName);
        return pkgVersion != null ? pkgVersion : "unknown";
    }

    static String parseChromeVersionFromUserAgent(String userAgent) {
        if (userAgent == null || userAgent.isEmpty()) {
            return null;
        }
        Matcher matcher = UA_CHROME_VERSION_PATTERN.matcher(userAgent);
        while (matcher.find()) {
            int major = normalizePlausibleMajor(matcher.group(2));
            if (major != UNKNOWN_MAJOR) {
                return matcher.group(1);
            }
        }
        return null;
    }

    static String parseDiagnosticPackageVersion(String versionName) {
        if (versionName == null || versionName.isEmpty()) {
            return null;
        }
        Matcher matcher = DIAGNOSTIC_VERSION_PATTERN.matcher(versionName);
        if (!matcher.find()) {
            return null;
        }
        String candidate = matcher.group(1);
        int dotIdx = candidate.indexOf('.');
        String majorPart = dotIdx > 0 ? candidate.substring(0, dotIdx) : candidate;
        return normalizePlausibleMajor(majorPart) != UNKNOWN_MAJOR ? candidate : null;
    }

    static int parsePlausibleMajor(String versionName) {
        if (versionName == null || versionName.isEmpty()) {
            return UNKNOWN_MAJOR;
        }
        Matcher matcher = VERSION_MAJOR_PATTERN.matcher(versionName);
        if (!matcher.find()) {
            return UNKNOWN_MAJOR;
        }
        return normalizePlausibleMajor(matcher.group(1));
    }

    static int parseChromeMajorFromUserAgent(String userAgent) {
        if (userAgent == null || userAgent.isEmpty()) {
            return UNKNOWN_MAJOR;
        }
        Matcher matcher = UA_CHROME_MAJOR_PATTERN.matcher(userAgent);
        while (matcher.find()) {
            int major = normalizePlausibleMajor(matcher.group(1));
            if (major != UNKNOWN_MAJOR) {
                return major;
            }
        }
        return UNKNOWN_MAJOR;
    }

    static boolean isBelowBaseline(int majorVersion) {
        return majorVersion >= MIN_PLAUSIBLE_CHROMIUM_MAJOR && majorVersion < MIN_SUPPORTED_CHROMIUM_MAJOR;
    }

    static String buildUpgradeNotice(int majorVersion) {
        return "当前系统 Android System WebView 版本（Chromium " + majorVersion
            + "）低于最低要求（Chromium " + MIN_SUPPORTED_CHROMIUM_MAJOR
            + "），部分界面样式可能显示异常。请升级 Android System WebView 至 Chromium "
            + MIN_SUPPORTED_CHROMIUM_MAJOR + " 及以上以获得完整体验。";
    }

    private static int normalizePlausibleMajor(String digits) {
        if (digits == null || digits.isEmpty()) {
            return UNKNOWN_MAJOR;
        }
        try {
            int value = Integer.parseInt(digits);
            return (value >= MIN_PLAUSIBLE_CHROMIUM_MAJOR && value <= MAX_PLAUSIBLE_CHROMIUM_MAJOR)
                ? value : UNKNOWN_MAJOR;
        } catch (NumberFormatException ignored) {
            return UNKNOWN_MAJOR;
        }
    }
}
