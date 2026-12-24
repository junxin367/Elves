package com.junxin367.elves;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 内置浏览器网站显示方式策略（纯 Java 逻辑，便于 JVM 单元测试覆盖）。
 *
 * <p>用户要求：将原先与手机版效果几乎一致的 iPhone 模式替换为平板版（tablet），
 * 与手机版、电脑版拉开三档梯度，并兼容底层 Android Chromium WebView 内核。
 */
final class BrowserDisplayModePolicy {
    static final String MODE_ANDROID = "android";
    static final String MODE_TABLET = "tablet";
    static final String MODE_DESKTOP = "desktop";
    static final String LEGACY_MODE_IPHONE = "iphone";

    // 用户要求（推荐方案）：平板版采用 820px（iPad Air 竖屏标准逻辑宽度），
    // 落在主流响应式前端 768~1023px（md）平板断点，与手机原生宽度（~390px）和电脑版 1280px 形成三档梯度；
    // 需与 BrowserSession 宽视口脚本切换及根滚动策略同步核对。
    static final int TABLET_VIEWPORT_WIDTH = 820;
    static final int DESKTOP_VIEWPORT_WIDTH = 1280;

    // 供 BrowserActivity 设置页与底部工具抽屉两处三段选择器共用的固定顺序（小屏 → 中屏 → 大屏）。
    static final String[] ORDERED_MODES = { MODE_ANDROID, MODE_TABLET, MODE_DESKTOP };

    enum FormFactor {
        MOBILE,
        TABLET,
        DESKTOP
    }

    record MetadataSpec(
        boolean mobile,
        String platform,
        String platformVersion,
        String architecture,
        boolean use64Bitness,
        FormFactor formFactor
    ) { }

    private BrowserDisplayModePolicy() { }

    static boolean isValidMode(String mode) {
        return MODE_ANDROID.equals(mode) || MODE_TABLET.equals(mode) || MODE_DESKTOP.equals(mode);
    }

    static String normalizeStoredMode(String raw) {
        if (MODE_DESKTOP.equals(raw)) return MODE_DESKTOP;
        // 升级平滑迁移：旧版本持久化为 "iphone" 的记录自动映射到新的平板版，避免升级后静默退回手机版。
        if (MODE_TABLET.equals(raw) || LEGACY_MODE_IPHONE.equals(raw)) return MODE_TABLET;
        return MODE_ANDROID;
    }

    static String label(String mode) {
        if (MODE_DESKTOP.equals(mode)) return "电脑版";
        if (MODE_TABLET.equals(mode)) return "平板版";
        return "手机版";
    }

    static int viewportWidth(String mode) {
        if (MODE_DESKTOP.equals(mode)) return DESKTOP_VIEWPORT_WIDTH;
        if (MODE_TABLET.equals(mode)) return TABLET_VIEWPORT_WIDTH;
        return 0;
    }

    static boolean usesWideViewportOverride(String mode) {
        return viewportWidth(mode) > 0;
    }

    static String viewportOverrideScript(int width) {
        if (width <= 0) return "";
        return "(function(){if(window.top!==window)return;"
            + "var content='width=" + width + "';"
            + "function apply(){var metas=document.querySelectorAll('meta[name=viewport]');"
            + "if(metas.length===0){if(!document.head)return;var meta=document.createElement('meta');"
            + "meta.name='viewport';document.head.appendChild(meta);metas=[meta];}"
            + "for(var i=0;i<metas.length;i++){if(metas[i].getAttribute('content')!==content)"
            + "metas[i].setAttribute('content',content);}}"
            + "apply();new MutationObserver(apply).observe(document,{childList:true,subtree:true,"
            + "attributes:true,attributeFilter:['name','content']});})();";
    }

    static String userAgent(String mode, String source) {
        if (MODE_DESKTOP.equals(mode)) return desktopUserAgent(source);
        if (MODE_TABLET.equals(mode)) return tabletUserAgent(source);
        return androidUserAgent(source);
    }

    static String androidUserAgent(String source) {
        String chrome = chromeVersion(source);
        String android = androidVersion(source);
        return "Mozilla/5.0 (Linux; Android " + android + "; K) "
            + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + chrome
            + " Mobile Safari/537.36";
    }

    /**
     * 平板版 UA：采用标准 Android Chromium 平板 Reduced UA（去掉 Mobile 词元），
     * 既可避免网站强制跳转 m. 手机站，又与 WebView 底层 Chromium 内核一致，避免冒充 Safari 触发兼容分支。
     */
    static String tabletUserAgent(String source) {
        String chrome = chromeVersion(source);
        String android = androidVersion(source);
        return "Mozilla/5.0 (Linux; Android " + android + "; K) "
            + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + chrome
            + " Safari/537.36";
    }

    static String desktopUserAgent(String source) {
        String chrome = chromeVersion(source);
        return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + chrome
            + " Safari/537.36";
    }

    static MetadataSpec metadataSpec(String mode, String source) {
        if (MODE_DESKTOP.equals(mode)) {
            return new MetadataSpec(false, "Windows", "10.0.0", "x86", true, FormFactor.DESKTOP);
        }
        String android = androidVersion(source);
        if (MODE_TABLET.equals(mode)) {
            return new MetadataSpec(false, "Android", android, "arm", false, FormFactor.TABLET);
        }
        return new MetadataSpec(true, "Android", android, "arm", false, FormFactor.MOBILE);
    }

    static String chromeVersion(String source) {
        return matchGroup(source, "Chrome/([0-9.]+)", "120.0.0.0");
    }

    static String androidVersion(String source) {
        return matchGroup(source, "Android\\s+([^;)]*)", "13");
    }

    private static String matchGroup(String source, String expression, String fallback) {
        if (source == null) return fallback;
        Matcher matcher = Pattern.compile(expression).matcher(source);
        return matcher.find() ? matcher.group(1) : fallback;
    }
}
