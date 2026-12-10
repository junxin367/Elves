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
    // 左侧收紧为行首或空白/左括号/分号边界，拒绝 My-Chrome/、Vendor/Chrome/ 等连字符或斜杠伪 token，
    // 保留右侧边界与 [50, 500] 合法主版本区间回退扫描。
    private static final Pattern UA_CHROME_MAJOR_PATTERN =
        Pattern.compile("(?<=^|[\\s(;])Chrome/([0-9]{1,5})(?:\\.[0-9]+)*(?=$|[\\s;)/])");

    private WebViewVersionPolicy() {}

    static int detectChromiumMajor(Context context) {
        if (context == null) {
            return UNKNOWN_MAJOR;
        }
        try {
            PackageInfo info = WebViewCompat.getCurrentWebViewPackage(context);
            if (info != null) {
                int major = parsePlausibleMajor(info.versionName);
                if (major != UNKNOWN_MAJOR) {
                    return major;
                }
            }
        } catch (Throwable ignored) {
            // 某些定制 ROM 或缺少 WebView 包时回退 User-Agent 探测，绝不引起启动崩溃。
        }
        try {
            String userAgent = WebSettings.getDefaultUserAgent(context);
            return parseChromeMajorFromUserAgent(userAgent);
        } catch (Throwable ignored) {
            return UNKNOWN_MAJOR;
        }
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
