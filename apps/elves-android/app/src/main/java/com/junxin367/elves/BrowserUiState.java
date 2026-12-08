package com.junxin367.elves;

/**
 * 浏览器原生界面状态与双向投影计算器（纯 Java，无 Android 依赖，便于单元测试验证）。
 *
 * 将原先分散在 BrowserActivity 的 settings / internalPage / sheetOpen / addressOverlay 等状态
 * 统一收敛为互斥的 Page 与 Overlay 枚举，并由 project(...) 产出全量双向布尔投影，
 * 同时统一管理全场景系统返回键的分层回退决策，避免页面/浮层/返回逻辑失步。
 */
final class BrowserUiState {
    enum Page {
        HOME_OR_WEB,
        TABS,
        LIBRARY,
        DIAGNOSTICS,
        SETTINGS,
        CREDENTIALS
    }

    enum Overlay {
        NONE,
        ADDRESS,
        SHEET
    }

    enum BackAction {
        CLOSE_ADDRESS_OVERLAY,
        CLOSE_BOTTOM_SHEET,
        CLOSE_SUB_PAGE,
        WEB_BACK,
        RETURN_HOME,
        EXIT_SESSION
    }

    record Transition(boolean shouldHideKeyboard, boolean shouldFinishActivity) { }

    record BackDecision(BackAction action, boolean shouldHideKeyboard) { }

    record Projection(
        boolean showHome,
        boolean showWeb,
        boolean showHomeHeader,
        boolean showSubHeader,
        String subTitle,
        boolean showSubClear,
        boolean showTabsPage,
        boolean showLibraryPage,
        boolean showDiagnosticsPage,
        boolean showSettingsPage,
        boolean showCredentialsPage,
        boolean showBottomChrome,
        boolean showWebBottomBar,
        boolean showAppNavBar,
        boolean navBarUsesSurface,
        boolean showAddressOverlay,
        boolean showSheetOverlay
    ) { }

    private Page page = Page.HOME_OR_WEB;
    private Overlay overlay = Overlay.NONE;
    private boolean libraryShowingHistory;
    private boolean returnToSettingsFromCredentials;
    // 标记当前网页浏览链路是否由首页进入：网页退无可退时优先回到首页，从会话直达链接进入时直接退回会话。
    private boolean webEnteredFromHome;

    Page page() { return page; }
    Overlay overlay() { return overlay; }
    boolean isLibraryShowingHistory() { return libraryShowingHistory; }
    void setLibraryShowingHistory(boolean showHistory) { libraryShowingHistory = showHistory; }
    boolean isReturnToSettingsFromCredentials() { return returnToSettingsFromCredentials; }
    boolean isWebEnteredFromHome() { return webEnteredFromHome; }

    void markWebEnteredFromHome(boolean fromHome) {
        webEnteredFromHome = fromHome;
    }

    boolean consumeWebEnteredFromHome() {
        boolean prev = webEnteredFromHome;
        webEnteredFromHome = false;
        return prev;
    }

    Transition openHome() {
        page = Page.HOME_OR_WEB;
        overlay = Overlay.NONE;
        webEnteredFromHome = false;
        return new Transition(true, false);
    }

    Transition openTabs() {
        page = Page.TABS;
        overlay = Overlay.NONE;
        return new Transition(true, false);
    }

    Transition closeTabs() {
        if (page == Page.TABS) page = Page.HOME_OR_WEB;
        overlay = Overlay.NONE;
        return new Transition(true, false);
    }

    Transition openLibrary(boolean showHistory) {
        page = Page.LIBRARY;
        overlay = Overlay.NONE;
        libraryShowingHistory = showHistory;
        return new Transition(true, false);
    }

    Transition openDiagnostics() {
        page = Page.DIAGNOSTICS;
        overlay = Overlay.NONE;
        return new Transition(true, false);
    }

    Transition openSettings() {
        page = Page.SETTINGS;
        overlay = Overlay.NONE;
        return new Transition(true, false);
    }

    Transition openCredentials(boolean fromSettings) {
        page = Page.CREDENTIALS;
        overlay = Overlay.NONE;
        returnToSettingsFromCredentials = fromSettings;
        return new Transition(true, false);
    }

    Transition openAddressOverlay() {
        overlay = Overlay.ADDRESS;
        return new Transition(false, false);
    }

    Transition closeAddressOverlay() {
        if (overlay == Overlay.ADDRESS) overlay = Overlay.NONE;
        return new Transition(true, false);
    }

    Transition openBottomSheet() {
        overlay = Overlay.SHEET;
        return new Transition(true, false);
    }

    Transition closeBottomSheet() {
        if (overlay == Overlay.SHEET) overlay = Overlay.NONE;
        return new Transition(false, false);
    }

    Transition navigateSavedTarget() {
        page = Page.HOME_OR_WEB;
        overlay = Overlay.NONE;
        return new Transition(true, false);
    }

    Transition navigateSubPageBack() {
        if (page == Page.SETTINGS) {
            page = Page.HOME_OR_WEB;
            overlay = Overlay.NONE;
            return new Transition(true, false);
        }
        if (page == Page.CREDENTIALS && returnToSettingsFromCredentials) {
            page = Page.SETTINGS;
            overlay = Overlay.NONE;
            return new Transition(true, false);
        }
        if (page != Page.HOME_OR_WEB) {
            page = Page.HOME_OR_WEB;
            overlay = Overlay.NONE;
            return new Transition(true, false);
        }
        return new Transition(true, true);
    }

    /**
     * 全场景系统返回键分层决策（用户确认方案）：
     * 浮层（搜索/更多抽屉）→ 二级内页（凭据→设置→宿主页）→ 网页优先回退上一地址（退无可退时若由首页进入则回首页，否则退回会话）→ 首页退回会话。
     * 模态确认/认证弹窗由 Dialog 层禁用系统返回，不进入此方法。
     */
    BackDecision handleSystemBack(boolean sessionReady, boolean sessionHome, boolean canGoBack) {
        if (!sessionReady) {
            page = Page.HOME_OR_WEB;
            overlay = Overlay.NONE;
            webEnteredFromHome = false;
            return new BackDecision(BackAction.EXIT_SESSION, true);
        }
        if (overlay == Overlay.ADDRESS) {
            overlay = Overlay.NONE;
            return new BackDecision(BackAction.CLOSE_ADDRESS_OVERLAY, true);
        }
        if (overlay == Overlay.SHEET) {
            overlay = Overlay.NONE;
            return new BackDecision(BackAction.CLOSE_BOTTOM_SHEET, false);
        }
        if (page == Page.CREDENTIALS && returnToSettingsFromCredentials) {
            page = Page.SETTINGS;
            overlay = Overlay.NONE;
            return new BackDecision(BackAction.CLOSE_SUB_PAGE, true);
        }
        if (page != Page.HOME_OR_WEB) {
            page = Page.HOME_OR_WEB;
            overlay = Overlay.NONE;
            return new BackDecision(BackAction.CLOSE_SUB_PAGE, true);
        }
        if (sessionHome) {
            return new BackDecision(BackAction.EXIT_SESSION, true);
        }
        if (canGoBack) {
            return new BackDecision(BackAction.WEB_BACK, true);
        }
        if (webEnteredFromHome) {
            webEnteredFromHome = false;
            return new BackDecision(BackAction.RETURN_HOME, true);
        }
        return new BackDecision(BackAction.EXIT_SESSION, true);
    }

    Transition onSessionInvalidated() {
        page = Page.HOME_OR_WEB;
        overlay = Overlay.NONE;
        webEnteredFromHome = false;
        return new Transition(true, false);
    }

    /**
     * 基于当前 UI 状态与会话状态计算所有页面/顶栏/底栏/浮层的双向投影；
     * 首页与网页态均支持底部「更多」抽屉，进入二级内页时自动收起抽屉与底栏。
     */
    Projection project(boolean sessionHome) {
        boolean isMain = page == Page.HOME_OR_WEB;
        boolean showHome = isMain && sessionHome;
        boolean showWeb = isMain && !sessionHome;
        boolean showTabs = page == Page.TABS;
        boolean showLibrary = page == Page.LIBRARY;
        boolean showDiagnostics = page == Page.DIAGNOSTICS;
        boolean showSettings = page == Page.SETTINGS;
        boolean showCredentials = page == Page.CREDENTIALS;
        // 标签页管理视图采用参考式独立全屏布局（含顶部标题与底部 ← / + / 清空 栏），不使用通用二级返回顶栏。
        boolean showSubHeader = !isMain && !showTabs;
        boolean showSubClear = showLibrary || showDiagnostics || showCredentials;
        String subTitle = showSettings ? "浏览器设置"
            : showLibrary ? "书签与历史"
            : showDiagnostics ? "网络诊断"
            : showCredentials ? "账号密码" : "";

        if (overlay == Overlay.SHEET && !isMain) {
            overlay = Overlay.NONE;
        }
        boolean showAddressOverlay = overlay == Overlay.ADDRESS;
        boolean showSheetOverlay = overlay == Overlay.SHEET && isMain;
        // 仅首页（4 项底栏）与网页态（单行底栏）展示主底栏；二级内页与标签页视图各自承载返回交互。
        boolean showBottomChrome = isMain;
        boolean navBarUsesSurface = isMain || showTabs;

        return new Projection(
            showHome,
            showWeb,
            showHome,
            showSubHeader,
            subTitle,
            showSubClear,
            showTabs,
            showLibrary,
            showDiagnostics,
            showSettings,
            showCredentials,
            showBottomChrome,
            showWeb,
            showHome,
            navBarUsesSurface,
            showAddressOverlay,
            showSheetOverlay
        );
    }
}
