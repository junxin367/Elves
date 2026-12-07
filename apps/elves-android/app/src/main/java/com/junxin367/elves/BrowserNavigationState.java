package com.junxin367.elves;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.Locale;
import java.util.Objects;

/**
 * 显式不可变 WebView 导航状态机（纯 Java，无 Android 依赖，便于单元测试验证）。
 *
 * 将原先分散在 BrowserSession 十余个可变布尔/字符串字段中的导航状态收口为：
 * - committed：当前已在 WebView 真实提交的文档快照（离开首页未提交前为 null）；
 * - pending：在途主文档导航草稿（来自地址栏 navigate / reload / stepHistory / 页内链接 shouldOverrideUrlLoading）。
 *
 * 语义约束：
 * - 页内链接（inPageLink=true）在尚未触发 onPageStarted 前不提前覆写当前已提交页的地址栏、来源或完成态，
 *   避免下载链接、HTTP 204 或无文档提交跳转残留僵尸状态；
 * - 停止加载时原子丢弃未提交 pending 并完整回退至 committed（含历史裁剪标志同步）；
 * - URL 比较统一归一化大小写、默认端口（http:80 / https:443）、IPv6 压缩、点段路径与百分号编码，并支持 HSTS 内部升级匹配。
 */
final class BrowserNavigationState {
    record CommittedDocument(
        String browserUrl,
        String displayUrl,
        String origin,
        String title,
        boolean failed,
        boolean finished
    ) {
        CommittedDocument withTitle(String nextTitle) {
            return new CommittedDocument(browserUrl, displayUrl, origin, nextTitle, failed, finished);
        }

        CommittedDocument withUrl(String nextBrowserUrl, String nextDisplayUrl) {
            return new CommittedDocument(nextBrowserUrl, nextDisplayUrl, origin, title, failed, finished);
        }

        CommittedDocument withFinished(boolean nextFinished, boolean nextFailed) {
            return new CommittedDocument(browserUrl, displayUrl, origin, title, nextFailed, nextFinished);
        }
    }

    record PendingNavigation(
        String browserUrl,
        String displayUrl,
        String origin,
        String title,
        boolean fromHome,
        boolean inPageLink,
        boolean started,
        boolean sawSub100Progress,
        boolean failed
    ) {
        PendingNavigation withStarted(String nextBrowserUrl, String nextDisplayUrl, String nextOrigin, boolean nextFailed) {
            return new PendingNavigation(nextBrowserUrl, nextDisplayUrl, nextOrigin, "", fromHome, inPageLink, true, true, nextFailed);
        }

        PendingNavigation withRedirect(String nextBrowserUrl, String nextDisplayUrl, String nextOrigin) {
            return new PendingNavigation(nextBrowserUrl, nextDisplayUrl, nextOrigin, "", fromHome, inPageLink, started, sawSub100Progress, false);
        }

        PendingNavigation withTitle(String nextTitle) {
            return new PendingNavigation(browserUrl, displayUrl, origin, nextTitle, fromHome, inPageLink, started, sawSub100Progress, failed);
        }

        PendingNavigation withSub100Progress() {
            return new PendingNavigation(browserUrl, displayUrl, origin, title, fromHome, inPageLink, started, true, failed);
        }

        PendingNavigation withFailed(boolean nextFailed) {
            return new PendingNavigation(browserUrl, displayUrl, origin, title, fromHome, inPageLink, started, sawSub100Progress, nextFailed);
        }
    }

    enum StopOutcome {
        NO_OP,
        SHOW_HOME,
        RESTORE_COMMITTED,
        STAY_ON_CURRENT
    }

    record StopResult(StopOutcome outcome, boolean shouldClearHistory, CommittedDocument restoredDocument) { }

    record ProgressResult(boolean accept, boolean abortedUnstartedLink) { }

    record VisitedHistoryResult(
        boolean accepted,
        boolean shouldClearHistory,
        boolean sameDocumentFinished,
        CommittedDocument document
    ) { }

    record PageFinishedResult(
        boolean accepted,
        boolean shouldClearHistory,
        boolean failed,
        CommittedDocument document
    ) { }

    private boolean home = true;
    private CommittedDocument committed;
    private PendingNavigation pending;
    private boolean clearHistoryOnCommit;
    private boolean loadingStopped;

    boolean isHome() { return home; }
    CommittedDocument committed() { return committed; }
    PendingNavigation pending() { return pending; }
    boolean isClearHistoryOnCommit() { return clearHistoryOnCommit; }
    boolean isLoadingStopped() { return loadingStopped; }

    boolean hasCommittedSinceHome() { return committed != null; }

    /** 是否处于“页内链接尚未进入 onPageStarted”的过渡期（此时仍停留在已提交页）。 */
    private boolean isUnstartedInPageLinkWithCommitted() {
        return pending != null && pending.inPageLink() && !pending.started() && committed != null;
    }

    boolean isMainFrameStarted() {
        if (home) return false;
        if (isUnstartedInPageLinkWithCommitted()) return true;
        if (pending != null) return pending.started();
        return committed != null;
    }

    boolean isMainFrameFinished() {
        if (home) return false;
        if (isUnstartedInPageLinkWithCommitted()) return committed.finished();
        if (pending != null) return false;
        return committed != null && committed.finished();
    }

    boolean isMainFrameFailed() {
        if (home) return false;
        if (isUnstartedInPageLinkWithCommitted()) return pending.failed() || committed.failed();
        if (pending != null) return pending.failed();
        return committed != null && committed.failed();
    }

    String activeBrowserUrl() {
        if (isUnstartedInPageLinkWithCommitted()) return committed.browserUrl();
        if (pending != null) return pending.browserUrl();
        if (committed != null) return committed.browserUrl();
        return "";
    }

    String activeDisplayUrl() {
        if (isUnstartedInPageLinkWithCommitted()) return committed.displayUrl();
        if (pending != null) return pending.displayUrl();
        if (committed != null) return committed.displayUrl();
        return "";
    }

    String activeOrigin() {
        if (isUnstartedInPageLinkWithCommitted()) return committed.origin();
        if (pending != null) return pending.origin();
        if (committed != null) return committed.origin();
        return "";
    }

    String currentTitle() {
        if (home) return "";
        if (isUnstartedInPageLinkWithCommitted()) return committed.title();
        if (pending != null) return pending.started() ? pending.title() : "";
        return committed == null ? "" : committed.title();
    }

    boolean canStepHistory(boolean webViewCanStep) {
        return !home && committed != null && !clearHistoryOnCommit && webViewCanStep;
    }

    /** 判断 SSL 错误 URL 是否属于当前主文档（避免把子资源坏证书误标为主文档，或把未启动主文档误标为子资源）。 */
    boolean isMainFrameSslCandidate(String sslUrl) {
        if (home || sslUrl == null || sslUrl.isEmpty()) return false;
        if (pending != null) return matchesNavigationTarget(sslUrl, pending.browserUrl());
        return committed != null && matchesNavigationTarget(sslUrl, committed.browserUrl());
    }

    /** 进入首页并清空已提交/在途文档，要求下次离开首页提交后裁剪 WebView 历史。 */
    void enterHome() {
        home = true;
        committed = null;
        pending = null;
        clearHistoryOnCommit = true;
        loadingStopped = false;
    }

    /**
     * 主动发起导航（地址栏 navigate / 刷新 reload / 历史步进 stepHistory）。
     * 返回 true 表示命中稳定健康同文档（无需隐藏 WebView 或等待 onPageStarted）。
     */
    boolean beginNavigation(String browserUrl, String displayUrl, String origin, boolean sameDocumentCandidate) {
        boolean leavingHome = home;
        if (leavingHome) {
            committed = null;
            clearHistoryOnCommit = true;
        }
        home = false;
        loadingStopped = false;
        // 仅在无已启动在途导航（允许取消尚未进入 onPageStarted 的慢速/下载链接）、当前已提交文档健康且已完成、
        // 且与目标确实同文档时才走同文档短路，避免半加载新页错贴旧页标题、失败页露底或 #fragment 重复导航永久白屏。
        boolean sameDoc = !leavingHome
            && (pending == null || !pending.started())
            && committed != null
            && !committed.failed()
            && committed.finished()
            && sameDocumentCandidate
            && sameDocument(browserUrl, committed.browserUrl());
        if (sameDoc) {
            String keptTitle = committed.title();
            committed = new CommittedDocument(browserUrl, displayUrl, origin, keptTitle, false, true);
            pending = null;
            return true;
        }
        pending = new PendingNavigation(browserUrl, displayUrl, origin, "",
            leavingHome || committed == null, false, false, false, false);
        return false;
    }

    /**
     * 页内点击链接或服务端主框架重定向（shouldOverrideUrlLoading）。
     * - 同文档 #hash 链接直接更新 committed 锚点，不建僵尸 pending；
     * - 跨文档页内链接保留原 committed 快照与地址/来源，仅记录 inPageLink pending 供回调校验与停止/下载回滚。
     */
    void beginInPageLinkOrRedirect(String browserUrl, String displayUrl, String origin) {
        if (home) return;
        loadingStopped = false;
        if (pending != null) {
            pending = pending.withRedirect(browserUrl, displayUrl, origin);
            return;
        }
        if (committed != null && sameDocument(browserUrl, committed.browserUrl())) {
            committed = committed.withUrl(browserUrl, displayUrl);
            return;
        }
        pending = new PendingNavigation(browserUrl, displayUrl, origin, "",
            committed == null, true, false, false, false);
    }

    /** 下载回调或明确放弃的页内链接：仅当 pending 为未启动页内链接时安全丢弃。 */
    boolean abortUnstartedInPageLink() {
        if (isUnstartedInPageLinkWithCommitted()) {
            pending = null;
            return true;
        }
        return false;
    }

    /**
     * 响应 onProgressChanged：
     * - 若刚执行 stopLoading 且进度尚未回到 100 则忽略迟到进度；
     * - 若未启动页内链接经历过 <100 进度后直接回到 100 且 WebView 仍停在原页（下载 / HTTP 204 / 无文档提交），自动清理僵尸 pending。
     */
    ProgressResult acceptProgress(int value, String webViewUrl) {
        if (loadingStopped && value < 100) return new ProgressResult(false, false);
        if (value < 100 && pending != null && !pending.started()) {
            pending = pending.withSub100Progress();
        }
        boolean abortedLink = false;
        if (value >= 100) {
            loadingStopped = false;
            if (isUnstartedInPageLinkWithCommitted()
                && pending.sawSub100Progress()
                && webViewUrl != null && sameDocument(webViewUrl, committed.browserUrl())) {
                pending = null;
                abortedLink = true;
            }
        }
        return new ProgressResult(true, abortedLink);
    }

    /**
     * 响应 onPageStarted。按 sameDocument + HSTS 升级校验回调合法性，并保留状态机内已记录的失败态。
     */
    boolean acceptPageStarted(String address, String displayUrl, String origin,
        boolean inBackForwardHistory, boolean mainFrameFailed) {
        if (home) return false;
        if (pending != null) {
            boolean matchesPending = matchesNavigationTarget(address, pending.browserUrl());
            boolean allowedHistory = !pending.fromHome() && inBackForwardHistory;
            if (!pending.started() && !matchesPending && !allowedHistory) {
                return false;
            }
            loadingStopped = false;
            boolean effectiveFailed = mainFrameFailed || (matchesPending && pending.failed());
            pending = pending.withStarted(address, displayUrl, origin, effectiveFailed);
            return true;
        }
        if (committed != null) {
            loadingStopped = false;
            if (sameDocument(address, committed.browserUrl())) {
                committed = committed.withFinished(false, mainFrameFailed);
            } else {
                // 未经过 shouldOverrideUrlLoading 的主文档导航（例如页内 POST 表单或 JS 跳转）。
                pending = new PendingNavigation(address, displayUrl, origin, "", false, false, true, true, mainFrameFailed);
            }
            return true;
        }
        return false;
    }

    /**
     * 响应 doUpdateVisitedHistory。
     * - 存在未启动的显式导航（!inPageLink && !started）时，严格丢弃与 pending 不同文档的旧页同文档回调；
     * - 存在未启动页内链接（inPageLink && !started）时，允许当前已提交页自身的 SPA 路由变更，同时丢弃已取消的链接占位；
     * - 离开首页后的首个真实提交触发一次性 clearHistory；
     * - SPA 同文档后退/前进（未触发 onPageStarted）直接恢复 finished=true。
     */
    VisitedHistoryResult acceptVisitedHistory(String address, String displayUrl, String origin, String title) {
        if (home || address == null || address.isEmpty()) {
            return new VisitedHistoryResult(false, false, false, committed);
        }
        String cleanTitle = title == null ? "" : title.trim();
        if (pending != null) {
            boolean matchesPending = matchesNavigationTarget(address, pending.browserUrl());
            if (!pending.started() && !matchesPending) {
                // 若只是未启动的页内链接（可能为 204/下载），不阻断原已提交页自身的 SPA pushState/replaceState。
                if (pending.inPageLink() && committed != null && origin.equals(committed.origin())) {
                    boolean sameDoc = sameDocument(address, committed.browserUrl());
                    String effectiveTitle = cleanTitle.isEmpty() ? committed.title() : cleanTitle;
                    committed = new CommittedDocument(
                        address,
                        displayUrl.isEmpty() ? committed.displayUrl() : displayUrl,
                        origin.isEmpty() ? committed.origin() : origin,
                        effectiveTitle,
                        sameDoc && committed.failed(),
                        committed.finished()
                    );
                    boolean clearHistory = clearHistoryOnCommit;
                    clearHistoryOnCommit = false;
                    return new VisitedHistoryResult(true, clearHistory, false, committed);
                }
                return new VisitedHistoryResult(false, false, false, committed);
            }
            boolean sameDocTraversal = !pending.started() && matchesPending;
            boolean clearHistory = clearHistoryOnCommit;
            clearHistoryOnCommit = false;
            String effectiveTitle = !cleanTitle.isEmpty() ? cleanTitle
                : !pending.title().isEmpty() ? pending.title()
                : committed != null && sameDocument(address, committed.browserUrl()) ? committed.title() : "";
            committed = new CommittedDocument(
                address,
                displayUrl.isEmpty() ? pending.displayUrl() : displayUrl,
                origin.isEmpty() ? pending.origin() : origin,
                effectiveTitle,
                pending.failed(),
                sameDocTraversal
            );
            pending = null;
            return new VisitedHistoryResult(true, clearHistory, sameDocTraversal, committed);
        }
        if (committed != null) {
            boolean sameDoc = sameDocument(address, committed.browserUrl());
            String effectiveTitle = cleanTitle.isEmpty() ? committed.title() : cleanTitle;
            boolean keepFinished = committed.finished();
            boolean keepFailed = sameDoc && committed.failed();
            committed = new CommittedDocument(
                address,
                displayUrl.isEmpty() ? committed.displayUrl() : displayUrl,
                origin.isEmpty() ? committed.origin() : origin,
                effectiveTitle,
                keepFailed,
                keepFinished
            );
            boolean clearHistory = clearHistoryOnCommit;
            clearHistoryOnCommit = false;
            return new VisitedHistoryResult(true, clearHistory, false, committed);
        }
        return new VisitedHistoryResult(false, false, false, null);
    }

    /** 响应 onPageFinished，保留状态机内已记录的 failed 标志不因诊断列表清空/上限而丢失。 */
    PageFinishedResult acceptPageFinished(String address, String displayUrl, String origin,
        String fallbackTitle, boolean mainFrameFailed) {
        if (home) return new PageFinishedResult(false, false, false, committed);
        if (pending != null) {
            if (pending.started() && matchesNavigationTarget(address, pending.browserUrl())) {
                boolean clearHistory = clearHistoryOnCommit;
                clearHistoryOnCommit = false;
                boolean effectiveFailed = mainFrameFailed || pending.failed();
                String title = !pending.title().isEmpty() ? pending.title()
                    : fallbackTitle == null ? "" : fallbackTitle.trim();
                committed = new CommittedDocument(
                    address,
                    displayUrl.isEmpty() ? pending.displayUrl() : displayUrl,
                    origin.isEmpty() ? pending.origin() : origin,
                    title,
                    effectiveFailed,
                    true
                );
                pending = null;
                loadingStopped = false;
                return new PageFinishedResult(true, clearHistory, effectiveFailed, committed);
            }
            // 未启动的页内链接（如 DOMContentLoaded 自动触发下载或用户点击 204）不阻断当前已提交页的 onPageFinished；
            // 此时继续落入下方 committed 分支标记页面完成，同时保留 pending 待下载回调或进度 100 回收。
            if (!isUnstartedInPageLinkWithCommitted() || !matchesNavigationTarget(address, committed.browserUrl())) {
                return new PageFinishedResult(false, false, false, committed);
            }
        }
        if (committed != null && matchesNavigationTarget(address, committed.browserUrl())) {
            boolean clearHistory = clearHistoryOnCommit;
            clearHistoryOnCommit = false;
            boolean effectiveFailed = mainFrameFailed || committed.failed();
            String title = committed.title().isEmpty() && fallbackTitle != null ? fallbackTitle.trim() : committed.title();
            committed = new CommittedDocument(
                address,
                displayUrl.isEmpty() ? committed.displayUrl() : displayUrl,
                origin.isEmpty() ? committed.origin() : origin,
                title,
                effectiveFailed,
                true
            );
            loadingStopped = false;
            return new PageFinishedResult(true, clearHistory, effectiveFailed, committed);
        }
        return new PageFinishedResult(false, false, false, committed);
    }

    /**
     * 响应 onReceivedError / onReceivedHttpError 的主框架错误。
     * 支持 HSTS 升级匹配与稳定态非 GET 主文档导航（例如 POST 表单错误先于 onPageStarted 到达）。
     */
    boolean acceptMainFrameError(String target, String displayUrl, String origin, String method) {
        if (home) return false;
        if (pending != null) {
            if (matchesNavigationTarget(target, pending.browserUrl())) {
                pending = pending.withFailed(true);
                return true;
            }
            // 一旦页内链接已进入 onPageStarted（pending.started()==true），禁止旧页迟到错误回落覆盖新页。
            if (!isUnstartedInPageLinkWithCommitted()) return false;
            // 未启动页内链接不阻断原页面自身触发的非 GET 表单主框架错误。
        }
        if (committed != null) {
            if (matchesNavigationTarget(target, committed.browserUrl())) {
                committed = committed.withFinished(committed.finished(), true);
                return true;
            }
            boolean nonGetNavigation = method != null && !"GET".equalsIgnoreCase(method);
            if (nonGetNavigation) {
                pending = new PendingNavigation(target, displayUrl, origin, "", false, false, false, false, true);
                return true;
            }
        }
        return false;
    }

    /** 响应 onReceivedTitle；返回 true 表示当前处于稳定成功页，应同步写入历史标题。 */
    boolean updateTitle(String rawTitle) {
        if (home || rawTitle == null || rawTitle.trim().isEmpty()) return false;
        String clean = rawTitle.trim();
        if (isUnstartedInPageLinkWithCommitted()) {
            committed = committed.withTitle(clean);
            return committed.finished() && !committed.failed();
        }
        if (pending != null) {
            if (pending.started()) pending = pending.withTitle(clean);
            return false;
        }
        if (committed != null) {
            committed = committed.withTitle(clean);
            return committed.finished() && !committed.failed();
        }
        return false;
    }

    /**
     * 响应用户主动点击停止加载。
     * - 未开始提交（!pending.started）：原子丢弃 pending 并回退至 committed（无 committed 则回首页）；
     * - 已进入 onPageStarted 且 WebView 已切到新文档：就地升格为 committed(finished=true) 并同步消费 clearHistoryOnCommit；
     * - doUpdateVisitedHistory 后停止（pending==null && !committed.finished）：补齐 finished=true 保持对称不变量。
     */
    StopResult stopLoading(String webViewUrl, String webViewDisplayUrl, String webViewOrigin, String webViewTitle) {
        if (home) return new StopResult(StopOutcome.NO_OP, false, null);
        loadingStopped = true;
        if (pending != null) {
            if (!pending.started()) {
                pending = null;
                return restoreCommittedOrHome();
            }
            if (webViewUrl != null && !webViewUrl.isEmpty() && !"about:blank".equals(webViewUrl)
                && matchesNavigationTarget(webViewUrl, pending.browserUrl())) {
                boolean clearHistory = clearHistoryOnCommit;
                clearHistoryOnCommit = false;
                String cleanTitle = !pending.title().isEmpty() ? pending.title()
                    : webViewTitle == null ? "" : webViewTitle.trim();
                committed = new CommittedDocument(
                    webViewUrl,
                    webViewDisplayUrl.isEmpty() ? pending.displayUrl() : webViewDisplayUrl,
                    webViewOrigin.isEmpty() ? pending.origin() : webViewOrigin,
                    cleanTitle,
                    pending.failed(),
                    true
                );
                pending = null;
                return new StopResult(StopOutcome.STAY_ON_CURRENT, clearHistory, committed);
            }
            pending = null;
            return restoreCommittedOrHome();
        }
        if (committed == null) {
            enterHome();
            return new StopResult(StopOutcome.SHOW_HOME, false, null);
        }
        boolean clearHistory = clearHistoryOnCommit;
        clearHistoryOnCommit = false;
        if (!committed.finished()) {
            committed = committed.withFinished(true, committed.failed());
        }
        return new StopResult(StopOutcome.STAY_ON_CURRENT, clearHistory, committed);
    }

    private StopResult restoreCommittedOrHome() {
        if (committed == null) {
            enterHome();
            return new StopResult(StopOutcome.SHOW_HOME, false, null);
        }
        // view.stopLoading() 会同时中止原已提交页尚未完成的子资源加载；补齐 finished=true 保持静止态不变量。
        if (!committed.finished()) {
            committed = committed.withFinished(true, committed.failed());
        }
        return new StopResult(StopOutcome.RESTORE_COMMITTED, false, committed);
    }

    /** 判断 reload() 是否应退化为重新 navigate(activeDisplayUrl()) 而非调用 view.reload()。 */
    boolean shouldReloadViaNavigate(String webViewUrl) {
        if (committed == null) return true;
        if (webViewUrl == null || webViewUrl.isEmpty() || "about:blank".equals(webViewUrl)) return true;
        if (isUnstartedInPageLinkWithCommitted()) {
            return !sameDocument(webViewUrl, committed.browserUrl());
        }
        String expected = activeBrowserUrl();
        return !expected.isEmpty() && !matchesNavigationTarget(webViewUrl, expected);
    }

    /**
     * 规范化 URL（大小写、默认端口 http:80 / https:443、RFC 5952 IPv6、点段路径与百分号解码）后比较是否同一地址。
     */
    static boolean sameAddress(String first, String second) {
        if (first == null || second == null || first.isEmpty() || second.isEmpty()) return false;
        if (first.equals(second)) return true;
        ParsedUri left = ParsedUri.parse(first);
        ParsedUri right = ParsedUri.parse(second);
        if (left == null || right == null) return false;
        return left.scheme.equals(right.scheme)
            && left.host.equals(right.host)
            && left.normalizedPort() == right.normalizedPort()
            && left.path.equals(right.path)
            && Objects.equals(left.query, right.query)
            && Objects.equals(left.fragment, right.fragment);
    }

    static boolean sameDocument(String first, String second) {
        return first != null && !first.isEmpty()
            && second != null && !second.isEmpty()
            && sameAddress(withoutFragment(first), withoutFragment(second));
    }

    /**
     * 判断实际回调 URL（actual）是否匹配预期导航目标（expected）：
     * 忽略 fragment，并允许 Chromium HSTS 内部从 http(默认80) 自动升级至 https(默认443)。
     */
    static boolean matchesNavigationTarget(String actual, String expected) {
        if (actual == null || expected == null || actual.isEmpty() || expected.isEmpty()) return false;
        if (sameDocument(actual, expected)) return true;
        ParsedUri left = ParsedUri.parse(withoutFragment(actual));
        ParsedUri right = ParsedUri.parse(withoutFragment(expected));
        if (left == null || right == null) return false;
        boolean hstsUpgrade = "https".equals(left.scheme) && "http".equals(right.scheme)
            && left.normalizedPort() == 443 && right.normalizedPort() == 80;
        return hstsUpgrade
            && left.host.equals(right.host)
            && left.path.equals(right.path)
            && Objects.equals(left.query, right.query);
    }

    static String withoutFragment(String address) {
        if (address == null) return "";
        int fragment = address.indexOf('#');
        return fragment < 0 ? address : address.substring(0, fragment);
    }

    static String webOrigin(String value) {
        ParsedUri parsed = ParsedUri.parse(value);
        if (parsed == null || !("http".equals(parsed.scheme) || "https".equals(parsed.scheme))) return "";
        int port = parsed.port;
        boolean defaultPort = ("http".equals(parsed.scheme) && port == 80)
            || ("https".equals(parsed.scheme) && port == 443);
        return parsed.scheme + "://" + parsed.host
            + (port > 0 && !defaultPort ? ":" + port : "");
    }

    private record ParsedUri(String scheme, String host, int port, String path, String query, String fragment) {
        int normalizedPort() {
            if (port > 0) return port;
            if ("http".equals(scheme)) return 80;
            if ("https".equals(scheme)) return 443;
            return port;
        }

        static ParsedUri parse(String raw) {
            if (raw == null || raw.isEmpty()) return null;
            try {
                URI uri = URI.create(raw);
                String scheme = uri.getScheme();
                String host = uri.getHost();
                // java.net.URI 对含下划线主机名（如 my_service）或未转码 IDN 会解析成功但 getHost()==null，
                // 此时回退至 parseLenient 与 Android Uri.parse 保持一致。
                if (scheme != null && host != null && !host.isEmpty()) {
                    String lowerScheme = scheme.toLowerCase(Locale.ROOT);
                    String canonicalHost = canonicalizeHost(host);
                    if (canonicalHost == null) return null;
                    int port = uri.getPort();
                    if (port == 0 || port > 65_535 || port < -1
                        || (port == -1 && hasExplicitInvalidPort(uri.getRawAuthority()))) {
                        return null;
                    }
                    String decodedPath = normalizeAndDecodePath(uri.getRawPath());
                    String decodedQuery = uri.getRawQuery() == null ? null : decodePercent(uri.getRawQuery(), false);
                    String decodedFragment = uri.getRawFragment() == null ? null : decodePercent(uri.getRawFragment(), false);
                    return new ParsedUri(lowerScheme, canonicalHost, port, decodedPath, decodedQuery, decodedFragment);
                }
            } catch (IllegalArgumentException ignored) {
                // 回退至宽松解析以兼容未编码中文路径、空格查询词与下划线主机名。
            }
            return parseLenient(raw);
        }

        private static boolean hasExplicitInvalidPort(String rawAuthority) {
            if (rawAuthority == null || rawAuthority.isEmpty()) return false;
            int at = rawAuthority.lastIndexOf('@');
            String hostPort = at >= 0 ? rawAuthority.substring(at + 1) : rawAuthority;
            if (hostPort.startsWith("[")) {
                int close = hostPort.indexOf(']');
                if (close < 0 || close + 1 >= hostPort.length()) return false;
                return hostPort.charAt(close + 1) != ':' || close + 2 < hostPort.length();
            }
            int colon = hostPort.lastIndexOf(':');
            return colon >= 0 && colon + 1 < hostPort.length();
        }

        private static ParsedUri parseLenient(String raw) {
            int schemeEnd = raw.indexOf("://");
            if (schemeEnd <= 0) return null;
            String scheme = raw.substring(0, schemeEnd).toLowerCase(Locale.ROOT);
            for (int i = 0; i < scheme.length(); i++) {
                char c = scheme.charAt(i);
                boolean ok = (c >= 'a' && c <= 'z') || (i > 0 && ((c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.'));
                if (!ok) return null;
            }
            int restStart = schemeEnd + 3;
            int fragIndex = raw.indexOf('#', restStart);
            String fragment = fragIndex >= 0 ? decodePercent(raw.substring(fragIndex + 1), false) : null;
            String beforeFrag = fragIndex >= 0 ? raw.substring(restStart, fragIndex) : raw.substring(restStart);
            int queryIndex = beforeFrag.indexOf('?');
            String query = queryIndex >= 0 ? decodePercent(beforeFrag.substring(queryIndex + 1), false) : null;
            String authorityAndPath = queryIndex >= 0 ? beforeFrag.substring(0, queryIndex) : beforeFrag;
            int pathIndex = authorityAndPath.indexOf('/');
            String authority = pathIndex >= 0 ? authorityAndPath.substring(0, pathIndex) : authorityAndPath;
            String rawPath = pathIndex >= 0 ? authorityAndPath.substring(pathIndex) : "/";
            int at = authority.lastIndexOf('@');
            String hostPort = at >= 0 ? authority.substring(at + 1) : authority;
            if (hostPort.isEmpty()) return null;
            String host;
            int port = -1;
            if (hostPort.startsWith("[")) {
                int close = hostPort.indexOf(']');
                if (close < 0) return null;
                host = hostPort.substring(0, close + 1);
                if (close + 1 < hostPort.length()) {
                    if (hostPort.charAt(close + 1) != ':') return null;
                    String portText = hostPort.substring(close + 2);
                    if (!portText.isEmpty()) {
                        port = parsePortStrict(portText);
                        if (port < 0) return null;
                    }
                }
            } else {
                int colon = hostPort.lastIndexOf(':');
                if (colon >= 0) {
                    host = hostPort.substring(0, colon);
                    String portText = hostPort.substring(colon + 1);
                    if (!portText.isEmpty()) {
                        port = parsePortStrict(portText);
                        if (port < 0) return null;
                    }
                } else {
                    host = hostPort;
                }
            }
            String canonicalHost = canonicalizeHost(host);
            if (canonicalHost == null) return null;
            return new ParsedUri(scheme, canonicalHost, port, normalizeAndDecodePath(rawPath), query, fragment);
        }

        private static int parsePortStrict(String text) {
            if (text == null || text.isEmpty() || text.length() > 5) return -1;
            for (int i = 0; i < text.length(); i++) {
                char c = text.charAt(i);
                if (c < '0' || c > '9') return -1;
            }
            int value = Integer.parseInt(text);
            return value >= 1 && value <= 65_535 ? value : -1;
        }

        private static String canonicalizeHost(String host) {
            if (host == null || host.isEmpty()) return null;
            if (host.startsWith("[")) {
                if (!host.endsWith("]")) return null;
                String inner = host.substring(1, host.length() - 1);
                String compressed = canonicalizeIpv6(inner);
                return compressed == null ? null : "[" + compressed + "]";
            }
            for (int i = 0; i < host.length(); i++) {
                char c = host.charAt(i);
                if (c <= 0x20 || c == '/' || c == '\\' || c == '?' || c == '#' || c == '[' || c == ']') return null;
            }
            return host.toLowerCase(Locale.ROOT);
        }

        /** 按 RFC 5952 将合法 IPv6 字面量压缩为规范小写形式（如 0:0:0:0:0:0:0:1 -> ::1），不触发任何 DNS。 */
        private static String canonicalizeIpv6(String input) {
            if (input == null || input.isEmpty()) return null;
            // 仅处理纯十六进制/冒号形式；含 IPv4 尾段（如 ::ffff:127.0.0.1）先转为两组 16-bit。
            String normalized = input.toLowerCase(Locale.ROOT);
            int lastColon = normalized.lastIndexOf(':');
            if (normalized.contains(".")) {
                if (lastColon < 0) return null;
                String ipv4Part = normalized.substring(lastColon + 1);
                String[] octets = ipv4Part.split("\\.", -1);
                if (octets.length != 4) return null;
                int[] v4 = new int[4];
                for (int i = 0; i < 4; i++) {
                    if (octets[i].isEmpty() || octets[i].length() > 3) return null;
                    for (int j = 0; j < octets[i].length(); j++) {
                        char c = octets[i].charAt(j);
                        if (c < '0' || c > '9') return null;
                    }
                    v4[i] = Integer.parseInt(octets[i]);
                    if (v4[i] > 255) return null;
                }
                normalized = normalized.substring(0, lastColon + 1)
                    + Integer.toHexString((v4[0] << 8) | v4[1]) + ":"
                    + Integer.toHexString((v4[2] << 8) | v4[3]);
            }
            String[] halves = normalized.split("::", -1);
            if (halves.length > 2) return null;
            int[] groups = new int[8];
            if (halves.length == 1) {
                String[] parts = halves[0].split(":", -1);
                if (parts.length != 8) return null;
                for (int i = 0; i < 8; i++) {
                    int value = parseHexGroup(parts[i]);
                    if (value < 0) return null;
                    groups[i] = value;
                }
            } else {
                String[] left = halves[0].isEmpty() ? new String[0] : halves[0].split(":", -1);
                String[] right = halves[1].isEmpty() ? new String[0] : halves[1].split(":", -1);
                if (left.length + right.length >= 8) return null;
                for (int i = 0; i < left.length; i++) {
                    int value = parseHexGroup(left[i]);
                    if (value < 0) return null;
                    groups[i] = value;
                }
                int rightStart = 8 - right.length;
                for (int i = 0; i < right.length; i++) {
                    int value = parseHexGroup(right[i]);
                    if (value < 0) return null;
                    groups[rightStart + i] = value;
                }
            }
            int bestStart = -1, bestLen = 0;
            for (int i = 0; i < 8;) {
                if (groups[i] != 0) { i++; continue; }
                int j = i;
                while (j < 8 && groups[j] == 0) j++;
                int len = j - i;
                if (len >= 2 && len > bestLen) { bestStart = i; bestLen = len; }
                i = j;
            }
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < 8;) {
                if (i == bestStart) {
                    sb.append("::");
                    i += bestLen;
                    continue;
                }
                if (i > 0 && i != bestStart + bestLen) sb.append(':');
                sb.append(Integer.toHexString(groups[i]));
                i++;
            }
            return sb.toString();
        }

        private static int parseHexGroup(String group) {
            if (group == null || group.isEmpty() || group.length() > 4) return -1;
            int value = 0;
            for (int i = 0; i < group.length(); i++) {
                int digit = Character.digit(group.charAt(i), 16);
                if (digit < 0) return -1;
                value = (value << 4) | digit;
            }
            return value;
        }

        /**
         * 百分号解码并保留增补平面 Unicode（按 codePoint 处理，避免 Emoji 代理对被拆成 "??"）。
         * 当 preserveSlashAndPercent 为 true 时，保持 %2F 与 %25 为规范大写转义，防止与路径分隔符 '/' 混淆。
         */
        private static String decodePercent(String input, boolean preserveSlashAndPercent) {
            if (input == null || input.indexOf('%') < 0) return input;
            ByteArrayOutputStream bytes = new ByteArrayOutputStream(input.length());
            int len = input.length();
            for (int i = 0; i < len; i++) {
                char c = input.charAt(i);
                if (c == '%' && i + 2 < len) {
                    int hi = Character.digit(input.charAt(i + 1), 16);
                    int lo = Character.digit(input.charAt(i + 2), 16);
                    if (hi >= 0 && lo >= 0) {
                        int decodedByte = (hi << 4) | lo;
                        if (preserveSlashAndPercent && (decodedByte == '/' || decodedByte == '%')) {
                            bytes.write('%');
                            bytes.write('2');
                            bytes.write(decodedByte == '/' ? 'F' : '5');
                        } else {
                            bytes.write(decodedByte);
                        }
                        i += 2;
                        continue;
                    }
                }
                int codePoint = input.codePointAt(i);
                byte[] utf8 = new String(Character.toChars(codePoint)).getBytes(StandardCharsets.UTF_8);
                bytes.write(utf8, 0, utf8.length);
                i += Character.charCount(codePoint) - 1;
            }
            return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
        }

        /**
         * 先按字面 '/' 切分路径、再逐段解码并按 RFC 3986 消解 `.` / `..` 点段；
         * 保留中间连续空段（'//'）以及编码后的 '%2F'，避免将工作区相对/Linux 绝对/WSL UNC 路径折叠成同一路径。
         */
        private static String normalizeAndDecodePath(String rawPath) {
            if (rawPath == null || rawPath.isEmpty()) return "/";
            String path = rawPath.startsWith("/") ? rawPath : "/" + rawPath;
            String[] parts = path.split("/", -1);
            boolean trailingSlash = parts.length > 1 && parts[parts.length - 1].isEmpty();
            int end = trailingSlash ? parts.length - 1 : parts.length;
            Deque<String> stack = new ArrayDeque<>();
            for (int i = 1; i < end; i++) {
                String seg = decodePercent(parts[i], true);
                if (".".equals(seg)) {
                    if (i == end - 1) trailingSlash = true;
                    continue;
                }
                if ("..".equals(seg)) {
                    if (i == end - 1) trailingSlash = true;
                    if (!stack.isEmpty()) stack.removeLast();
                    continue;
                }
                stack.addLast(seg);
            }
            if (stack.isEmpty()) return "/";
            StringBuilder sb = new StringBuilder();
            for (String segment : stack) {
                sb.append('/').append(segment);
            }
            if (trailingSlash) sb.append('/');
            return sb.toString();
        }
    }
}
