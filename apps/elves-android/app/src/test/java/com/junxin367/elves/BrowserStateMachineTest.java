package com.junxin367.elves;

/**
 * 纯 Java JVM 单元测试（零外部测试框架依赖，随 Gradle debugUnitTest 编译并可由 JDK 直接执行）。
 * 覆盖导航状态机（BrowserNavigationState）、UI 双向投影（BrowserUiState）与地址工具（BrowserAddressHelper）。
 */
public final class BrowserStateMachineTest {
    private static int passed;

    public static void main(String[] args) {
        testDefaultPortNormalizationAndOrigin();
        testHomeLeaveClearHistoryAndStopBeforeCommit();
        testInPageLinkStopRestoresCommittedDocument();
        testOldPageReplaceStateCannotHijackPendingNavigation();
        testSpaSameDocumentBackRestoresFinishedState();
        testPostFormErrorBeforePageStarted();
        testReloadBeforeCommitFallsBackToNavigate();
        testLeavingHomeToSameUrlHashForcesFullLoad();
        testInPageLinkRedirectThenCommit();
        testStopAfterPageStartedKeepsCommittedOrFallsBack();
        testUrlNormalizationUnderscorePercentIpv6AndHsts();
        testDownload204AndSameHashLinkNeverLeaveZombiePending();
        testPostFragmentErrorAndStateMachineFailurePreservation();
        testSameDocGuardedAgainstPendingAndFailedPage();
        testStopAfterPageStartedConsumesClearHistoryAndFinishes();
        testSslMainFrameCandidateClassification();
        testEncodedSlashEmojiPortBoundsAndNullSafety();
        testStartedInPageLinkRejectsStaleOldErrorAndAllowsCommittedFinishBeforeStart();
        testHashFragmentSameDocWithUnstartedPendingAndStopRestoreFinished();
        testUiStateSheetCloseOnUaSwitch();
        testUiStateOverlayMutualExclusionAndAutoClose();
        testUiStateKeyboardHideAndSubPageBack();
        testUiStateLayeredSystemBackMatrix();
        testUiStateTabsPageAndSystemBack();
        testUiStateInvalidatedResetsEverything();
        testAddressHelperPortSuffixCurlAndFirstGlyph();
        testWorkspacePreviewCrossDirectoryAssetsAndIsolation();
        testRoutePolicyRelativeLocalFileDetection();
        testDisplayModePolicyTabletReplacementAndMigration();
        System.out.println("BrowserStateMachineTest: ALL " + passed + " tests passed.");
    }

    private static void testDefaultPortNormalizationAndOrigin() {
        check(BrowserNavigationState.sameAddress("http://localhost:80/", "http://localhost/"),
            "HTTP :80 应与默认端口等价");
        check(BrowserNavigationState.sameAddress("http://localhost:80", "http://localhost/"),
            "HTTP 缺省根路径与 :80 应等价");
        check(BrowserNavigationState.sameAddress("https://example.com:443/app?a=1", "https://example.com/app?a=1"),
            "HTTPS :443 应与默认端口等价");
        check(!BrowserNavigationState.sameAddress("http://localhost:8080/", "http://localhost/"),
            "非默认端口不应误判等价");
        checkEquals("http://localhost", BrowserNavigationState.webOrigin("http://localhost:80/a"),
            "webOrigin 应归一化 HTTP :80");
        checkEquals("https://example.com", BrowserNavigationState.webOrigin("https://example.com:443/a"),
            "webOrigin 应归一化 HTTPS :443");
        checkEquals("http://localhost:5173", BrowserNavigationState.webOrigin("http://localhost:5173/a"),
            "webOrigin 应保留非默认端口");

        BrowserNavigationState nav = new BrowserNavigationState();
        nav.beginNavigation("http://localhost:80/app", "http://localhost:80/app", "http://localhost", false);
        check(nav.acceptPageStarted("http://localhost/app", "http://localhost/app", "http://localhost", false, false),
            "Chromium 剥离 :80 后 onPageStarted 必须匹配 pending");
        BrowserNavigationState.PageFinishedResult done = nav.acceptPageFinished(
            "http://localhost/app", "http://localhost/app", "http://localhost", "App", false);
        check(done.accepted() && !done.failed(), "Chromium 剥离 :80 后 onPageFinished 必须成功提交");
        passed++;
    }

    private static void testHomeLeaveClearHistoryAndStopBeforeCommit() {
        BrowserNavigationState nav = new BrowserNavigationState();
        // 1. 访问 A 并完成提交
        nav.beginNavigation("http://a.test/", "http://a.test/", "http://a.test", false);
        check(nav.acceptPageStarted("http://a.test/", "http://a.test/", "http://a.test", false, false), "A start");
        BrowserNavigationState.VisitedHistoryResult visitedA =
            nav.acceptVisitedHistory("http://a.test/", "http://a.test/", "http://a.test", "Page A");
        check(visitedA.accepted() && visitedA.shouldClearHistory(), "离开首页首次提交必须触发 clearHistory");
        nav.acceptPageFinished("http://a.test/", "http://a.test/", "http://a.test", "Page A", false);
        check(nav.canStepHistory(true), "提交后允许后退/前进");

        // 2. 回首页后再开慢速页面 B，在 onPageStarted 前停止加载
        nav.enterHome();
        check(nav.isHome() && !nav.hasCommittedSinceHome(), "回首页后无已提交文档");
        nav.beginNavigation("http://b.test/", "http://b.test/", "http://b.test", false);
        check(!nav.canStepHistory(true), "离开首页尚未提交前禁止后退回首页前旧页 A");

        BrowserNavigationState.StopResult stop =
            nav.stopLoading("http://a.test/", "http://a.test/", "http://a.test", "Page A");
        checkEquals(BrowserNavigationState.StopOutcome.SHOW_HOME, stop.outcome(),
            "离开首页未提交时停止加载必须回首页，绝不能复活首页前旧页 A");
        check(nav.isHome(), "停止后状态应回到 HOME");
        passed++;
    }

    /** 回归测试（终审 Bug #1）：页内链接经 shouldOverrideUrlLoading 触发后在首字节前停止加载，必须完整还原原已提交文档与来源。 */
    private static void testInPageLinkStopRestoresCommittedDocument() {
        BrowserNavigationState nav = new BrowserNavigationState();
        String previewBrowserUrl = "https://preview-abc.local/index.html";
        String previewDisplayUrl = "https://harness.test/api/workspace/view/t1/index.html";
        String previewOrigin = "https://preview-abc.local";

        nav.beginNavigation(previewBrowserUrl, previewDisplayUrl, previewOrigin, false);
        nav.acceptPageStarted(previewBrowserUrl, previewDisplayUrl, previewOrigin, false, false);
        nav.acceptVisitedHistory(previewBrowserUrl, previewDisplayUrl, previewOrigin, "Preview");
        nav.acceptPageFinished(previewBrowserUrl, previewDisplayUrl, previewOrigin, "Preview", false);

        // 页内点击慢速外链 B（shouldOverrideUrlLoading）
        nav.beginInPageLinkOrRedirect("https://slow.example/out", "https://slow.example/out", "https://slow.example");
        check(nav.pending() != null && !nav.pending().started(), "页内链接应建立未开始的 pending 导航");
        checkEquals(previewOrigin, nav.activeOrigin(), "未进入 onPageStarted 前 activeOrigin 应保持原页避免中断原页诊断");
        checkEquals(previewDisplayUrl, nav.activeDisplayUrl(), "未进入 onPageStarted 前地址栏应保持原页");

        // 在 onPageStarted(B) 到达前用户点击停止加载
        BrowserNavigationState.StopResult stop =
            nav.stopLoading(previewBrowserUrl, previewDisplayUrl, previewOrigin, "Preview");
        checkEquals(BrowserNavigationState.StopOutcome.RESTORE_COMMITTED, stop.outcome(),
            "页内链接未开始时停止加载必须返回 RESTORE_COMMITTED");
        check(stop.restoredDocument() != null, "必须返回完整原文档快照以便恢复工作区预览授权");
        checkEquals(previewBrowserUrl, stop.restoredDocument().browserUrl(), "应还原原预览 browserUrl");
        checkEquals(previewDisplayUrl, nav.activeDisplayUrl(), "应还原原地址栏 displayUrl");
        checkEquals(previewOrigin, nav.activeOrigin(), "应还原原页 networkPageOrigin 避免诊断录制失效");
        check(nav.isMainFrameStarted() && nav.isMainFrameFinished(), "还原后帧状态应保持已提交且已完成");
        check(!nav.shouldReloadViaNavigate(previewBrowserUrl), "还原后正常刷新应直接走 view.reload()");
        passed++;
    }

    private static void testOldPageReplaceStateCannotHijackPendingNavigation() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.beginNavigation("http://a.test/1", "http://a.test/1", "http://a.test", false);
        nav.acceptPageStarted("http://a.test/1", "http://a.test/1", "http://a.test", false, false);
        nav.acceptVisitedHistory("http://a.test/1", "http://a.test/1", "http://a.test", "A1");
        nav.acceptPageFinished("http://a.test/1", "http://a.test/1", "http://a.test", "A1", false);

        // 发起到慢速页面 B 的导航
        nav.beginNavigation("http://b.test/", "http://b.test/", "http://b.test", false);

        // 旧页 A 在 B 启动前调用 history.replaceState("/2")
        BrowserNavigationState.VisitedHistoryResult hijacked =
            nav.acceptVisitedHistory("http://a.test/2", "http://a.test/2", "http://a.test", "A2");
        check(!hijacked.accepted(), "未开始新导航期间必须丢弃旧页的 replaceState/pushState 回调");
        checkEquals("http://b.test/", nav.activeBrowserUrl(), "pending 导航地址不得被旧页覆盖");

        // 随后 B 发生错误仍能正常匹配
        check(nav.acceptMainFrameError("http://b.test/", "http://b.test/", "http://b.test", "GET"),
            "B 自身错误回调必须仍可匹配");
        passed++;
    }

    private static void testSpaSameDocumentBackRestoresFinishedState() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.beginNavigation("http://spa.test/b", "http://spa.test/b", "http://spa.test", false);
        nav.acceptPageStarted("http://spa.test/b", "http://spa.test/b", "http://spa.test", false, false);
        nav.acceptVisitedHistory("http://spa.test/b", "http://spa.test/b", "http://spa.test", "B");
        nav.acceptPageFinished("http://spa.test/b", "http://spa.test/b", "http://spa.test", "B", false);

        // 后退至 SPA pushState 产生的 /a（路径不同，但 WebView 走同文档回退只触发 doUpdateVisitedHistory）
        nav.beginNavigation("http://spa.test/a", "http://spa.test/a", "http://spa.test", false);
        BrowserNavigationState.VisitedHistoryResult back =
            nav.acceptVisitedHistory("http://spa.test/a", "http://spa.test/a", "http://spa.test", "A");
        check(back.accepted() && back.sameDocumentFinished(), "SPA 同文档后退必须标记 sameDocumentFinished");
        check(nav.isMainFrameStarted() && nav.isMainFrameFinished(), "SPA 同文档后退后必须恢复完成态");
        check(nav.updateTitle("A Updated"), "SPA 同文档后退后动态标题变更应可正常记入历史");
        passed++;
    }

    private static void testPostFormErrorBeforePageStarted() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.beginNavigation("http://app.local/login", "http://app.local/login", "http://app.local", false);
        nav.acceptPageStarted("http://app.local/login", "http://app.local/login", "http://app.local", false, false);
        nav.acceptVisitedHistory("http://app.local/login", "http://app.local/login", "http://app.local", "Login");
        nav.acceptPageFinished("http://app.local/login", "http://app.local/login", "http://app.local", "Login", false);

        // POST 表单提交不走 shouldOverrideUrlLoading，HTTP 500 先于 onPageStarted 到达
        check(nav.acceptMainFrameError("http://app.local/auth/submit", "http://app.local/auth/submit",
            "http://app.local", "POST"), "稳定态非 GET 主文档错误必须放行");
        check(nav.acceptPageStarted("http://app.local/auth/submit", "http://app.local/auth/submit",
            "http://app.local", false, true), "随后的 onPageStarted 应匹配 POST 目标并保留失败态");
        BrowserNavigationState.PageFinishedResult finished = nav.acceptPageFinished(
            "http://app.local/auth/submit", "http://app.local/auth/submit", "http://app.local", "500", true);
        check(finished.accepted() && finished.failed(), "POST 500 结束回调必须保留 failed=true，不得写入成功历史");
        passed++;
    }

    private static void testReloadBeforeCommitFallsBackToNavigate() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.enterHome();
        nav.beginNavigation("http://slow.local/", "http://slow.local/", "http://slow.local", false);
        check(nav.shouldReloadViaNavigate("http://old-before-home.local/"),
            "未提交前点刷新必须退化为 navigate(slow.local)，绝不能刷旧页");
        passed++;
    }

    private static void testLeavingHomeToSameUrlHashForcesFullLoad() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.beginNavigation("http://a.test/doc", "http://a.test/doc", "http://a.test", false);
        nav.acceptPageStarted("http://a.test/doc", "http://a.test/doc", "http://a.test", false, false);
        nav.acceptPageFinished("http://a.test/doc", "http://a.test/doc", "http://a.test", "Doc", false);
        nav.enterHome();

        // 即使 WebView 仍残留 http://a.test/doc，从首页进入 A#section 仍必须重新加载
        boolean sameDoc = nav.beginNavigation("http://a.test/doc#sec", "http://a.test/doc#sec", "http://a.test", true);
        check(!sameDoc, "离开首页时即便 candidate 为同文档也必须强制完整加载");
        check(nav.pending() != null, "应生成在途 pending");
        passed++;
    }

    private static void testInPageLinkRedirectThenCommit() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.beginNavigation("http://a.test/start", "http://a.test/start", "http://a.test", false);
        nav.beginInPageLinkOrRedirect("http://a.test/login", "http://a.test/login", "http://a.test");
        check(nav.acceptPageStarted("http://a.test/login", "http://a.test/login", "http://a.test", false, false),
            "重定向后 onPageStarted 应匹配重定向目标");
        BrowserNavigationState.PageFinishedResult res =
            nav.acceptPageFinished("http://a.test/login", "http://a.test/login", "http://a.test", "Login", false);
        check(res.accepted() && res.shouldClearHistory(), "首次离开首页经重定向提交后仍应裁剪历史");
        passed++;
    }

    private static void testStopAfterPageStartedKeepsCommittedOrFallsBack() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.beginNavigation("http://a.test/", "http://a.test/", "http://a.test", false);
        nav.acceptPageStarted("http://a.test/", "http://a.test/", "http://a.test", false, false);
        nav.acceptVisitedHistory("http://a.test/", "http://a.test/", "http://a.test", "A");
        nav.acceptPageFinished("http://a.test/", "http://a.test/", "http://a.test", "A", false);

        nav.beginNavigation("http://b.test/", "http://b.test/", "http://b.test", false);
        nav.acceptPageStarted("http://b.test/", "http://b.test/", "http://b.test", false, false);
        // 若 WebView 已切到 B，则停留在 B
        BrowserNavigationState.StopResult stopOnB =
            nav.stopLoading("http://b.test/", "http://b.test/", "http://b.test", "B partial");
        checkEquals(BrowserNavigationState.StopOutcome.STAY_ON_CURRENT, stopOnB.outcome(),
            "WebView 已切到 B 后停止应停留在 B");
        checkEquals("http://b.test/", nav.activeBrowserUrl(), "应记录 B 为当前文档");
        passed++;
    }

    private static void testUrlNormalizationUnderscorePercentIpv6AndHsts() {
        // 下划线内网主机名、未编码中文路径、点段路径、未压缩 IPv6、非法端口拒收、HSTS 升级
        checkEquals("http://my_service:8080", BrowserNavigationState.webOrigin("http://my_service:8080/login"),
            "含下划线内网主机名必须正确解析 origin");
        check(BrowserNavigationState.sameAddress("http://MY_SERVICE:80", "http://my_service/"),
            "下划线主机名大小写与默认端口必须等价");
        check(BrowserNavigationState.sameAddress(
            "https://harness.test/api/workspace/view/t1/说明.md",
            "https://harness.test/api/workspace/view/t1/%E8%AF%B4%E6%98%8E.md"),
            "中文路径原始态与 percent-encoded 态必须等价");
        check(BrowserNavigationState.sameAddress(
            "https://example.com/a/b/../c?q=hello world",
            "https://example.com/a/c?q=hello%20world"),
            "点段路径与空格查询词编码后必须等价");
        check(BrowserNavigationState.sameAddress(
            "http://[0:0:0:0:0:0:0:1]:8080/",
            "http://[::1]:8080/"),
            "IPv6 非压缩与 RFC 5952 压缩形式必须等价");
        checkEquals("http://[::1]:8080", BrowserNavigationState.webOrigin("http://[0:0:0:0:0:0:0:1]:8080/x"),
            "IPv6 origin 应压缩规范化");
        checkEquals("", BrowserNavigationState.webOrigin("http://example.com:99999/a b"),
            "越界端口必须拒收而非伪造默认端口");
        checkEquals("", BrowserNavigationState.webOrigin("http://[::1]evil/a b"),
            "IPv6 后非法字符必须拒收");
        check(BrowserNavigationState.matchesNavigationTarget("https://github.com/org", "http://github.com/org"),
            "HSTS 从 http:80 自动升级到 https:443 必须匹配");
        check(!BrowserNavigationState.matchesNavigationTarget("https://github.com:8443/org", "http://github.com/org"),
            "非默认端口不应误判为 HSTS 升级");
        passed++;
    }

    private static void testDownload204AndSameHashLinkNeverLeaveZombiePending() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.beginNavigation("http://app.local/orders", "http://app.local/orders", "http://app.local", false);
        nav.acceptPageStarted("http://app.local/orders", "http://app.local/orders", "http://app.local", false, false);
        nav.acceptVisitedHistory("http://app.local/orders", "http://app.local/orders", "http://app.local", "Orders");
        nav.acceptPageFinished("http://app.local/orders", "http://app.local/orders", "http://app.local", "Orders", false);

        // 1. 点击下载/204 链接：未启动前保持原页，进 100 进度后自动清理僵尸 pending
        nav.beginInPageLinkOrRedirect("https://export.local/orders.csv", "https://export.local/orders.csv", "https://export.local");
        checkEquals("http://app.local/orders", nav.activeDisplayUrl(), "下载链接未启动前地址栏不得被覆盖");
        check(!nav.shouldReloadViaNavigate("http://app.local/orders"), "下载链接未启动前点刷新应刷原页而非下载链接");
        nav.acceptProgress(20, "http://app.local/orders");
        BrowserNavigationState.ProgressResult done = nav.acceptProgress(100, "http://app.local/orders");
        check(done.abortedUnstartedLink() && nav.pending() == null, "204/下载返回进度 100 后必须自动清理僵尸 pending");

        // 2. 点击同文档 #hash 链接不产生 pending
        nav.beginInPageLinkOrRedirect("http://app.local/orders#top", "http://app.local/orders#top", "http://app.local");
        check(nav.pending() == null && nav.isMainFrameFinished(), "同文档锚点点击不得产生僵尸 pending");
        checkEquals("http://app.local/orders#top", nav.activeBrowserUrl(), "应就地更新已提交文档锚点");
        passed++;
    }

    private static void testPostFragmentErrorAndStateMachineFailurePreservation() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.beginNavigation("http://app.local/login", "http://app.local/login", "http://app.local", false);
        nav.acceptPageStarted("http://app.local/login", "http://app.local/login", "http://app.local", false, false);
        nav.acceptVisitedHistory("http://app.local/login", "http://app.local/login", "http://app.local", "Login");
        nav.acceptPageFinished("http://app.local/login", "http://app.local/login", "http://app.local", "Login", false);

        // POST 表单目标带 #err，HTTP 层错误 URL 不带 fragment，随后 onPageStarted/onPageFinished 带 #err
        check(nav.acceptMainFrameError("http://app.local/auth/submit", "http://app.local/auth/submit",
            "http://app.local", "POST"), "POST 主文档错误放行");
        // 即便诊断列表已清空导致 failedMainFrameRequest 传入 false，状态机仍须保留 failed=true
        check(nav.acceptPageStarted("http://app.local/auth/submit#err", "http://app.local/auth/submit#err",
            "http://app.local", false, false), "带 fragment 的 onPageStarted 必须匹配并保留失败态");
        check(nav.isMainFrameFailed(), "onPageStarted 后必须保留状态机记录的失败态");
        BrowserNavigationState.PageFinishedResult done = nav.acceptPageFinished(
            "http://app.local/auth/submit#err", "http://app.local/auth/submit#err", "http://app.local", "500", false);
        check(done.accepted() && done.failed(), "onPageFinished 必须保留 failed=true");
        passed++;
    }

    private static void testSameDocGuardedAgainstPendingAndFailedPage() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.beginNavigation("http://a.test/", "http://a.test/", "http://a.test", false);
        nav.acceptPageStarted("http://a.test/", "http://a.test/", "http://a.test", false, false);
        nav.acceptVisitedHistory("http://a.test/", "http://a.test/", "http://a.test", "Page A");
        nav.acceptPageFinished("http://a.test/", "http://a.test/", "http://a.test", "Page A", false);

        // 1. 半加载 B 时再从地址栏提交 B 不得短路继承 A 的标题
        nav.beginNavigation("http://b.test/", "http://b.test/", "http://b.test", false);
        nav.acceptPageStarted("http://b.test/", "http://b.test/", "http://b.test", false, false);
        boolean sameDoc = nav.beginNavigation("http://b.test/", "http://b.test/", "http://b.test", true);
        check(!sameDoc && nav.pending() != null, "存在在途 pending 时不得误判同文档短路");
        checkEquals("", nav.currentTitle(), "不得把旧页 A 标题错嫁到 B");

        // 2. 失败页再次经地址栏重新导航不得走同文档短路
        nav.acceptPageStarted("http://b.test/", "http://b.test/", "http://b.test", false, true);
        nav.acceptPageFinished("http://b.test/", "http://b.test/", "http://b.test", "Err", true);
        check(nav.isMainFrameFailed(), "B 当前为失败页");
        boolean retrySameDoc = nav.beginNavigation("http://b.test/", "http://b.test/", "http://b.test", true);
        check(!retrySameDoc && nav.pending() != null, "失败页重新 navigate 必须完整重载而非短路露出错误页");
        passed++;
    }

    private static void testStopAfterPageStartedConsumesClearHistoryAndFinishes() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.enterHome();
        nav.beginNavigation("http://b.test/", "http://b.test/", "http://b.test", false);
        nav.acceptPageStarted("http://b.test/", "http://b.test/", "http://b.test", false, false);
        BrowserNavigationState.StopResult stop =
            nav.stopLoading("http://b.test/", "http://b.test/", "http://b.test", "B");
        check(stop.shouldClearHistory(), "离开首页后 onPageStarted 停止在 B 必须同步消费 clearHistoryOnCommit");
        check(!nav.isClearHistoryOnCommit() && nav.canStepHistory(true), "消费后不应滞留 clearHistoryOnCommit");

        // doUpdateVisitedHistory 后停止也须将 finished 置 true
        nav.beginNavigation("http://c.test/", "http://c.test/", "http://c.test", false);
        nav.acceptPageStarted("http://c.test/", "http://c.test/", "http://c.test", false, false);
        nav.acceptVisitedHistory("http://c.test/", "http://c.test/", "http://c.test", "C");
        check(!nav.isMainFrameFinished(), "onPageFinished 前 finished=false");
        nav.stopLoading("http://c.test/", "http://c.test/", "http://c.test", "C");
        check(nav.isMainFrameFinished(), "doUpdateVisitedHistory 后停止必须补齐 finished=true");
        passed++;
    }

    private static void testSslMainFrameCandidateClassification() {
        BrowserNavigationState nav = new BrowserNavigationState();
        nav.beginNavigation("https://bad-main.local/", "https://bad-main.local/", "https://bad-main.local", false);
        check(nav.isMainFrameSslCandidate("https://bad-main.local/"),
            "未启动主文档的 SSL 握手失败必须归类为主文档");
        check(!nav.isMainFrameSslCandidate("https://other-cdn.local/a.js"),
            "非主文档 URL 不应归类为主文档 SSL 错误");

        nav.beginNavigation("https://good.local/", "https://good.local/", "https://good.local", false);
        check(nav.acceptPageStarted("https://good.local/", "https://good.local/", "https://good.local", false, false),
            "good.local start 必须被接受");
        BrowserNavigationState.PageFinishedResult goodDone =
            nav.acceptPageFinished("https://good.local/", "https://good.local/", "https://good.local", "Good", false);
        check(goodDone.accepted() && nav.committed() != null && nav.pending() == null,
            "good.local 必须进入已提交稳定态");
        check(nav.isMainFrameSslCandidate("https://good.local/"),
            "已提交主文档自身 SSL 错误应归类为主文档");
        check(!nav.isMainFrameSslCandidate("https://bad-sub.local/img.png"),
            "已提交健康页上的坏证书子资源不得误标为主文档");
        passed++;
    }

    private static void testEncodedSlashEmojiPortBoundsAndNullSafety() {
        // 1. %2F 与 '/' 及 '//' 必须严格区分（保护工作区相对/Linux绝对/WSL UNC路径）
        String rel = "https://harness.test/api/workspace/view/t1/etc/hosts";
        String abs = "https://harness.test/api/workspace/view/t1/%2Fetc/hosts";
        String unc = "https://harness.test/api/workspace/view/t1/%2F%2Fetc/hosts";
        check(!BrowserNavigationState.sameDocument(rel, abs), "工作区相对路径与前导 %2F 绝对路径不得误判同文档");
        check(!BrowserNavigationState.sameDocument(abs, unc), "单 %2F 与双 %2F%2F UNC 路径不得误判同文档");
        check(BrowserNavigationState.sameDocument(abs, "https://harness.test/api/workspace/view/t1/%2fetc/hosts"),
            "%2F 与 %2f 大小写应等价");
        check(!BrowserNavigationState.sameDocument("https://site.test/a/b", "https://site.test/a%2Fb"),
            "字面 '/' 与 %2F 不得误判等价");
        check(!BrowserNavigationState.sameDocument("https://site.test/a/b", "https://site.test/a//b"),
            "中间连续斜杠 '//' 不得折叠为单斜杠");

        // 2. Emoji 增补平面代理对在含 % 路径中不得被破坏为 ??
        check(BrowserNavigationState.sameAddress(
            "https://harness.test/api/workspace/view/t1/%2Fdir/\uD83D\uDE80.md",
            "https://harness.test/api/workspace/view/t1/%2Fdir/%F0%9F%9A%80.md"),
            "含 %2F 与 Emoji 的工作区路径编码前后必须等价");
        check(!BrowserNavigationState.sameAddress(
            "https://example.com/\uD83D\uDE80%20a",
            "https://example.com/\uD83C\uDF89%20a"),
            "不同 Emoji 含 %20 路径不得误判相等");

        // 3. URI.create 快路径（无空格）对 :0 与 >65535 端口必须拒收
        checkEquals("", BrowserNavigationState.webOrigin("http://example.com:99999/a"), "快路径 >65535 端口必须拒收");
        checkEquals("", BrowserNavigationState.webOrigin("http://example.com:0/a"), "快路径 :0 端口必须拒收");
        checkEquals("", BrowserNavigationState.webOrigin("http://[::1]:99999/a"), "IPv6 >65535 端口必须拒收");
        check(!BrowserNavigationState.sameAddress("http://example.com:0/a", "http://example.com/a"),
            ":0 非法端口不得等价于默认端口");

        // 4. sameDocument / matchesNavigationTarget 判空不抛 NPE
        check(!BrowserNavigationState.sameDocument("https://a.test/", null), "sameDocument 判空");
        check(!BrowserNavigationState.sameDocument(null, "https://a.test/"), "sameDocument 左判空");
        check(!BrowserNavigationState.matchesNavigationTarget("https://a.test/", null), "matchesNavigationTarget 判空");
        check(!BrowserNavigationState.matchesNavigationTarget(null, "https://a.test/"), "matchesNavigationTarget 左判空");
        passed++;
    }

    private static void testStartedInPageLinkRejectsStaleOldErrorAndAllowsCommittedFinishBeforeStart() {
        BrowserNavigationState nav = new BrowserNavigationState();
        // 1. 页面 A 已提交但未触发 onPageFinished，DOMContentLoaded 触发下载链接（未启动 inPageLink）
        nav.beginNavigation("http://a.test/dl", "http://a.test/dl", "http://a.test", false);
        nav.acceptPageStarted("http://a.test/dl", "http://a.test/dl", "http://a.test", false, false);
        nav.acceptVisitedHistory("http://a.test/dl", "http://a.test/dl", "http://a.test", "Download");
        nav.beginInPageLinkOrRedirect("http://a.test/file.zip", "http://a.test/file.zip", "http://a.test");
        BrowserNavigationState.PageFinishedResult finishA =
            nav.acceptPageFinished("http://a.test/dl", "http://a.test/dl", "http://a.test", "Download", false);
        check(finishA.accepted() && !finishA.failed() && nav.isMainFrameFinished(),
            "未启动下载链接不得阻断已提交页 A 的 onPageFinished");
        check(nav.abortUnstartedInPageLink(), "下载回调应回收未启动链接并保留 A 的 finished=true");
        check(nav.isMainFrameFinished(), "回收下载链接后 A 仍保持 finished=true");

        // 2. 页内链接 B 已进入 onPageStarted 后，旧页 A 的迟到错误必须被拒绝，不得覆写错误或劫持 pending(B)
        nav.beginInPageLinkOrRedirect("http://b.test/next", "http://b.test/next", "http://b.test");
        check(nav.acceptPageStarted("http://b.test/next", "http://b.test/next", "http://b.test", false, false), "B start");
        check(!nav.acceptMainFrameError("http://a.test/dl", "http://a.test/dl", "http://a.test", "GET"),
            "B 已启动后必须拒绝旧页 A 的迟到主框架错误");
        check(!nav.acceptMainFrameError("http://a.test/post", "http://a.test/post", "http://a.test", "POST"),
            "B 已启动后旧页 POST 错误不得覆盖已启动的 pending(B)");
        BrowserNavigationState.PageFinishedResult finishB =
            nav.acceptPageFinished("http://b.test/next", "http://b.test/next", "http://b.test", "Next", false);
        check(finishB.accepted() && !finishB.failed(), "健康新页 B 应正常完成不被旧页错误污染");
        passed++;
    }

    private static void testHashFragmentSameDocWithUnstartedPendingAndStopRestoreFinished() {
        BrowserNavigationState nav = new BrowserNavigationState();
        String hashUrl = "http://localhost:5173/#/dashboard";
        // 1. 已提交但尚未 onPageFinished 的 #fragment 页面，在点击慢速链接后点击停止加载
        nav.beginNavigation(hashUrl, hashUrl, "http://localhost:5173", false);
        nav.acceptPageStarted(hashUrl, hashUrl, "http://localhost:5173", false, false);
        nav.acceptVisitedHistory(hashUrl, hashUrl, "http://localhost:5173", "Dash");
        check(!nav.isMainFrameFinished(), "onPageFinished 前 finished=false");
        nav.beginInPageLinkOrRedirect("http://slow.example/x", "http://slow.example/x", "http://slow.example");
        BrowserNavigationState.StopResult stop =
            nav.stopLoading(hashUrl, hashUrl, "http://localhost:5173", "Dash");
        checkEquals(BrowserNavigationState.StopOutcome.RESTORE_COMMITTED, stop.outcome(), "应回退原已提交文档");
        check(nav.isMainFrameFinished(), "RESTORE_COMMITTED 必须补齐 finished=true 避免重开同 #fragment 白屏");
        boolean reopenAfterStop = nav.beginNavigation(hashUrl, hashUrl, "http://localhost:5173", true);
        check(reopenAfterStop && nav.pending() == null, "停止后重开同一 #fragment URL 必须命中同文档短路");

        // 2. 健康完成态下存在未启动 pending 时，重新提交同一 #fragment URL 仍命中同文档短路并取消旧 pending
        nav.beginInPageLinkOrRedirect("http://slow.example/dl.zip", "http://slow.example/dl.zip", "http://slow.example");
        check(nav.pending() != null && !nav.pending().started(), "存在未启动页内链接");
        boolean reopenWithUnstarted = nav.beginNavigation(hashUrl, hashUrl, "http://localhost:5173", true);
        check(reopenWithUnstarted && nav.pending() == null && nav.isMainFrameFinished(),
            "存在未启动 pending 时重开当前 #fragment URL 应命中同文档短路而非陷入永久白屏");
        passed++;
    }

    /** 回归测试（终审 Bug #2）：底部工具抽屉内切换 UA 后关闭抽屉，双向投影必须给出 showSheetOverlay=false。 */
    private static void testUiStateSheetCloseOnUaSwitch() {
        BrowserUiState ui = new BrowserUiState();
        BrowserUiState.Transition open = ui.openBottomSheet();
        check(open.shouldHideKeyboard(), "打开工具抽屉必须先收起软键盘");
        BrowserUiState.Projection opened = ui.project(false);
        check(opened.showSheetOverlay() && !opened.showAddressOverlay(), "网页态打开抽屉时应显示抽屉遮罩");

        // 模拟 UA 控件点击触发 closeBottomSheet() 后再 render()
        ui.closeBottomSheet();
        BrowserUiState.Projection afterUaPick = ui.project(false);
        check(!afterUaPick.showSheetOverlay(), "切换 UA 关闭抽屉后投影必须关闭抽屉与遮罩");
        checkEquals(BrowserUiState.Overlay.NONE, ui.overlay(), "overlay 状态必须回到 NONE");
        passed++;
    }

    private static void testUiStateOverlayMutualExclusionAndAutoClose() {
        BrowserUiState ui = new BrowserUiState();
        ui.openBottomSheet();
        check(ui.project(false).showSheetOverlay(), "网页态抽屉已打开");

        // 打开地址层自动关闭抽屉
        ui.openAddressOverlay();
        BrowserUiState.Projection addr = ui.project(false);
        check(addr.showAddressOverlay() && !addr.showSheetOverlay(), "地址层与抽屉必须互斥");

        // 首页同样支持底部「更多」抽屉（首页底部 4 项：首页 / 标签页 / 书签 / 更多）
        ui.openBottomSheet();
        BrowserUiState.Projection onHome = ui.project(true);
        check(onHome.showSheetOverlay() && onHome.showHome() && onHome.showAppNavBar() && !onHome.showWebBottomBar(),
            "首页打开更多抽屉时必须保留首页 4 项底栏并展示抽屉");

        // 切入二级内页时自动收起抽屉与底栏
        ui.openSettings();
        BrowserUiState.Projection onSettings = ui.project(true);
        check(!onSettings.showSheetOverlay() && !onSettings.showBottomChrome() && onSettings.showSettingsPage(),
            "进入二级内页时必须收起抽屉与底栏");
        checkEquals(BrowserUiState.Overlay.NONE, ui.overlay(), "切入二级页后浮层状态回到 NONE");
        passed++;
    }

    private static void testUiStateLayeredSystemBackMatrix() {
        BrowserUiState ui = new BrowserUiState();

        // 1. 会话未就绪/失效态按系统返回键直接退出回会话
        BrowserUiState.BackDecision notReady = ui.handleSystemBack(false, true, false);
        checkEquals(BrowserUiState.BackAction.EXIT_SESSION, notReady.action(), "未就绪态按返回键应直接退回会话");

        // 2. 首页浮层（搜索层 / 更多抽屉）优先关闭浮层，不直接退出
        ui.openAddressOverlay();
        BrowserUiState.BackDecision closeAddr = ui.handleSystemBack(true, true, false);
        checkEquals(BrowserUiState.BackAction.CLOSE_ADDRESS_OVERLAY, closeAddr.action(), "搜索层按返回键应关闭搜索层");
        check(closeAddr.shouldHideKeyboard(), "关闭搜索层应收起软键盘");
        checkEquals(BrowserUiState.Overlay.NONE, ui.overlay(), "搜索层关闭后状态为 NONE");

        ui.openBottomSheet();
        BrowserUiState.BackDecision closeSheet = ui.handleSystemBack(true, true, false);
        checkEquals(BrowserUiState.BackAction.CLOSE_BOTTOM_SHEET, closeSheet.action(), "更多抽屉按返回键应关闭抽屉");
        checkEquals(BrowserUiState.Overlay.NONE, ui.overlay(), "抽屉关闭后状态为 NONE");

        // 3. 二级内页按系统返回键逐级回退（凭据页由设置进入 → 设置 → 首页/网页）
        ui.openCredentials(true);
        checkEquals(BrowserUiState.BackAction.CLOSE_SUB_PAGE,
            ui.handleSystemBack(true, true, false).action(), "设置进入的凭据页返回应回设置页");
        checkEquals(BrowserUiState.Page.SETTINGS, ui.page(), "应回到设置页");
        checkEquals(BrowserUiState.BackAction.CLOSE_SUB_PAGE,
            ui.handleSystemBack(true, true, false).action(), "设置页返回应回宿主首页");
        checkEquals(BrowserUiState.Page.HOME_OR_WEB, ui.page(), "应回到主视图");

        // 4. 首页按系统返回键直接退回 Elves 会话
        checkEquals(BrowserUiState.BackAction.EXIT_SESSION,
            ui.handleSystemBack(true, true, false).action(), "首页按返回键应退回 Elves 会话");

        // 5. 由首页进入网页：优先回退上一网页地址 → 退无可退时回到首页 → 首页再按退回会话
        ui.markWebEnteredFromHome(true);
        checkEquals(BrowserUiState.BackAction.WEB_BACK,
            ui.handleSystemBack(true, false, true).action(), "网页可后退时应优先回退上一网页地址");
        check(ui.isWebEnteredFromHome(), "网页内后退不得过早清除首页来源标记");
        checkEquals(BrowserUiState.BackAction.RETURN_HOME,
            ui.handleSystemBack(true, false, false).action(), "由首页进入且退无可退时应返回浏览器首页");
        check(!ui.isWebEnteredFromHome(), "退回首页后应消费首页来源标记");
        checkEquals(BrowserUiState.BackAction.EXIT_SESSION,
            ui.handleSystemBack(true, true, false).action(), "退回首页后再按返回键应退回会话");

        // 6. 从 Elves 会话直达链接进入网页：优先回退上一网页地址 → 退无可退时直接退回会话（不绕道首页）
        ui.markWebEnteredFromHome(false);
        checkEquals(BrowserUiState.BackAction.WEB_BACK,
            ui.handleSystemBack(true, false, true).action(), "直达链接子页仍优先网页后退");
        checkEquals(BrowserUiState.BackAction.EXIT_SESSION,
            ui.handleSystemBack(true, false, false).action(), "直达链接退无可退时应直接退回 Elves 会话");

        // 7. 网页态打开二级内页（如书签/网络）再按返回键应回到当前网页而非退出
        ui.openDiagnostics();
        checkEquals(BrowserUiState.BackAction.CLOSE_SUB_PAGE,
            ui.handleSystemBack(true, false, true).action(), "网页打开的网络诊断页按返回键应回网页");
        checkEquals(BrowserUiState.Page.HOME_OR_WEB, ui.page(), "应回到网页宿主态");

        // 8. 模拟 Activity 重建：按共享 BrowserSession 保留的 webEnteredFromHome 重新同步后，按返回键仍退回首页
        BrowserUiState recreated = new BrowserUiState();
        recreated.markWebEnteredFromHome(true);
        checkEquals(BrowserUiState.BackAction.RETURN_HOME,
            recreated.handleSystemBack(true, false, false).action(),
            "Activity 重建同步共享会话来源标记后，网页退无可退仍应回首页");
        passed++;
    }

    private static void testUiStateKeyboardHideAndSubPageBack() {
        BrowserUiState ui = new BrowserUiState();
        check(ui.openHome().shouldHideKeyboard(), "点击首页必须收起软键盘");
        check(ui.openLibrary(true).shouldHideKeyboard(), "切书签历史必须收起软键盘");
        check(ui.openDiagnostics().shouldHideKeyboard(), "切网络诊断必须收起软键盘");
        check(ui.openSettings().shouldHideKeyboard(), "切设置必须收起软键盘");

        // 设置页进入账号密码页，返回应回到设置页，再返回回到主页，再返回结束 Activity
        check(ui.openCredentials(true).shouldHideKeyboard(), "切账号密码必须收起软键盘");
        BrowserUiState.Transition back1 = ui.navigateSubPageBack();
        check(!back1.shouldFinishActivity() && ui.page() == BrowserUiState.Page.SETTINGS,
            "从设置进入凭据页后返回应回设置页");
        BrowserUiState.Transition back2 = ui.navigateSubPageBack();
        check(!back2.shouldFinishActivity() && ui.page() == BrowserUiState.Page.HOME_OR_WEB,
            "从设置页返回应回主页/网页");
        BrowserUiState.Transition back3 = ui.navigateSubPageBack();
        check(back3.shouldFinishActivity(), "顶层主界面点击返回应结束 Activity");
        passed++;
    }

    private static void testUiStateTabsPageAndSystemBack() {
        BrowserUiState ui = new BrowserUiState();
        ui.openBottomSheet();
        BrowserUiState.Transition opened = ui.openTabs();
        check(opened.shouldHideKeyboard(), "打开标签页管理必须收起软键盘");
        checkEquals(BrowserUiState.Page.TABS, ui.page(), "页面应切换到 TABS");
        checkEquals(BrowserUiState.Overlay.NONE, ui.overlay(), "打开标签页管理应自动收起浮层");

        BrowserUiState.Projection proj = ui.project(false);
        check(proj.showTabsPage() && !proj.showHome() && !proj.showWeb(), "标签页管理应互斥隐藏主页与网页");
        check(!proj.showHomeHeader() && !proj.showSubHeader() && !proj.showBottomChrome(),
            "标签页管理使用独立顶部与底部三操作栏，不显示公共顶栏和公共底栏");
        check(proj.navBarUsesSurface(), "标签页管理底部三操作栏为 surface 底色，系统导航栏应保持同步");

        // 系统返回应关闭标签页管理回到宿主页
        BrowserUiState.BackDecision back = ui.handleSystemBack(true, false, true);
        checkEquals(BrowserUiState.BackAction.CLOSE_SUB_PAGE, back.action(), "标签页管理按返回键应关闭回到原页");
        checkEquals(BrowserUiState.Page.HOME_OR_WEB, ui.page(), "关闭标签页管理后应回到主视图");

        // 显式关闭标签页管理 & 会话失效复位
        ui.openTabs();
        check(ui.closeTabs().shouldHideKeyboard(), "关闭标签页应收起软键盘");
        checkEquals(BrowserUiState.Page.HOME_OR_WEB, ui.page(), "closeTabs 应回到主视图");
        ui.openTabs();
        ui.onSessionInvalidated();
        check(!ui.project(true).showTabsPage(), "会话失效后标签页管理必须复位");
        passed++;
    }

    private static void testUiStateInvalidatedResetsEverything() {
        BrowserUiState ui = new BrowserUiState();
        ui.openSettings();
        ui.openAddressOverlay();
        BrowserUiState.Transition reset = ui.onSessionInvalidated();
        check(reset.shouldHideKeyboard(), "会话失效必须收起软键盘");
        BrowserUiState.Projection proj = ui.project(true);
        check(proj.showHome() && !proj.showSettingsPage() && !proj.showAddressOverlay() && !proj.showSheetOverlay(),
            "会话失效后所有二级页与浮层必须全量复位");
        passed++;
    }

    private static void testAddressHelperPortSuffixCurlAndFirstGlyph() {
        checkEquals("http://localhost:5173", BrowserAddressHelper.applyPortSuffix("", ":5173"), "空输入补 localhost");
        checkEquals("https://localhost:5173", BrowserAddressHelper.applyPortSuffix("https://", ":5173"), "裸协议补 localhost");
        checkEquals("http://localhost:5173", BrowserAddressHelper.applyPortSuffix("http://localhost:", ":5173"), "去尾冒号");
        checkEquals("http://localhost:5173/foo:", BrowserAddressHelper.applyPortSuffix("http://localhost/foo:", ":5173"),
            "路径尾冒号保留在路径中");
        checkEquals("http://localhost:5173/api", BrowserAddressHelper.applyPortSuffix("localhost/api", ":5173"),
            "无协议带路径正确插端口");
        checkEquals("http://127.0.0.1:5173/app", BrowserAddressHelper.applyPortSuffix("127.0.0.1:3000/app", ":5173"),
            "无协议替换旧端口");
        checkEquals("http://[::1]:5173", BrowserAddressHelper.applyPortSuffix("[::1]:3000", ":5173"), "IPv6 替换端口");
        checkEquals("HTTP://localhost:5173", BrowserAddressHelper.applyPortSuffix("HTTP://localhost:3000", ":5173"),
            "大小写协议兼容");
        checkEquals("ftp://example.com:5173", BrowserAddressHelper.applyPortSuffix("ftp://example.com", ":5173"),
            "非 http(s) 协议不误补 http://");
        checkEquals("hello world:5173", BrowserAddressHelper.applyPortSuffix("hello world", ":5173"),
            "带空格搜索词不误补 http://");

        // cURL 防注入与 --data-raw
        checkEquals("curl -X GET -- 'https://a.test/x'",
            BrowserAddressHelper.buildCurlCommand("GET; rm -rf /", "https://a.test/x", ""),
            "非法 HTTP method 必须回退 GET 防命令注入");
        checkEquals("curl -X POST --data-raw '@/etc/passwd' -- 'https://a.test/u'",
            BrowserAddressHelper.buildCurlCommand("post", "https://a.test/u", "@/etc/passwd"),
            "必须使用 --data-raw 防止 @file 读取本机文件");

        // Unicode / Emoji 代理对首字提取
        checkEquals("\uD83D\uDE80", BrowserAddressHelper.firstGlyph("\uD83D\uDE80Elves"),
            "Emoji 代理对首字不得截断为半个 char");
        checkEquals("W", BrowserAddressHelper.firstGlyph(""), "空标题回退 W");
        passed++;
    }

    private static void testWorkspacePreviewCrossDirectoryAssetsAndIsolation() {
        String serviceOrigin = "https://harness.example";
        String owner = "device-owner-1";

        // 1. 工作区相对路径：temp/permission-menu-preview.html 引用 ../assets/harness/style.css
        String relHtml = serviceOrigin + "/api/workspace/view/t1/temp/permission-menu-preview.html";
        WorkspacePreview relPreview = WorkspacePreview.create(serviceOrigin, owner, relHtml);
        check(relPreview != null, "工作区相对路径 HTML 应创建隔离预览");
        String relBrowserUrl = relPreview.browserUrl(relHtml);
        checkEquals(relPreview.origin + "/temp/permission-menu-preview.html", relBrowserUrl,
            "相对路径 HTML 应保留工作区目录层级");
        String relCssBrowser = relPreview.origin + "/assets/harness/style.css";
        check(relPreview.accepts(relCssBrowser, "GET"), "应允许同会话工作区跨目录 CSS 静态资源");
        checkEquals(serviceOrigin + "/api/workspace/view/t1/assets/harness/style.css",
            relPreview.sourceUrl(relCssBrowser), "应正确还原 ../ 归约后的工作区样式路径");

        // 2. Windows 绝对路径：盘符固化在 sourceRoot，虚拟路径保留目录层级且不含冒号
        String winHtml = serviceOrigin + "/api/workspace/view/t1/E%3A/code/repo/temp/permission-menu-preview.html";
        WorkspacePreview winPreview = WorkspacePreview.create(serviceOrigin, owner, winHtml);
        check(winPreview != null, "Windows 绝对路径 HTML 应创建隔离预览");
        checkEquals(winPreview.origin + "/code/repo/temp/permission-menu-preview.html",
            winPreview.browserUrl(winHtml), "Windows 绝对路径应剥离盘符并保留目录层级");
        String winCssBrowser = winPreview.origin + "/code/repo/assets/harness/style.css";
        check(winPreview.accepts(winCssBrowser, "GET"), "Windows 绝对路径应允许跨目录 CSS 资源");
        checkEquals(serviceOrigin + "/api/workspace/view/t1/E%3A/code/repo/assets/harness/style.css",
            winPreview.sourceUrl(winCssBrowser), "Windows 绝对路径应正确还原盘符与目标路径");

        // 3. Linux 绝对路径与 WSL UNC 路径
        String linuxHtml = serviceOrigin + "/api/workspace/view/t1/%2Fmnt/e/repo/temp/preview.html";
        WorkspacePreview linuxPreview = WorkspacePreview.create(serviceOrigin, owner, linuxHtml);
        check(linuxPreview != null, "Linux 绝对路径应创建隔离预览");
        checkEquals(linuxPreview.origin + "/mnt/e/repo/temp/preview.html", linuxPreview.browserUrl(linuxHtml),
            "Linux 绝对路径应保留完整层级");
        checkEquals(serviceOrigin + "/api/workspace/view/t1/%2Fmnt/e/repo/assets/style.css",
            linuxPreview.sourceUrl(linuxPreview.origin + "/mnt/e/repo/assets/style.css"),
            "Linux 绝对路径应还原跨目录静态资源");

        String uncHtml = serviceOrigin + "/api/workspace/view/t1/%2F%2Fwsl.localhost/Ubuntu/home/u/repo/temp/a.html";
        WorkspacePreview uncPreview = WorkspacePreview.create(serviceOrigin, owner, uncHtml);
        check(uncPreview != null, "WSL UNC 路径应创建隔离预览");
        checkEquals(uncPreview.origin + "/home/u/repo/temp/a.html", uncPreview.browserUrl(uncHtml),
            "WSL UNC 应固化 server/share 仅暴露内部目录");
        checkEquals(serviceOrigin + "/api/workspace/view/t1/%2F%2Fwsl.localhost/Ubuntu/home/u/repo/assets/a.css",
            uncPreview.sourceUrl(uncPreview.origin + "/home/u/repo/assets/a.css"),
            "WSL UNC 应还原跨目录静态资源");

        // 4. 安全防线：隐藏目录、非网页后缀、ADS、非 GET 与嵌套编码仍严格拒绝
        check(!relPreview.accepts(relPreview.origin + "/.git/config", "GET"), "必须拒绝隐藏目录");
        check(!relPreview.accepts(relPreview.origin + "/.env.json", "GET"), "必须拒绝隐藏文件");
        check(!relPreview.accepts(relPreview.origin + "/Cargo.toml", "GET"), "必须拒绝非网页资源扩展名");
        check(!relPreview.accepts(relPreview.origin + "/assets/style.css:ads", "GET"), "必须拒绝 Windows ADS");
        check(!relPreview.accepts(relCssBrowser, "POST"), "必须拒绝非 GET 请求");
        check(!relPreview.accepts(relPreview.origin + "/%2e%2e/assets/style.css", "GET"), "必须拒绝嵌套目录穿越");
        passed++;
    }

    private static void testRoutePolicyRelativeLocalFileDetection() {
        check(BrowserRoutePolicy.isLocalFileInput("temp/permission-menu-preview.html"),
            "应识别 temp/permission-menu-preview.html 为本地相对路径");
        check(BrowserRoutePolicy.isLocalFileInput("./temp/permission-menu-preview.html"),
            "应识别 ./ 前缀本地相对路径");
        check(BrowserRoutePolicy.isLocalFileInput("temp\\permission-menu-preview.html"),
            "应识别 Windows 反斜杠相对路径");
        check(BrowserRoutePolicy.isLocalFileInput("preview.html"),
            "应识别根目录单段 HTML 文件名");
        check(!BrowserRoutePolicy.isLocalFileInput("example.com/index.html"),
            "带点域名不得误判为本地相对路径");
        check(!BrowserRoutePolicy.isLocalFileInput("localhost/index.html"),
            "localhost 不得误判为本地相对路径");
        check(!BrowserRoutePolicy.isLocalFileInput("localhost:5173/temp/preview.html"),
            "带端口主机不得误判为本地相对路径");
        check(!BrowserRoutePolicy.isLocalFileInput("192.168.1.1/index.html"),
            "IPv4 地址不得误判为本地相对路径");
        check(!BrowserRoutePolicy.isLocalFileInput("myserver/dashboard"),
            "无后缀内网主机路径不得误判为本地相对路径");
        check(!BrowserRoutePolicy.isLocalFileInput("../secret.html"),
            "目录穿越路径不得被识别为合法本地相对路径");
        check(!BrowserRoutePolicy.isLocalFileInput("./temp/preview.html#top"),
            "./ 前缀带 #fragment 不得被误判为本地相对路径");
        check(!BrowserRoutePolicy.isLocalFileInput("./temp/preview.html?v=1"),
            "./ 前缀带 ?query 不得被误判为本地相对路径");
        checkEquals("https://harness.example/api/workspace/view/t1/temp/permission-menu-preview.html",
            BrowserRoutePolicy.workspaceViewUrl("https://harness.example", "t1", "temp/permission-menu-preview.html"),
            "相对路径应正确编码为工作区预览接口 URL");
        checkEquals("https://harness.example/api/workspace/view/t1/temp/permission-menu-preview.html",
            BrowserRoutePolicy.workspaceViewUrl("https://harness.example", "t1", "./temp/permission-menu-preview.html"),
            "./ 前缀相对路径应归一化为干净的工作区预览接口 URL");

        // 同源工作区 URL 校验：拒绝外部站点伪造 /api/workspace/view/... 欺骗本地文件展示或劫持 threadId
        String validWorkspaceUrl = "https://harness.example/api/workspace/view/t1/temp/permission-menu-preview.html";
        String spoofWorkspaceUrl = "https://evil.example/api/workspace/view/hijack_id/login.html";
        check(BrowserRoutePolicy.isWorkspaceViewUrl("https://harness.example", validWorkspaceUrl),
            "同源工作区预览 URL 应通过校验");
        checkEquals("t1", BrowserRoutePolicy.workspaceViewThread("https://harness.example", validWorkspaceUrl),
            "同源工作区预览 URL 应提取正确 threadId");
        checkEquals("temp/permission-menu-preview.html",
            BrowserRoutePolicy.workspaceViewDisplay("https://harness.example", validWorkspaceUrl),
            "同源工作区预览 URL 应还原相对显示路径");
        check(!BrowserRoutePolicy.isWorkspaceViewUrl("https://harness.example", spoofWorkspaceUrl),
            "外部域名伪造 /api/workspace/view/ 必须被拒绝");
        checkEquals("", BrowserRoutePolicy.workspaceViewThread("https://harness.example", spoofWorkspaceUrl),
            "外部域名伪造路径不得提取 threadId");
        checkEquals("", BrowserRoutePolicy.workspaceViewDisplay("https://harness.example", spoofWorkspaceUrl),
            "外部域名伪造路径不得显示为本地文件");
        passed++;
    }

    private static void testDisplayModePolicyTabletReplacementAndMigration() {
        checkEquals(3, BrowserDisplayModePolicy.ORDERED_MODES.length, "网站显示方式应固定为 3 档");
        checkEquals(BrowserDisplayModePolicy.MODE_ANDROID, BrowserDisplayModePolicy.ORDERED_MODES[0], "第 1 档应为手机版");
        checkEquals(BrowserDisplayModePolicy.MODE_TABLET, BrowserDisplayModePolicy.ORDERED_MODES[1], "第 2 档应为平板版");
        checkEquals(BrowserDisplayModePolicy.MODE_DESKTOP, BrowserDisplayModePolicy.ORDERED_MODES[2], "第 3 档应为电脑版");
        checkEquals("手机版", BrowserDisplayModePolicy.label(BrowserDisplayModePolicy.MODE_ANDROID), "android 文案");
        checkEquals("平板版", BrowserDisplayModePolicy.label(BrowserDisplayModePolicy.MODE_TABLET), "tablet 文案");
        checkEquals("电脑版", BrowserDisplayModePolicy.label(BrowserDisplayModePolicy.MODE_DESKTOP), "desktop 文案");

        check(BrowserDisplayModePolicy.isValidMode("android"), "应接受 android");
        check(BrowserDisplayModePolicy.isValidMode("tablet"), "应接受 tablet");
        check(BrowserDisplayModePolicy.isValidMode("desktop"), "应接受 desktop");
        check(!BrowserDisplayModePolicy.isValidMode("iphone"), "写入不再接受旧 iphone 模式");
        check(!BrowserDisplayModePolicy.isValidMode(""), "空模式无效");
        check(!BrowserDisplayModePolicy.isValidMode(null), "null 模式无效");

        checkEquals(BrowserDisplayModePolicy.MODE_TABLET,
            BrowserDisplayModePolicy.normalizeStoredMode("iphone"),
            "历史持久化的 iphone 模式读取时应平滑迁移为 tablet");
        checkEquals(BrowserDisplayModePolicy.MODE_TABLET,
            BrowserDisplayModePolicy.normalizeStoredMode("tablet"), "tablet 保持不变");
        checkEquals(BrowserDisplayModePolicy.MODE_DESKTOP,
            BrowserDisplayModePolicy.normalizeStoredMode("desktop"), "desktop 保持不变");
        checkEquals(BrowserDisplayModePolicy.MODE_ANDROID,
            BrowserDisplayModePolicy.normalizeStoredMode("unknown"), "未知历史值应回落 android");
        checkEquals(BrowserDisplayModePolicy.MODE_ANDROID,
            BrowserDisplayModePolicy.normalizeStoredMode(null), "null 历史值应回落 android");

        checkEquals(0, BrowserDisplayModePolicy.viewportWidth("android"), "手机版不覆盖视口宽度");
        check(!BrowserDisplayModePolicy.usesWideViewportOverride("android"), "手机版不走宽视口覆盖");
        checkEquals("", BrowserDisplayModePolicy.viewportOverrideScript(0), "宽度 <= 0 不生成覆盖脚本");

        checkEquals(820, BrowserDisplayModePolicy.viewportWidth("tablet"), "平板版应使用 820px 视口");
        check(BrowserDisplayModePolicy.usesWideViewportOverride("tablet"), "平板版应启用宽视口覆盖");
        String tabletScript = BrowserDisplayModePolicy.viewportOverrideScript(820);
        check(tabletScript.contains("width=820") && !tabletScript.contains("width=1280"),
            "平板版视口脚本应注入 width=820");

        checkEquals(1280, BrowserDisplayModePolicy.viewportWidth("desktop"), "电脑版应保持 1280px 视口");
        check(BrowserDisplayModePolicy.usesWideViewportOverride("desktop"), "电脑版应启用宽视口覆盖");
        String desktopScript = BrowserDisplayModePolicy.viewportOverrideScript(1280);
        check(desktopScript.contains("width=1280") && !desktopScript.contains("width=820"),
            "电脑版视口脚本应注入 width=1280");

        String sourceUa = "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A) "
            + "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36";
        String androidUa = BrowserDisplayModePolicy.userAgent("android", sourceUa);
        String tabletUa = BrowserDisplayModePolicy.userAgent("tablet", sourceUa);
        String desktopUa = BrowserDisplayModePolicy.userAgent("desktop", sourceUa);
        check(androidUa.contains("Android 14; K") && androidUa.contains("Chrome/131.0.6778.135")
            && androidUa.contains(" Mobile Safari/537.36"), "手机版 UA 应保留 Mobile 词元");
        check(tabletUa.contains("Android 14; K") && tabletUa.contains("Chrome/131.0.6778.135")
            && tabletUa.endsWith(" Safari/537.36") && !tabletUa.contains("Mobile")
            && !tabletUa.contains("iPhone") && !tabletUa.contains("iPad"),
            "平板版 UA 应采用非 Mobile 的 Android Chromium 平板 UA");
        check(desktopUa.contains("Windows NT 10.0; Win64; x64") && desktopUa.contains("Chrome/131.0.6778.135")
            && !desktopUa.contains("Mobile"), "电脑版 UA 应保持桌面 Windows Chrome");

        String fallbackTabletUa = BrowserDisplayModePolicy.userAgent("tablet", null);
        check(fallbackTabletUa.contains("Android 13; K") && fallbackTabletUa.contains("Chrome/120.0.0.0"),
            "缺少原始 UA 时应使用默认 Android 13 与 Chrome 120 兜底");

        BrowserDisplayModePolicy.MetadataSpec androidMeta =
            BrowserDisplayModePolicy.metadataSpec("android", sourceUa);
        check(androidMeta.mobile() && "Android".equals(androidMeta.platform())
            && "14".equals(androidMeta.platformVersion()) && !androidMeta.use64Bitness()
            && androidMeta.formFactor() == BrowserDisplayModePolicy.FormFactor.MOBILE,
            "手机版 Client Hints 规格不正确");

        BrowserDisplayModePolicy.MetadataSpec tabletMeta =
            BrowserDisplayModePolicy.metadataSpec("tablet", sourceUa);
        check(!tabletMeta.mobile() && "Android".equals(tabletMeta.platform())
            && "14".equals(tabletMeta.platformVersion()) && "arm".equals(tabletMeta.architecture())
            && !tabletMeta.use64Bitness()
            && tabletMeta.formFactor() == BrowserDisplayModePolicy.FormFactor.TABLET,
            "平板版 Client Hints 应声明 mobile=false、Android 平台与 TABLET 形态");

        BrowserDisplayModePolicy.MetadataSpec desktopMeta =
            BrowserDisplayModePolicy.metadataSpec("desktop", sourceUa);
        check(!desktopMeta.mobile() && "Windows".equals(desktopMeta.platform())
            && "10.0.0".equals(desktopMeta.platformVersion()) && "x86".equals(desktopMeta.architecture())
            && desktopMeta.use64Bitness()
            && desktopMeta.formFactor() == BrowserDisplayModePolicy.FormFactor.DESKTOP,
            "电脑版 Client Hints 规格不正确");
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
