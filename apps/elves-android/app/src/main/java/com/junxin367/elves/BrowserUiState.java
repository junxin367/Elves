package com.junxin367.elves;

/**
 * 浏览器原生界面状态与双向投影计算器（纯 Java，无 Android 依赖，便于单元测试验证）。
 *
 * 将原先分散在 BrowserActivity 的 settings / internalPage / sheetOpen / addressOverlay 等状态
 * 统一收敛为互斥的 Page 与 Overlay 枚举，并由 project(...) 产出全量双向布尔投影，
 * 避免“改了状态位却漏藏 View”或“某个切页入口漏收软键盘”的结构性失步。
 */
final class BrowserUiState {
    enum Page {
        HOME_OR_WEB,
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

    record Transition(boolean shouldHideKeyboard, boolean shouldFinishActivity) { }

    record Projection(
        boolean showHome,
        boolean showWeb,
        boolean showHomeHeader,
        boolean showSubHeader,
        String subTitle,
        boolean showSubClear,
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

    Page page() { return page; }
    Overlay overlay() { return overlay; }
    boolean isLibraryShowingHistory() { return libraryShowingHistory; }
    void setLibraryShowingHistory(boolean showHistory) { libraryShowingHistory = showHistory; }
    boolean isReturnToSettingsFromCredentials() { return returnToSettingsFromCredentials; }

    Transition openHome() {
        page = Page.HOME_OR_WEB;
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

    Transition onSessionInvalidated() {
        page = Page.HOME_OR_WEB;
        overlay = Overlay.NONE;
        return new Transition(true, false);
    }

    /**
     * 基于当前 UI 状态与会话状态计算所有页面/顶栏/底栏/浮层的双向投影；
     * 若网页态退出（如切页或回到首页），自动收敛已打开的 SHEET 浮层，避免视图与状态脱节。
     */
    Projection project(boolean sessionHome) {
        boolean isMain = page == Page.HOME_OR_WEB;
        boolean showHome = isMain && sessionHome;
        boolean showWeb = isMain && !sessionHome;
        boolean showLibrary = page == Page.LIBRARY;
        boolean showDiagnostics = page == Page.DIAGNOSTICS;
        boolean showSettings = page == Page.SETTINGS;
        boolean showCredentials = page == Page.CREDENTIALS;
        boolean showSubHeader = !isMain;
        boolean showSubClear = showLibrary || showDiagnostics || showCredentials;
        String subTitle = showSettings ? "浏览器设置"
            : showLibrary ? "书签与历史"
            : showDiagnostics ? "网络诊断"
            : showCredentials ? "账号密码" : "";

        if (overlay == Overlay.SHEET && !showWeb) {
            overlay = Overlay.NONE;
        }
        boolean showAddressOverlay = overlay == Overlay.ADDRESS;
        boolean showSheetOverlay = overlay == Overlay.SHEET && showWeb;
        boolean showBottomChrome = !showSettings;

        return new Projection(
            showHome,
            showWeb,
            showHome,
            showSubHeader,
            subTitle,
            showSubClear,
            showLibrary,
            showDiagnostics,
            showSettings,
            showCredentials,
            showBottomChrome,
            showWeb,
            showBottomChrome && !showWeb,
            showBottomChrome,
            showAddressOverlay,
            showSheetOverlay
        );
    }
}
