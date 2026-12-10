package com.junxin367.elves;

/**
 * 纯 Java JVM 单元测试（零外部测试框架依赖，随 Gradle debugUnitTest 编译并可由 JDK 直接执行）。
 * 覆盖 Android WebView 最低基线检测策略（WebViewVersionPolicy）的版本解析、区间收紧、UA 边界与中文升级提示。
 */
public final class WebViewVersionPolicyTest {
    private static int passed;

    public static void main(String[] args) {
        testSupportedVersionsDoNotWarn();
        testBelowBaselineVersionsWarn();
        testImplausibleOrCustomPackageVersionsReturnUnknownForUaFallback();
        testUserAgentParsingAndBoundaryGuards();
        testBuildUpgradeNoticeContainsVersionAndBaselineGuidance();
        System.out.println("WebViewVersionPolicyTest: ALL " + passed + " tests passed.");
    }

    private static void testSupportedVersionsDoNotWarn() {
        int baseline = WebViewVersionPolicy.parsePlausibleMajor("99.0.4844.88");
        checkEquals(99, baseline, "99.0.4844.88 应解析为主版本 99");
        check(!WebViewVersionPolicy.isBelowBaseline(baseline), "Chromium 99 达到最低基线不应告警");

        int modern = WebViewVersionPolicy.parsePlausibleMajor("131.0.6778.104");
        checkEquals(131, modern, "131.0.6778.104 应解析为主版本 131");
        check(!WebViewVersionPolicy.isBelowBaseline(modern), "Chromium 131 不应告警");

        int padded = WebViewVersionPolicy.parsePlausibleMajor(" 99.0.4844.88 ");
        checkEquals(99, padded, "带前后空白的 99.0.4844.88 应解析为主版本 99");
        check(!WebViewVersionPolicy.isBelowBaseline(padded), "带空白的 Chromium 99 不应告警");

        int upperBound = WebViewVersionPolicy.parsePlausibleMajor("500.0.0.0");
        checkEquals(500, upperBound, "可信区间上界 500 应正常解析");
        check(!WebViewVersionPolicy.isBelowBaseline(upperBound), "Chromium 500 不应告警");
        passed++;
    }

    private static void testBelowBaselineVersionsWarn() {
        int ninetyEight = WebViewVersionPolicy.parsePlausibleMajor("98.0.4758.101");
        checkEquals(98, ninetyEight, "98.0.4758.101 应解析为主版本 98");
        check(WebViewVersionPolicy.isBelowBaseline(ninetyEight), "Chromium 98 低于 99 基线必须告警");

        int eightyThree = WebViewVersionPolicy.parsePlausibleMajor("83.0.4103.106");
        checkEquals(83, eightyThree, "83.0.4103.106 应解析为主版本 83");
        check(WebViewVersionPolicy.isBelowBaseline(eightyThree), "Chromium 83 低于 99 基线必须告警");

        int trailingSpace = WebViewVersionPolicy.parsePlausibleMajor("98 ");
        checkEquals(98, trailingSpace, "带尾部空白的 \"98 \" 应正确解析为主版本 98");
        check(WebViewVersionPolicy.isBelowBaseline(trailingSpace), "\"98 \" 低于 99 基线必须告警");

        int padded = WebViewVersionPolicy.parsePlausibleMajor(" 98 ");
        checkEquals(98, padded, "前后带空白的 \" 98 \" 应解析为主版本 98");
        check(WebViewVersionPolicy.isBelowBaseline(padded), "\" 98 \" 必须告警");

        int lowerBound = WebViewVersionPolicy.parsePlausibleMajor("50.0.2661.89");
        checkEquals(50, lowerBound, "可信区间下界 50 应正常解析");
        check(WebViewVersionPolicy.isBelowBaseline(lowerBound), "Chromium 50 低于 99 基线必须告警");
        passed++;
    }

    private static void testImplausibleOrCustomPackageVersionsReturnUnknownForUaFallback() {
        // 定制 ROM 日期/年份版本号或低壳号必须返回 UNKNOWN_MAJOR (-1)，避免短路跳过 User-Agent 回退。
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR, WebViewVersionPolicy.parsePlausibleMajor("2024.05.1"),
            "年份格式版本 2024.05.1 超出 500 上限必须返回 -1 以回退 UA");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR, WebViewVersionPolicy.parsePlausibleMajor("501.0.0.0"),
            "超过 500 上限的版本 501.0.0.0 必须返回 -1");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR, WebViewVersionPolicy.parsePlausibleMajor("30.1.0"),
            "旧壳版本号 30.1.0 低于 50 下限必须返回 -1 以回退 UA");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR, WebViewVersionPolicy.parsePlausibleMajor("49.0.2623.112"),
            "低于 50 下限的版本 49.0.2623.112 必须返回 -1");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR, WebViewVersionPolicy.parsePlausibleMajor("Android System WebView"),
            "非数字包描述必须返回 -1");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR, WebViewVersionPolicy.parsePlausibleMajor("98a"),
            "非法字母后缀 98a 必须返回 -1");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR, WebViewVersionPolicy.parsePlausibleMajor("98-foo"),
            "非法连字符后缀 98-foo 必须返回 -1");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR, WebViewVersionPolicy.parsePlausibleMajor("98."),
            "尾随空点号 98. 必须返回 -1");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR, WebViewVersionPolicy.parsePlausibleMajor(""),
            "空串必须返回 -1");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR, WebViewVersionPolicy.parsePlausibleMajor("   "),
            "空白串必须返回 -1");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR, WebViewVersionPolicy.parsePlausibleMajor(null),
            "null 必须返回 -1");

        check(!WebViewVersionPolicy.isBelowBaseline(WebViewVersionPolicy.UNKNOWN_MAJOR),
            "未知版本 (-1) 不得误告警");
        check(!WebViewVersionPolicy.isBelowBaseline(30), "低于可信下界 50 的数字不得误告警");
        check(!WebViewVersionPolicy.isBelowBaseline(49), "49 低于可信下界 50 不得误告警");
        check(!WebViewVersionPolicy.isBelowBaseline(2024), "年份数字 2024 不得误告警");
        passed++;
    }

    private static void testUserAgentParsingAndBoundaryGuards() {
        String ua98 = "Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 "
            + "(KHTML, like Gecko) Version/4.0 Chrome/98.0.4758.101 Mobile Safari/537.36";
        int parsed98 = WebViewVersionPolicy.parseChromeMajorFromUserAgent(ua98);
        checkEquals(98, parsed98, "标准 UA Chrome/98.0.4758.101 应解析为 98");
        check(WebViewVersionPolicy.isBelowBaseline(parsed98), "UA 解析出的 Chromium 98 必须告警");

        String ua99 = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 "
            + "(KHTML, like Gecko) Version/4.0 Chrome/99.0.4844.88 Mobile Safari/537.36";
        int parsed99 = WebViewVersionPolicy.parseChromeMajorFromUserAgent(ua99);
        checkEquals(99, parsed99, "标准 UA Chrome/99.0.4844.88 应解析为 99");
        check(!WebViewVersionPolicy.isBelowBaseline(parsed99), "UA 解析出的 Chromium 99 不应告警");

        checkEquals(98, WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 Chrome/98"),
            "串尾纯主版本 Chrome/98 应准确解析为 98");
        checkEquals(98, WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 (Chrome/98; wv)"),
            "分号边界 Chrome/98; 应准确解析为 98");
        checkEquals(98, WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 (Chrome/98)"),
            "右括号边界 Chrome/98) 应准确解析为 98");
        checkEquals(98, WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 Chrome/98/mobile"),
            "斜杠边界 Chrome/98/ 应准确解析为 98");

        // 拒绝伪标记与非法尾随字符
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent(
                "Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) CriOS/98.0.4758.101 Mobile Safari/604.1"),
            "CriOS/98.0 不是 Chrome/ 标记必须拒绝");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 Chrome/98a Mobile Safari/537.36"),
            "Chrome/98a 尾随字母必须拒绝");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 Chrome/98-foo Mobile Safari/537.36"),
            "Chrome/98-foo 尾随连字符标识必须拒绝");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 Chrome/98.0a Mobile Safari/537.36"),
            "Chrome/98.0a 次版本尾随字母必须拒绝");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 HeadlessChrome/98.0.4758.101"),
            "HeadlessChrome/98.0 不满足词边界必须拒绝");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 Chrome/2024.05.1 Mobile Safari/537.36"),
            "UA 中超上限版本号 2024 必须拒绝");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 Chrome/30.0.1599.101 Mobile Safari/537.36"),
            "UA 中低于下限版本号 30 必须拒绝");
        // 左侧边界收紧（跳过连字符/斜杠伪 token）与非法主版本回退扫描
        checkEquals(120,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent("My-Chrome/80.0 Chrome/120.0.0.0"),
            "应跳过连字符伪 token My-Chrome/80.0 并命中后续合法 Chrome/120.0.0.0");
        checkEquals(120,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent("Vendor/Chrome/80.0 Chrome/120.0.0.0"),
            "应跳过斜杠伪 token Vendor/Chrome/80.0 并命中后续合法 Chrome/120.0.0.0");
        int fallback98 = WebViewVersionPolicy.parseChromeMajorFromUserAgent(
            "Chrome/2024.05.1 Chrome/98.0.4758.101");
        checkEquals(98, fallback98,
            "应跳过非法年份号 Chrome/2024.05.1 并回退匹配后续合法 Chrome/98.0.4758.101");
        check(WebViewVersionPolicy.isBelowBaseline(fallback98),
            "回退匹配到的 Chromium 98 低于 99 基线必须判定为旧版需要告警");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 My-Chrome/80.0 Mobile Safari/537.36"),
            "孤立连字符伪 token My-Chrome/80.0 必须拒绝");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent("Mozilla/5.0 Vendor/Chrome/80.0 Mobile Safari/537.36"),
            "孤立斜杠伪 token Vendor/Chrome/80.0 必须拒绝");

        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent(""),
            "空 UA 必须返回 -1");
        checkEquals(WebViewVersionPolicy.UNKNOWN_MAJOR,
            WebViewVersionPolicy.parseChromeMajorFromUserAgent(null),
            "null UA 必须返回 -1");
        passed++;
    }

    private static void testBuildUpgradeNoticeContainsVersionAndBaselineGuidance() {
        String notice = WebViewVersionPolicy.buildUpgradeNotice(98);
        check(notice != null && !notice.isEmpty(), "升级提示文案不能为空");
        check(notice.contains("Chromium 98"), "升级提示必须包含检测到的当前主版本号 Chromium 98");
        check(notice.contains("Chromium 99"), "升级提示必须包含最低要求版本号 Chromium 99");
        check(notice.contains("Android System WebView"), "升级提示必须指明 Android System WebView 组件");
        check(notice.contains("低于最低要求") && notice.contains("请升级"),
            "升级提示必须包含清晰的中文升级指引");
        passed++;
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    private static void checkEquals(Object expected, Object actual, String message) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError(message + " (expected=" + expected + ", actual=" + actual + ")");
        }
    }
}
