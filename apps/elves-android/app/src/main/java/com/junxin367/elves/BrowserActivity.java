package com.junxin367.elves;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.PersistableBundle;
import android.text.Editable;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.animation.Interpolator;
import android.view.animation.PathInterpolator;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.HttpAuthHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;
import java.text.SimpleDateFormat;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/** Browser chrome is native; pages receive no native bridge unless recording is explicitly enabled. */
public final class BrowserActivity extends Activity implements BrowserSession.Listener {
    private static final int MAX_CLIPBOARD_CHARS = 131_072;
    // 用户要求为内置浏览器的「更多」抽屉、搜索输入层、二级内页（书签历史/网络/设置/账号密码）及内页分段切换补充平滑过渡动效；
    // 仅使用 GPU 合成属性（alpha / translationX / translationY）避免布局重排，严格遵循系统 ValueAnimator.areAnimatorsEnabled() 降级。
    private static final Interpolator ANIM_ENTER = new PathInterpolator(0.2f, 0f, 0f, 1f);
    private static final Interpolator ANIM_EXIT = new PathInterpolator(0.35f, 0f, 1f, 1f);
    private static final long SHEET_ENTER_MS = 240L;
    private static final long SHEET_EXIT_MS = 190L;
    private static final long SHEET_BACKDROP_ENTER_MS = 200L;
    private static final long SHEET_BACKDROP_EXIT_MS = 170L;
    private static final long ADDRESS_ENTER_MS = 200L;
    private static final long ADDRESS_EXIT_MS = 160L;
    private static final long PAGE_ENTER_MS = 230L;
    private static final long PAGE_EXIT_MS = 200L;
    private static final long CHROME_FADE_MS = 180L;
    private static final long SEGMENT_SWITCH_MS = 160L;

    private enum RenderedSurface { HOME, WEB, TABS, LIBRARY, DIAGNOSTICS, SETTINGS, CREDENTIALS }

    private int background, foreground, muted, line, surface, accent;
    private int cardColor, accentTextColor, accentSoftColor, okFg, okBg, errFg, errBg, errSolid, errBoxBg, errBoxLine, neutralBg;
    private float fontSize;

    private FrameLayout rootHost;
    private LinearLayout root;
    private LinearLayout homeHeader, subHeader;
    private View subHeaderDivider;
    private TextView subHeading;
    private Button subClearButton;
    private ProgressBar progress;
    private FrameLayout content, webContainer;
    private View homePage, tabsPage, libraryPage, diagnosticsPage, settingsPage, credentialsPage;
    private TextView tabsHeadingView;
    private ScrollView tabsScroll;
    private LinearLayout tabsListBody, tabsBottomBar;
    private ImageButton tabsClearAllBtn;
    private LinearLayout errorOverlay;
    private TextView errorTitleView, errorDetailView;
    private Button errorDiagButton, errorRetryButton;

    // 起始页动态容器（仅保留 4/6 顶部占位与最近访问，首页已移除快捷前缀条与页面书签宫格）
    private View homeTopSpacer;
    private LinearLayout homeRecentSection, homeRecentCard;

    // 书签与历史聚合页
    private Button libraryBookmarksTab, libraryHistoryTab;
    private LinearLayout libraryListBody;
    private String libraryQuery = "";

    // 网络诊断页
    private LinearLayout diagnosticsCategoryBar, diagnosticsFilterBar, diagnosticsListBody;
    private String diagnosticsQuery = "";
    private String diagnosticsCategory = "all";
    private String diagnosticsFilter = "all";
    private long expandedDiagnosticId = -1L;
    private final Map<Long, Integer> diagnosticBodyPages = new HashMap<>();

    // 设置页
    private final Button[] settingsUaButtons = new Button[3];
    private Switch credentialRecordingSwitch;
    private boolean credentialSwitchSyncing;
    private TextView credentialsCountText, credentialErrorValue;

    // 账号密码页
    private LinearLayout credentialsListBody;
    private String credentialsQuery = "";
    private final Set<String> revealedCredentialIds = new HashSet<>();

    // 底部导航壳层（网页单行方案：会话/标签页 — 地址胶囊 — 首页/更多；首页 4 等分：首页/标签页/书签/更多）
    private LinearLayout bottomChrome, webBottomBar, appNavBar;
    private ImageView pillLeadIcon;
    private TextView pillAddressText;
    private ImageButton pillReloadButton;
    private LinearLayout webTabsBtn, webHomeBtn;
    private TextView webTabsCountText;
    private FrameLayout webMoreBtn;
    private LinearLayout appHomeTab, appTabsTab, appLibraryTab, appMoreTab;
    private TextView appTabsCountText;

    // 沉浸式搜索 / 地址编辑层（参考底部多行悬浮输入卡 + 底部对齐候选列表）
    private LinearLayout addressOverlay, addressSuggestionsBody;
    private ScrollView addressSuggestionsScroll;
    private EditText addressOverlayInput;
    private ImageButton addressClearBtn;

    // 底部工具抽屉 (Bottom Sheet，首页与网页态共用，原 4 宫格扩展为一行 5 个加入网络)
    private FrameLayout sheetOverlay, sheetFrame;
    private View sheetBackdrop;
    private ScrollView sheetScroll;
    private LinearLayout sheetUrlCard, sheetTilesGrid;
    private TextView sheetTitleView, sheetUrlView, sheetUaCurrentView;
    private ImageView sheetBookmarkIcon;
    private TextView sheetBookmarkLabel;
    private LinearLayout sheetBookmarkTile, sheetReloadTile, sheetNetworkTile;
    private TextView sheetNetworkBadge;
    private final Button[] sheetUaButtons = new Button[3];
    private int insetLeft, insetTop, insetRight, insetBottomSys, insetBottomIme;

    // 单一 UI 状态机与列表脏版本号跟踪（避免进度回调高频重建或状态/浮层可见性脱节）
    private final BrowserUiState uiState = new BrowserUiState();
    private boolean launchIntentApplied;
    private long lastHomeLibraryVersion = -1L;
    private long lastTabsVersion = -1L;
    private long lastActiveTabId = -1L;
    private long lastLibraryVersion = -1L;
    private boolean lastLibraryShowingHistory;
    private String lastLibraryQuery = "";
    private long lastDiagnosticsVersion = -1L;
    private long lastCredentialsVersion = -1L;
    private String lastCredentialsQuery = "";
    private String lastCredentialError = "";
    private final List<ValueAnimator> activeBodyAnimators = new ArrayList<>();
    private RenderedSurface activeSurface;
    private int activeSurfaceDepth;
    private View animatingOutPage;
    private int pageAnimToken;
    private boolean sheetVisibleState;
    private int sheetAnimToken;
    private ViewTreeObserver.OnPreDrawListener pendingSheetPreDraw;
    private boolean addressVisibleState;
    private int addressAnimToken;

    private BrowserSession session, attachedSession;
    private IBinder authority;
    private String initialUrl = "";
    private String initialThreadId = "";
    private boolean resumed, ready, acquiring;
    private final HapticFeedbackController haptics = new HapticFeedbackController();
    private android.window.OnBackInvokedCallback backCallback;
    private AlertDialog authDialog, activeDialog;
    private ValueCallback<Uri[]> fileChooser;
    private BrowserSession fileChooserSession;
    private long fileChooserGeneration;
    private int fileRequest = -1, nextFileRequest = 5300;
    private boolean fileResultReady;
    private Uri[] fileResult;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        background = getIntent().getIntExtra("background", Color.WHITE);
        foreground = getIntent().getIntExtra("foreground", Color.rgb(31, 31, 31));
        muted = getIntent().getIntExtra("muted", Color.rgb(113, 113, 113));
        line = getIntent().getIntExtra("line", Color.rgb(232, 232, 232));
        surface = getIntent().getIntExtra("surface", Color.rgb(249, 249, 249));
        accent = getIntent().getIntExtra("accent", Color.rgb(23, 23, 23));
        fontSize = Math.max(12, Math.min(24, getIntent().getFloatExtra("fontSize", 14)));
        derivePalette();
        authority = getIntent().getExtras() == null ? null
            : getIntent().getExtras().getBinder(BrowserAuthority.EXTRA);
        initialUrl = getIntent().getStringExtra("initialUrl");
        if (initialUrl == null) initialUrl = "";
        initialThreadId = getIntent().getStringExtra("threadId");
        if (initialThreadId == null) initialThreadId = "";
        diagnostic("native.browser.lifecycle", DiagnosticsPolicy.fields(
            "phase", "create", "sdk", Build.VERSION.SDK_INT));
        buildLayout();
        applySystemBars(surface);
        // 用户确认的全场景分层系统返回策略：
        // 模态弹窗禁用返回 → 搜索/更多浮层关闭 → 二级内页回宿主页 → 网页优先回退上一地址（退无可退时由首页进入回首页，否则退回会话）→ 首页退回会话。
        // API 33+ 经 OnBackInvokedCallback、API < 33 经 onBackPressed() 统一执行 handleSystemBack()。
        if (Build.VERSION.SDK_INT >= 33) {
            backCallback = this::handleSystemBack;
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback);
        }
        acquireSession();
    }

    private void derivePalette() {
        boolean dark = darkTheme();
        if (!dark && colorDistance(surface, background) < 8) {
            surface = mixRgb(background, foreground, 0.045f);
        }
        cardColor = dark ? mixRgb(background, Color.WHITE, 0.045f) : background;
        if (dark && colorDistance(cardColor, surface) < 8) {
            cardColor = mixRgb(surface, Color.WHITE, 0.07f);
        }
        accentTextColor = readableAccentText(accent, background, dark);
        accentSoftColor = accentWithAlpha(dark ? 48 : 26);
        okFg = dark ? Color.rgb(80, 210, 140) : Color.rgb(21, 128, 61);
        okBg = dark ? Color.argb(54, 35, 160, 91) : Color.rgb(212, 244, 222);
        errFg = dark ? Color.rgb(255, 133, 138) : Color.rgb(200, 30, 43);
        errBg = dark ? Color.argb(56, 216, 55, 65) : Color.rgb(254, 215, 218);
        errSolid = Color.rgb(220, 53, 69);
        errBoxBg = dark ? Color.argb(32, 216, 55, 65) : Color.rgb(255, 241, 242);
        errBoxLine = dark ? Color.argb(96, 216, 55, 65) : Color.rgb(254, 205, 211);
        neutralBg = dark ? Color.argb(56, 140, 140, 140) : Color.rgb(236, 238, 242);
    }

    private int readableAccentText(int color, int bg, boolean dark) {
        if (contrastRatio(color, bg) >= 4.5) return color;
        int target = dark ? Color.WHITE : Color.BLACK;
        for (float weight : new float[]{0.18f, 0.34f, 0.50f, 0.66f, 0.80f}) {
            int candidate = mixRgb(color, target, weight);
            if (contrastRatio(candidate, bg) >= 4.5) return candidate;
        }
        return foreground;
    }

    private static int colorDistance(int first, int second) {
        return Math.abs(Color.red(first) - Color.red(second))
            + Math.abs(Color.green(first) - Color.green(second))
            + Math.abs(Color.blue(first) - Color.blue(second));
    }

    private static double relativeLuminance(int color) {
        double r = linearChannel(Color.red(color));
        double g = linearChannel(Color.green(color));
        double b = linearChannel(Color.blue(color));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }

    private static double linearChannel(int channel) {
        double s = channel / 255.0;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    }

    private static double contrastRatio(int first, int second) {
        double l1 = relativeLuminance(first);
        double l2 = relativeLuminance(second);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    private int mixRgb(int base, int target, float weight) {
        int r = Math.round(Color.red(base) * (1f - weight) + Color.red(target) * weight);
        int g = Math.round(Color.green(base) * (1f - weight) + Color.green(target) * weight);
        int b = Math.round(Color.blue(base) * (1f - weight) + Color.blue(target) * weight);
        return Color.rgb(Math.max(0, Math.min(255, r)), Math.max(0, Math.min(255, g)), Math.max(0, Math.min(255, b)));
    }

    private void applySystemBars(int navColor) {
        applySystemBars(background, navColor);
    }

    @SuppressWarnings("deprecation")
    private void applySystemBars(int statusColor, int navColor) {
        getWindow().getDecorView().setBackgroundColor(statusColor);
        getWindow().setStatusBarColor(statusColor);
        getWindow().setNavigationBarColor(navColor);
        boolean lightStatus = isLightColor(statusColor);
        boolean lightNav = isLightColor(navColor);
        boolean appliedByInsetsController = false;
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                int value = (lightStatus ? WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS : 0)
                    | (lightNav ? WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS : 0);
                controller.setSystemBarsAppearance(value, mask);
                appliedByInsetsController = true;
            }
        }
        if (!appliedByInsetsController) {
            int flags = (lightStatus ? View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR : 0)
                | (lightNav ? View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR : 0);
            getWindow().getDecorView().setSystemUiVisibility(flags);
        }
        if (Build.VERSION.SDK_INT >= 29) getWindow().setNavigationBarContrastEnforced(false);
    }

    private boolean isLightColor(int color) {
        return Color.red(color) * 299 + Color.green(color) * 587 + Color.blue(color) * 114 > 128000;
    }

    private void acquireSession() {
        if (acquiring || isFinishing() || isDestroyed()) return;
        if (authority == null) {
            invalidated("浏览器授权已失效，请返回会话后重试");
            return;
        }
        acquiring = true;
        showErrorState("正在准备浏览器…", "正在连接电脑端网络通道", false, false);
        BrowserSession.acquire(this, authority, value -> {
            acquiring = false;
            if (isFinishing() || isDestroyed()) return;
            session = value;
            if (resumed) attachSession();
        }, message -> {
            acquiring = false;
            invalidated(message);
        });
    }

    private void buildLayout() {
        rootHost = new FrameLayout(this);
        if (Build.VERSION.SDK_INT < 35) {
            rootHost.setFitsSystemWindows(true);
        }
        rootHost.setBackgroundColor(background);
        rootHost.setFocusableInTouchMode(true);
        setContentView(rootHost);

        root = column();
        root.setBackgroundColor(background);
        rootHost.addView(root, new FrameLayout.LayoutParams(-1, -1));

        // 顶部加载进度条（网页浏览态移除 50dp 空标题栏，紧贴状态栏底部仅在加载中显示 2dp 进度条）
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setProgressTintList(ColorStateList.valueOf(accent));
        progress.setVisibility(View.GONE);
        root.addView(progress, new LinearLayout.LayoutParams(-1, dp(2)));

        homeHeader = buildHomeHeader();
        root.addView(homeHeader, new LinearLayout.LayoutParams(-1, dp(48)));

        subHeader = buildSubHeader();
        root.addView(subHeader, new LinearLayout.LayoutParams(-1, dp(48)));
        subHeaderDivider = divider();
        root.addView(subHeaderDivider, new LinearLayout.LayoutParams(-1, dp(1)));

        content = new FrameLayout(this);
        root.addView(content, new LinearLayout.LayoutParams(-1, 0, 1));

        webContainer = new FrameLayout(this);
        content.addView(webContainer, new FrameLayout.LayoutParams(-1, -1));

        homePage = buildHomePage();
        content.addView(homePage, new FrameLayout.LayoutParams(-1, -1));

        tabsPage = buildTabsPage();
        content.addView(tabsPage, new FrameLayout.LayoutParams(-1, -1));

        libraryPage = buildLibraryPage();
        content.addView(libraryPage, new FrameLayout.LayoutParams(-1, -1));

        diagnosticsPage = buildDiagnosticsPage();
        content.addView(diagnosticsPage, new FrameLayout.LayoutParams(-1, -1));

        settingsPage = buildSettingsPage();
        content.addView(settingsPage, new FrameLayout.LayoutParams(-1, -1));

        credentialsPage = buildCredentialsPage();
        content.addView(credentialsPage, new FrameLayout.LayoutParams(-1, -1));

        errorOverlay = buildErrorOverlay();
        content.addView(errorOverlay, new FrameLayout.LayoutParams(-1, -1));

        bottomChrome = buildBottomChrome();
        root.addView(bottomChrome, new LinearLayout.LayoutParams(-1, -2));

        addressOverlay = buildAddressOverlay();
        rootHost.addView(addressOverlay, new FrameLayout.LayoutParams(-1, -1));

        sheetOverlay = buildBottomSheet();
        rootHost.addView(sheetOverlay, new FrameLayout.LayoutParams(-1, -1));

        // Android 15 (API 35+) 强制 edge-to-edge，由各层分别消费系统栏与输入法安全区，
        // 让底部工具抽屉的半透明遮罩覆盖全屏、底栏底色自然延伸到系统手势栏之下。
        if (Build.VERSION.SDK_INT >= 35) {
            rootHost.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets sys = insets.getInsets(
                    WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                insetLeft = sys.left;
                insetTop = sys.top;
                insetRight = sys.right;
                insetBottomSys = sys.bottom;
                insetBottomIme = ime.bottom;
                applyWindowInsets();
                return WindowInsets.CONSUMED;
            });
            rootHost.requestApplyInsets();
        }

        rootHost.requestFocus();
        render();
    }

    private void applyWindowInsets() {
        if (Build.VERSION.SDK_INT < 35 || root == null) return;
        int bottomSafe = Math.max(insetBottomSys, insetBottomIme);
        boolean chromeHandlesNav = bottomChrome != null
            && bottomChrome.getVisibility() == View.VISIBLE
            && insetBottomIme <= insetBottomSys;
        boolean tabsBarHandlesNav = tabsPage != null
            && tabsPage.getVisibility() == View.VISIBLE
            && insetBottomIme <= insetBottomSys;
        boolean bottomHandled = chromeHandlesNav || tabsBarHandlesNav;
        root.setPadding(insetLeft, insetTop, insetRight, bottomHandled ? 0 : bottomSafe);
        if (bottomChrome != null) {
            bottomChrome.setPadding(0, 0, 0, chromeHandlesNav ? insetBottomSys : 0);
        }
        if (tabsBottomBar != null) {
            tabsBottomBar.setPadding(0, 0, 0, tabsBarHandlesNav ? insetBottomSys : 0);
        }
        if (addressOverlay != null) {
            addressOverlay.setPadding(insetLeft, insetTop, insetRight, bottomSafe);
        }
        boolean sheetAboveIme = insetBottomIme > insetBottomSys;
        if (sheetFrame != null && sheetFrame.getLayoutParams() instanceof FrameLayout.LayoutParams lp) {
            lp.topMargin = insetTop + dp(48);
            lp.leftMargin = insetLeft;
            lp.rightMargin = insetRight;
            lp.bottomMargin = sheetAboveIme ? insetBottomIme : 0;
            sheetFrame.setLayoutParams(lp);
        }
        if (sheetScroll != null) {
            sheetScroll.setPadding(dp(16), 0, dp(16), dp(20) + (sheetAboveIme ? 0 : insetBottomSys));
        }
    }

    private LinearLayout buildHomeHeader() {
        LinearLayout bar = row();
        bar.setPadding(dp(12), dp(4), dp(12), dp(4));
        bar.setBackgroundColor(background);

        LinearLayout backSessionBtn = row();
        backSessionBtn.setPadding(dp(8), dp(6), dp(12), dp(6));
        backSessionBtn.setBackground(rippleRounded(cardColor, line, 18));
        backSessionBtn.setContentDescription("返回 Elves 会话");
        ImageView backIcon = tintedIcon(R.drawable.browser_chevron_left, foreground);
        backSessionBtn.addView(backIcon, new LinearLayout.LayoutParams(dp(15), dp(15)));
        TextView backText = text("返回会话", fontSize * 0.86f, foreground);
        backText.setTypeface(null, Typeface.BOLD);
        LinearLayout.LayoutParams backTextLp = new LinearLayout.LayoutParams(-2, -2);
        backTextLp.leftMargin = dp(4);
        backSessionBtn.addView(backText, backTextLp);
        backSessionBtn.setOnClickListener(v -> {
            haptics.perform(v, "haptic-click");
            exitToMainSession();
        });
        bar.addView(backSessionBtn, new LinearLayout.LayoutParams(-2, dp(34)));

        bar.addView(new View(this), new LinearLayout.LayoutParams(0, 1, 1));

        LinearLayout tunnelPill = row();
        tunnelPill.setPadding(dp(10), dp(4), dp(10), dp(4));
        tunnelPill.setBackground(rippleRounded(surface, line, 16));
        tunnelPill.setContentDescription("请求通道：电脑端网络，点击进入浏览器设置");
        View greenDot = new View(this);
        greenDot.setBackground(rounded(okFg, Color.TRANSPARENT, 4));
        tunnelPill.addView(greenDot, new LinearLayout.LayoutParams(dp(7), dp(7)));
        TextView tunnelLabel = text("电脑端网络", fontSize * 0.80f, muted);
        LinearLayout.LayoutParams tlLp = new LinearLayout.LayoutParams(-2, -2);
        tlLp.leftMargin = dp(6);
        tunnelPill.addView(tunnelLabel, tlLp);
        tunnelPill.setOnClickListener(v -> {
            if (!ready) return;
            haptics.perform(v, "haptic-click");
            openSettingsPage();
        });
        bar.addView(tunnelPill, new LinearLayout.LayoutParams(-2, dp(30)));
        return bar;
    }

    private LinearLayout buildSubHeader() {
        LinearLayout bar = row();
        bar.setPadding(dp(8), dp(4), dp(10), dp(4));
        bar.setBackgroundColor(background);

        ImageButton backBtn = iconButton(R.drawable.browser_back, "返回上一页", this::navigateSubPageBack);
        bar.addView(backBtn, new LinearLayout.LayoutParams(dp(40), dp(40)));

        subHeading = text("浏览器", fontSize * 1.07f, foreground);
        subHeading.setTypeface(null, Typeface.BOLD);
        subHeading.setSingleLine(true);
        subHeading.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, -2, 1);
        titleLp.leftMargin = dp(4);
        bar.addView(subHeading, titleLp);

        subClearButton = textButton("清空", this::clearCurrentPage);
        subClearButton.setTextColor(errFg);
        bar.addView(subClearButton, new LinearLayout.LayoutParams(-2, dp(36)));
        return bar;
    }

    // ================= 1. 开发者起始页（首页） =================
    private View buildHomePage() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(background);

        LinearLayout body = column();
        body.setPadding(dp(18), dp(0), dp(18), dp(24));
        scroll.addView(body, new ScrollView.LayoutParams(-1, -2));

        // 用户要求：首页输入框位于 4/6（上 4 下 6）位置，去除快捷输入条与页面书签宫格，正文仅保留品牌、搜索框与最近访问。
        // 顶部占位高度随视口高度动态计算（目标使搜索框中心落在视口约 40% 处），横屏/分屏时自动收敛下限 16dp。
        homeTopSpacer = new View(this);
        body.addView(homeTopSpacer, new LinearLayout.LayoutParams(-1, dp(116)));
        scroll.addOnLayoutChangeListener((v, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) -> {
            int viewportH = bottom - top;
            if (viewportH <= 0 || homeTopSpacer == null) return;
            // Elves 标题(约 40dp) + 间距(16dp) + 搜索框半高(24dp) = 80dp；使搜索框中心对齐视口 40% 处（上 4 下 6）。
            int targetSpacer = Math.max(dp(16), Math.min(dp(190), Math.round(viewportH * 0.40f) - dp(80)));
            ViewGroup.LayoutParams lp = homeTopSpacer.getLayoutParams();
            if (lp != null && lp.height != targetSpacer) {
                lp.height = targetSpacer;
                homeTopSpacer.setLayoutParams(lp);
            }
        });

        TextView brand = text("Elves", Math.min(fontSize * 2.2f, 34), foreground);
        brand.setTypeface(null, Typeface.BOLD);
        brand.setGravity(Gravity.CENTER);
        body.addView(brand, new LinearLayout.LayoutParams(-1, -2));

        // 搜索触发胶囊（点击进入沉浸式搜索/地址编辑层）
        LinearLayout searchTrigger = row();
        searchTrigger.setPadding(dp(15), 0, dp(15), 0);
        searchTrigger.setBackground(rippleRounded(cardColor, line, 24));
        searchTrigger.setContentDescription("输入网址、端口或项目相对路径");
        searchTrigger.addView(tintedIcon(R.drawable.browser_search, muted), new LinearLayout.LayoutParams(dp(18), dp(18)));
        TextView placeholder = text("输入网址、端口或项目相对路径", fontSize, muted);
        placeholder.setSingleLine(true);
        placeholder.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams phLp = new LinearLayout.LayoutParams(0, -2, 1);
        phLp.leftMargin = dp(9);
        searchTrigger.addView(placeholder, phLp);
        searchTrigger.setOnClickListener(v -> {
            if (!ready) return;
            haptics.perform(v, "haptic-click");
            openAddressOverlay("");
        });
        LinearLayout.LayoutParams searchLp = new LinearLayout.LayoutParams(-1, dp(48));
        searchLp.topMargin = dp(16);
        body.addView(searchTrigger, searchLp);

        // 最近访问精简卡片
        homeRecentSection = column();
        LinearLayout recHead = row();
        TextView recTitle = text("最近访问", fontSize * 0.88f, muted);
        recTitle.setTypeface(null, Typeface.BOLD);
        recHead.addView(recTitle, new LinearLayout.LayoutParams(0, -2, 1));
        TextView recMore = text("全部记录 ›", fontSize * 0.84f, accentTextColor);
        recMore.setPadding(dp(6), dp(4), dp(2), dp(4));
        recMore.setOnClickListener(v -> {
            if (!ready) return;
            haptics.perform(v, "haptic-click");
            openLibraryPage(true);
        });
        recHead.addView(recMore, new LinearLayout.LayoutParams(-2, -2));
        homeRecentSection.addView(recHead, new LinearLayout.LayoutParams(-1, -2));

        homeRecentCard = column();
        homeRecentCard.setBackground(rounded(cardColor, line, 14));
        LinearLayout.LayoutParams recCardLp = new LinearLayout.LayoutParams(-1, -2);
        recCardLp.topMargin = dp(8);
        homeRecentSection.addView(homeRecentCard, recCardLp);
        LinearLayout.LayoutParams recSecLp = new LinearLayout.LayoutParams(-1, -2);
        recSecLp.topMargin = dp(26);
        body.addView(homeRecentSection, recSecLp);

        return scroll;
    }

    private void renderHomeDynamicSections() {
        if (session == null || !ready) {
            homeRecentSection.setVisibility(View.GONE);
            return;
        }
        List<BrowserPreferences.HistoryEntry> recent = session.recentHistory(4);
        homeRecentCard.removeAllViews();
        if (recent.isEmpty()) {
            homeRecentSection.setVisibility(View.GONE);
        } else {
            homeRecentSection.setVisibility(View.VISIBLE);
            for (int i = 0; i < recent.size(); i++) {
                BrowserPreferences.HistoryEntry entry = recent.get(i);
                if (i > 0) homeRecentCard.addView(divider(), new LinearLayout.LayoutParams(-1, dp(1)));
                homeRecentCard.addView(buildRecordItemView(entry.title, entry.url,
                    () -> navigateSaved(entry.url), () -> session.removeHistory(entry.url), false));
            }
        }
    }

    // ================= 1.5 多标签页管理页（不含无痕模式） =================
    // 用户要求：在首页（首页右侧）与浏览页（会话右侧）提供标签页入口，不支持无痕模式；
    // 采用大圆角堆叠预览卡片 + 底部三操作栏（返回 / 新建 / 清空）的轻量多标签管理界面。
    private View buildTabsPage() {
        LinearLayout wrap = column();
        wrap.setBackgroundColor(surface);

        FrameLayout topBar = new FrameLayout(this);
        topBar.setBackgroundColor(surface);
        tabsHeadingView = text("标签页 (1)", fontSize * 1.0f, foreground);
        tabsHeadingView.setTypeface(null, Typeface.BOLD);
        tabsHeadingView.setGravity(Gravity.CENTER);
        topBar.addView(tabsHeadingView, new FrameLayout.LayoutParams(-2, -2, Gravity.CENTER));
        wrap.addView(topBar, new LinearLayout.LayoutParams(-1, dp(44)));

        tabsScroll = new ScrollView(this);
        tabsScroll.setFillViewport(true);
        tabsScroll.setVerticalScrollBarEnabled(false);
        tabsScroll.setClipToPadding(false);
        tabsListBody = column();
        tabsListBody.setPadding(dp(18), dp(8), dp(18), dp(24));
        tabsListBody.setClipChildren(false);
        tabsListBody.setClipToPadding(false);
        tabsScroll.addView(tabsListBody, new ScrollView.LayoutParams(-1, -2));
        wrap.addView(tabsScroll, new LinearLayout.LayoutParams(-1, 0, 1));

        tabsBottomBar = column();
        tabsBottomBar.setBackgroundColor(surface);
        tabsBottomBar.addView(divider(), new LinearLayout.LayoutParams(-1, dp(1)));

        LinearLayout actionRow = row();
        actionRow.setMinimumHeight(dp(54));

        ImageButton backBtn = tabsActionButton(R.drawable.browser_back, "关闭标签页管理", () -> {
            applyUiTransition(uiState.closeTabs());
        });
        ImageButton addBtn = tabsActionButton(R.drawable.browser_plus, "新建标签页", () -> {
            if (!ready || session == null) return;
            try {
                session.createNewHomeTab();
                uiState.markWebEnteredFromHome(false);
                applyUiTransition(uiState.closeTabs());
            } catch (IllegalStateException full) {
                Toast.makeText(this, full.getMessage(), Toast.LENGTH_SHORT).show();
            }
        });
        tabsClearAllBtn = tabsActionButton(R.drawable.browser_trash, "关闭全部标签页", () -> {
            if (!ready || session == null) return;
            confirmCloseAllTabs();
        });

        actionRow.addView(backBtn, new LinearLayout.LayoutParams(0, dp(54), 1));
        actionRow.addView(addBtn, new LinearLayout.LayoutParams(0, dp(54), 1));
        actionRow.addView(tabsClearAllBtn, new LinearLayout.LayoutParams(0, dp(54), 1));
        tabsBottomBar.addView(actionRow, new LinearLayout.LayoutParams(-1, dp(54)));
        wrap.addView(tabsBottomBar, new LinearLayout.LayoutParams(-1, -2));

        return wrap;
    }

    private ImageButton tabsActionButton(int iconRes, String desc, Runnable action) {
        ImageButton btn = new ImageButton(this);
        btn.setImageResource(iconRes);
        btn.setImageTintList(ColorStateList.valueOf(foreground));
        btn.setContentDescription(desc);
        btn.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        btn.setPadding(dp(16), dp(15), dp(16), dp(15));
        btn.setBackground(ripple());
        btn.setOnClickListener(v -> {
            if (!v.isEnabled()) return;
            haptics.perform(v, "haptic-click");
            action.run();
        });
        return btn;
    }

    private void renderTabsPage() {
        if (session == null || tabsListBody == null) return;
        List<BrowserSession.TabSnapshot> snapshots = session.tabSnapshots();
        lastTabsVersion = session.tabsVersion();
        lastActiveTabId = session.activeTabId();

        int count = snapshots.size();
        if (tabsHeadingView != null) {
            tabsHeadingView.setText("标签页 (" + count + ")");
        }
        boolean canClearAll = count > 1 || (count == 1 && !snapshots.get(0).home);
        if (tabsClearAllBtn != null) {
            tabsClearAllBtn.setEnabled(ready && canClearAll);
            tabsClearAllBtn.setAlpha(ready && canClearAll ? 1f : 0.32f);
        }

        tabsListBody.removeAllViews();
        View activeCardView = null;
        for (int i = 0; i < count; i++) {
            BrowserSession.TabSnapshot tab = snapshots.get(i);
            View card = buildTabPreviewCard(tab, count);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, dp(296));
            // 参照堆叠卡片样式：多标签时后续卡片轻微上叠 58dp，既呈现层次感又保留每张卡片超过 230dp 的可点区域。
            if (i > 0) lp.topMargin = -dp(58);
            tabsListBody.addView(card, lp);
            if (tab.active) activeCardView = card;
        }
        if (activeCardView != null && tabsScroll != null) {
            final View targetCard = activeCardView;
            tabsScroll.post(() -> {
                if (tabsScroll == null || targetCard.getParent() != tabsListBody) return;
                int cardTop = targetCard.getTop();
                int cardBottom = targetCard.getBottom();
                int scrollY = tabsScroll.getScrollY();
                int viewH = tabsScroll.getHeight();
                if (viewH <= 0) return;
                if (cardBottom > scrollY + viewH) {
                    tabsScroll.smoothScrollTo(0, Math.max(0, cardBottom - viewH + dp(16)));
                } else if (cardTop < scrollY) {
                    tabsScroll.smoothScrollTo(0, Math.max(0, cardTop - dp(8)));
                }
            });
        }
    }

    private View buildTabPreviewCard(BrowserSession.TabSnapshot tab, int totalCount) {
        LinearLayout card = column();
        int borderColor = tab.active ? accent : line;
        float strokeWidth = tab.active ? 1.6f : 1f;
        card.setBackground(roundedStroke(cardColor, borderColor, 20, strokeWidth));
        card.setClipToOutline(true);
        card.setElevation(dp(darkTheme() ? 4 : 6));
        card.setClickable(true);
        card.setFocusable(true);
        card.setOnClickListener(v -> {
            if (!ready || session == null) return;
            haptics.perform(v, "haptic-click");
            if (!tab.active) {
                session.switchToTab(tab.id);
            }
            uiState.markWebEnteredFromHome(session.isWebEnteredFromHome());
            applyUiTransition(uiState.closeTabs());
        });

        LinearLayout header = row();
        header.setPadding(dp(14), dp(6), dp(8), dp(6));
        header.setBackgroundColor(cardColor);

        boolean localFile = !tab.home && !workspaceDisplay(tab.url).isEmpty();
        int iconRes = tab.home ? R.drawable.browser_home
            : localFile ? R.drawable.browser_file : R.drawable.browser_network;
        int iconTint = tab.home ? foreground
            : tab.failed ? errFg
            : localFile ? accentTextColor : okFg;
        header.addView(tintedIcon(iconRes, iconTint), new LinearLayout.LayoutParams(dp(18), dp(18)));

        String cardTitle = tab.home ? "主页"
            : !tab.title.isEmpty() ? tab.title : displayAddress(tab.url);
        TextView titleView = text(cardTitle, fontSize * 0.94f, foreground);
        titleView.setTypeface(null, Typeface.BOLD);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, -2, 1);
        titleLp.leftMargin = dp(8);
        titleLp.rightMargin = dp(4);
        header.addView(titleView, titleLp);

        ImageButton closeBtn = pillSmallIconButton(R.drawable.browser_delete, "关闭标签页", () -> {
            if (!ready || session == null) return;
            if (totalCount <= 1) {
                if (!tab.home) session.closeTab(tab.id);
                uiState.markWebEnteredFromHome(false);
                applyUiTransition(uiState.closeTabs());
            } else {
                session.closeTab(tab.id);
                uiState.markWebEnteredFromHome(session.isWebEnteredFromHome());
            }
        });
        closeBtn.setImageTintList(ColorStateList.valueOf(foreground));
        header.addView(closeBtn, new LinearLayout.LayoutParams(dp(34), dp(34)));
        card.addView(header, new LinearLayout.LayoutParams(-1, dp(46)));

        View sep = divider();
        card.addView(sep, new LinearLayout.LayoutParams(-1, dp(1)));

        FrameLayout previewBox = new FrameLayout(this);
        previewBox.setBackgroundColor(background);
        if (tab.home) {
            LinearLayout miniHome = column();
            miniHome.setGravity(Gravity.CENTER);
            miniHome.setPadding(dp(24), dp(16), dp(24), dp(24));

            TextView brand = text("Elves", Math.min(fontSize * 1.65f, 26f), foreground);
            brand.setTypeface(null, Typeface.BOLD);
            brand.setGravity(Gravity.CENTER);
            miniHome.addView(brand, new LinearLayout.LayoutParams(-2, -2));

            LinearLayout fakeSearch = row();
            fakeSearch.setPadding(dp(12), dp(8), dp(12), dp(8));
            fakeSearch.setBackground(rounded(surface, line, 16));
            fakeSearch.addView(tintedIcon(R.drawable.browser_search, muted), new LinearLayout.LayoutParams(dp(14), dp(14)));
            TextView fakeHint = text("输入网址、端口或项目相对路径", fontSize * 0.78f, muted);
            fakeHint.setSingleLine(true);
            fakeHint.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams fhLp = new LinearLayout.LayoutParams(0, -2, 1);
            fhLp.leftMargin = dp(6);
            fakeSearch.addView(fakeHint, fhLp);
            LinearLayout.LayoutParams fsLp = new LinearLayout.LayoutParams(-1, dp(36));
            fsLp.topMargin = dp(14);
            miniHome.addView(fakeSearch, fsLp);

            previewBox.addView(miniHome, new FrameLayout.LayoutParams(-1, -1));
        } else if (tab.thumbnail != null && !tab.thumbnail.isRecycled()) {
            ImageView thumbView = new ImageView(this);
            thumbView.setScaleType(ImageView.ScaleType.MATRIX);
            thumbView.setImageBitmap(tab.thumbnail);
            thumbView.addOnLayoutChangeListener((v, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) -> {
                int vw = right - left;
                if (vw <= 0 || tab.thumbnail.isRecycled()) return;
                int bw = tab.thumbnail.getWidth();
                if (bw <= 0) return;
                float scale = (float) vw / (float) bw;
                Matrix matrix = new Matrix();
                matrix.setScale(scale, scale);
                thumbView.setImageMatrix(matrix);
            });
            previewBox.addView(thumbView, new FrameLayout.LayoutParams(-1, -1));
        } else {
            LinearLayout placeholder = column();
            placeholder.setGravity(Gravity.CENTER);
            placeholder.setPadding(dp(24), dp(16), dp(24), dp(16));
            placeholder.addView(tintedIcon(tab.failed ? R.drawable.browser_alert : iconRes,
                tab.failed ? errFg : muted), new LinearLayout.LayoutParams(dp(28), dp(28)));
            TextView hostView = text(displayAddress(tab.url), fontSize * 0.90f, foreground);
            hostView.setTypeface(null, Typeface.BOLD);
            hostView.setGravity(Gravity.CENTER);
            hostView.setMaxLines(2);
            hostView.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams hvLp = new LinearLayout.LayoutParams(-1, -2);
            hvLp.topMargin = dp(10);
            placeholder.addView(hostView, hvLp);
            String stateText = tab.failed ? "页面加载失败，点击切换重试"
                : tab.progress < 100 ? "正在加载（" + tab.progress + "%）…" : tab.url;
            TextView subView = text(stateText, fontSize * 0.76f, muted);
            subView.setGravity(Gravity.CENTER);
            subView.setSingleLine(true);
            subView.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams svLp = new LinearLayout.LayoutParams(-1, -2);
            svLp.topMargin = dp(4);
            placeholder.addView(subView, svLp);
            previewBox.addView(placeholder, new FrameLayout.LayoutParams(-1, -1));
        }
        card.addView(previewBox, new LinearLayout.LayoutParams(-1, 0, 1));
        return card;
    }

    // ================= 2. 书签与历史双标签聚合页 =================
    private View buildLibraryPage() {
        LinearLayout wrap = column();
        wrap.setBackgroundColor(background);

        LinearLayout fixedTop = column();
        fixedTop.setPadding(dp(16), dp(12), dp(16), dp(8));

        LinearLayout seg = row();
        seg.setPadding(dp(3), dp(3), dp(3), dp(3));
        seg.setBackground(rounded(surface, line, 10));
        libraryBookmarksTab = segButton("书签", () -> {
            boolean changed = uiState.isLibraryShowingHistory();
            uiState.setLibraryShowingHistory(false);
            renderLibraryList();
            if (changed) animateDirectionalReveal(libraryListBody, -1);
        });
        libraryHistoryTab = segButton("历史", () -> {
            boolean changed = !uiState.isLibraryShowingHistory();
            uiState.setLibraryShowingHistory(true);
            renderLibraryList();
            if (changed) animateDirectionalReveal(libraryListBody, 1);
        });
        seg.addView(libraryBookmarksTab, new LinearLayout.LayoutParams(0, -2, 1));
        seg.addView(libraryHistoryTab, new LinearLayout.LayoutParams(0, -2, 1));
        fixedTop.addView(seg, new LinearLayout.LayoutParams(-1, -2));

        createSearchField(fixedTop, "搜索标题或网址…", query -> {
            libraryQuery = query;
            renderLibraryList();
        });
        wrap.addView(fixedTop, new LinearLayout.LayoutParams(-1, -2));

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        libraryListBody = column();
        libraryListBody.setPadding(dp(16), dp(4), dp(16), dp(24));
        scroll.addView(libraryListBody, new ScrollView.LayoutParams(-1, -2));
        wrap.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        return wrap;
    }

    private void renderLibraryList() {
        if (session == null || libraryListBody == null) return;
        boolean showHistory = uiState.isLibraryShowingHistory();
        lastLibraryVersion = session.libraryVersion();
        lastLibraryShowingHistory = showHistory;
        lastLibraryQuery = libraryQuery;
        List<BrowserPreferences.BookmarkEntry> bookmarks = session.bookmarks();
        List<BrowserPreferences.HistoryEntry> history = session.history();

        libraryBookmarksTab.setText("书签 (" + bookmarks.size() + ")");
        libraryHistoryTab.setText("历史 (" + history.size() + ")");
        styleSegButton(libraryBookmarksTab, !showHistory);
        styleSegButton(libraryHistoryTab, showHistory);

        libraryListBody.removeAllViews();
        String q = libraryQuery.trim().toLowerCase(Locale.ROOT);
        if (!showHistory) {
            List<BrowserPreferences.BookmarkEntry> filtered = new ArrayList<>();
            for (BrowserPreferences.BookmarkEntry e : bookmarks) {
                if (q.isEmpty() || matchesQuery(e.title, e.url, q)) filtered.add(e);
            }
            if (filtered.isEmpty()) {
                libraryListBody.addView(emptyState(q.isEmpty() ? "还没有收藏网页" : "没有匹配的书签"));
                return;
            }
            LinearLayout card = column();
            card.setBackground(rounded(cardColor, line, 12));
            for (int i = 0; i < filtered.size(); i++) {
                BrowserPreferences.BookmarkEntry entry = filtered.get(i);
                if (i > 0) card.addView(divider(), new LinearLayout.LayoutParams(-1, dp(1)));
                card.addView(buildRecordItemView(entry.title, entry.url,
                    () -> navigateSaved(entry.url), () -> session.removeBookmark(entry.url), true));
            }
            libraryListBody.addView(card, new LinearLayout.LayoutParams(-1, -2));
        } else {
            List<BrowserPreferences.HistoryEntry> filtered = new ArrayList<>();
            for (BrowserPreferences.HistoryEntry e : history) {
                if (q.isEmpty() || matchesQuery(e.title, e.url, q)) filtered.add(e);
            }
            if (filtered.isEmpty()) {
                libraryListBody.addView(emptyState(q.isEmpty() ? "还没有访问记录" : "没有匹配的访问记录"));
                return;
            }
            LocalDate today = LocalDate.now(), currentDate = null;
            DateTimeFormatter formatter = DateTimeFormatter.ofPattern("yyyy年M月d日", Locale.getDefault());
            LinearLayout currentCard = null;
            int indexInCard = 0;
            for (BrowserPreferences.HistoryEntry entry : filtered) {
                LocalDate visited = Instant.ofEpochMilli(entry.visitedAtMs)
                    .atZone(ZoneId.systemDefault()).toLocalDate();
                if (!visited.equals(currentDate)) {
                    currentDate = visited;
                    String title = visited.equals(today) ? "今天"
                        : visited.equals(today.minusDays(1)) ? "昨天" : visited.format(formatter);
                    TextView heading = text(title, fontSize * 0.82f, muted);
                    heading.setTypeface(null, Typeface.BOLD);
                    heading.setPadding(dp(4), currentCard == null ? dp(4) : dp(14), dp(4), dp(6));
                    libraryListBody.addView(heading);
                    currentCard = column();
                    currentCard.setBackground(rounded(cardColor, line, 12));
                    libraryListBody.addView(currentCard, new LinearLayout.LayoutParams(-1, -2));
                    indexInCard = 0;
                }
                if (indexInCard > 0) currentCard.addView(divider(), new LinearLayout.LayoutParams(-1, dp(1)));
                currentCard.addView(buildRecordItemView(entry.title, entry.url,
                    () -> navigateSaved(entry.url), () -> session.removeHistory(entry.url), true));
                indexInCard++;
            }
        }
    }

    private boolean matchesQuery(String title, String url, String q) {
        return (title != null && title.toLowerCase(Locale.ROOT).contains(q))
            || (url != null && url.toLowerCase(Locale.ROOT).contains(q));
    }

    // ================= 3. 双行宽路径网络诊断页 =================
    private View buildDiagnosticsPage() {
        LinearLayout wrap = column();
        wrap.setBackgroundColor(background);

        LinearLayout fixedTop = column();
        fixedTop.setPadding(dp(16), dp(10), dp(16), dp(6));

        createSearchField(fixedTop, "筛选接口路径、URL 或状态码…", query -> {
            diagnosticsQuery = query;
            renderDiagnosticsPage();
        });

        diagnosticsCategoryBar = row();
        diagnosticsCategoryBar.setPadding(dp(3), dp(3), dp(3), dp(3));
        diagnosticsCategoryBar.setBackground(rounded(surface, line, 9));
        LinearLayout.LayoutParams catLp = new LinearLayout.LayoutParams(-1, -2);
        catLp.topMargin = dp(8);
        fixedTop.addView(diagnosticsCategoryBar, catLp);

        HorizontalScrollView filterScroll = new HorizontalScrollView(this);
        filterScroll.setHorizontalScrollBarEnabled(false);
        diagnosticsFilterBar = row();
        filterScroll.addView(diagnosticsFilterBar, new HorizontalScrollView.LayoutParams(-2, -2));
        LinearLayout.LayoutParams flLp = new LinearLayout.LayoutParams(-1, -2);
        flLp.topMargin = dp(8);
        fixedTop.addView(filterScroll, flLp);

        wrap.addView(fixedTop, new LinearLayout.LayoutParams(-1, -2));

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        diagnosticsListBody = column();
        diagnosticsListBody.setPadding(dp(16), dp(4), dp(16), dp(24));
        scroll.addView(diagnosticsListBody, new ScrollView.LayoutParams(-1, -2));
        wrap.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        return wrap;
    }

    private void renderDiagnosticsPage() {
        if (session == null || diagnosticsListBody == null) return;
        cancelBodyAnimators();
        lastDiagnosticsVersion = session.diagnosticsVersion();
        List<BrowserSession.DiagnosticEvent> allEvents = new ArrayList<>();
        for (BrowserSession.DiagnosticEvent event : session.diagnosticEvents()) {
            if ("request".equals(event.phase) && !"resource-cancelled".equals(event.status))
                allEvents.add(event);
        }
        int requestCount = 0, responseCount = 0, errorCount = 0;
        for (BrowserSession.DiagnosticEvent event : allEvents) {
            if (event.failure) errorCount++;
            else if (event.response) responseCount++;
            else requestCount++;
        }

        diagnosticsCategoryBar.removeAllViews();
        addDiagnosticsChip(diagnosticsCategoryBar, "全部 " + allEvents.size(), "all", false);
        addDiagnosticsChip(diagnosticsCategoryBar, "响应 " + responseCount, "response", false);
        addDiagnosticsChip(diagnosticsCategoryBar, (errorCount > 0 ? "● " : "") + "错误 " + errorCount, "error", errorCount > 0);
        addDiagnosticsChip(diagnosticsCategoryBar, "请求 " + requestCount, "request", false);

        diagnosticsFilterBar.removeAllViews();
        addDiagnosticsFilterChip(diagnosticsFilterBar, "全部", "all");
        addDiagnosticsFilterChip(diagnosticsFilterBar, "Fetch/XHR", "xhr");
        addDiagnosticsFilterChip(diagnosticsFilterBar, "JS", "js");
        addDiagnosticsFilterChip(diagnosticsFilterBar, "CSS", "css");
        addDiagnosticsFilterChip(diagnosticsFilterBar, "媒体", "media");

        diagnosticsListBody.removeAllViews();
        List<BrowserSession.DiagnosticEvent> events = new ArrayList<>();
        long maxDuration = 1L;
        String q = diagnosticsQuery.trim().toLowerCase(Locale.ROOT);
        for (BrowserSession.DiagnosticEvent event : allEvents) {
            if (!diagnosticsMatches(event, q)) continue;
            events.add(event);
            maxDuration = Math.max(maxDuration, event.durationMs);
        }
        // 筛选或搜索后若原展开条目已不在当前列表中，立即解除展开态，避免后台新事件刷新被永久冻结。
        if (expandedDiagnosticId != -1L) {
            boolean stillVisible = false;
            for (BrowserSession.DiagnosticEvent event : events) {
                if (event.id == expandedDiagnosticId) {
                    stillVisible = true;
                    break;
                }
            }
            if (!stillVisible) expandedDiagnosticId = -1L;
        }
        if (events.isEmpty()) {
            diagnosticsListBody.addView(emptyState(
                allEvents.isEmpty() ? "暂无网页请求" : "当前筛选没有记录"));
            return;
        }
        for (int i = events.size() - 1; i >= 0; i--) {
            addDiagnosticsCard(events.get(i), maxDuration);
        }
    }

    private void addDiagnosticsChip(LinearLayout container, String label, String category, boolean highlightError) {
        boolean selected = diagnosticsCategory.equals(category);
        Button chip = textButton(label, () -> {
            boolean changed = !diagnosticsCategory.equals(category);
            diagnosticsCategory = category;
            renderDiagnosticsPage();
            if (changed) animateSubtleFadeIn(diagnosticsListBody, SEGMENT_SWITCH_MS);
        });
        chip.setTextSize(fontSize * 0.78f);
        chip.setTextColor(selected ? onAccent() : highlightError ? errFg : muted);
        chip.setTypeface(null, Typeface.BOLD);
        chip.setSingleLine(true);
        chip.setEllipsize(TextUtils.TruncateAt.END);
        chip.setGravity(Gravity.CENTER);
        chip.setMinHeight(0);
        chip.setMinimumHeight(dp(30));
        chip.setPadding(dp(4), dp(4), dp(4), dp(4));
        chip.setBackground(rounded(selected ? accent : Color.TRANSPARENT, Color.TRANSPARENT, 7));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(0, -2, 1);
        params.leftMargin = dp(1);
        params.rightMargin = dp(1);
        container.addView(chip, params);
    }

    private void addDiagnosticsFilterChip(LinearLayout container, String label, String filter) {
        boolean selected = diagnosticsFilter.equals(filter);
        Button chip = textButton(label, () -> {
            diagnosticsFilter = filter;
            renderDiagnosticsPage();
        });
        chip.setTextSize(fontSize * 0.78f);
        chip.setTextColor(selected ? accentTextColor : muted);
        chip.setSingleLine(true);
        chip.setGravity(Gravity.CENTER);
        chip.setMinHeight(0);
        chip.setMinimumHeight(dp(28));
        chip.setMinimumWidth(0);
        chip.setPadding(dp(10), dp(4), dp(10), dp(4));
        chip.setBackground(rounded(selected ? accentSoftColor : Color.TRANSPARENT,
            selected ? accent : line, 7));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-2, -2);
        params.rightMargin = dp(6);
        container.addView(chip, params);
    }

    private boolean diagnosticsMatches(BrowserSession.DiagnosticEvent event, String q) {
        if ("error".equals(diagnosticsCategory) && !event.failure) return false;
        if ("request".equals(diagnosticsCategory) && (event.response || event.failure)) return false;
        if ("response".equals(diagnosticsCategory) && (!event.response || event.failure)) return false;
        String type = event.resourceType == null ? "" : event.resourceType.toLowerCase(Locale.ROOT);
        if ("xhr".equals(diagnosticsFilter) && !supportsDiagnosticBodies(event)) return false;
        if ("css".equals(diagnosticsFilter)
            && !("css".equals(type) || "stylesheet".equals(type) || "stylesheets".equals(type))) return false;
        if ("js".equals(diagnosticsFilter)
            && !("script".equals(type) || "javascript".equals(type) || "js".equals(type))) return false;
        if ("media".equals(diagnosticsFilter)
            && !("image".equals(type) || "img".equals(type) || "media".equals(type)
                || "audio".equals(type) || "video".equals(type) || "font".equals(type))) return false;
        if (!q.isEmpty()) {
            String url = event.url == null ? "" : event.url.toLowerCase(Locale.ROOT);
            String method = event.method == null ? "" : event.method.toLowerCase(Locale.ROOT);
            String status = diagnosticStatus(event).toLowerCase(Locale.ROOT);
            return url.contains(q) || method.contains(q) || status.contains(q);
        }
        return true;
    }

    private void addDiagnosticsCard(BrowserSession.DiagnosticEvent event, long maxDuration) {
        LinearLayout card = column();
        card.setPadding(dp(12), dp(10), dp(12), dp(10));
        card.setBackground(rounded(cardColor, line, 12));
        card.setOnClickListener(v -> {
            haptics.perform(v, "haptic-click");
            expandedDiagnosticId = expandedDiagnosticId == event.id ? -1L : event.id;
            renderDiagnosticsPage();
        });

        // 第一行：全宽展示方法徽标 + 接口路径 + 折叠箭头（解决旧版单行 6 列把 URL 挤成 90dp 的痛点）
        LinearLayout row1 = row();
        String methodName = event.method == null || event.method.isEmpty() ? "GET" : event.method;
        TextView method = text(methodName, fontSize * 0.72f, event.failure ? Color.WHITE : onAccent());
        method.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        method.setSingleLine(true);
        method.setGravity(Gravity.CENTER);
        method.setMinimumHeight(dp(22));
        method.setPadding(dp(6), dp(2), dp(6), dp(2));
        method.setBackground(rounded(event.failure ? errSolid : accent, Color.TRANSPARENT, 5));
        row1.addView(method, new LinearLayout.LayoutParams(-2, -2));

        TextView pathView = text(urlPathDisplay(event.url), fontSize * 0.85f, foreground);
        pathView.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        pathView.setSingleLine(true);
        pathView.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams pathLp = new LinearLayout.LayoutParams(0, -2, 1);
        pathLp.leftMargin = dp(8);
        row1.addView(pathView, pathLp);

        ImageView arrow = tintedIcon(R.drawable.ic_chevron_down, muted);
        arrow.setRotation(expandedDiagnosticId == event.id ? 180f : 0f);
        arrow.setContentDescription(expandedDiagnosticId == event.id ? "收起请求详情" : "展开请求详情");
        row1.addView(arrow, new LinearLayout.LayoutParams(dp(20), dp(20)));
        card.addView(row1, new LinearLayout.LayoutParams(-1, -2));

        // 第二行：状态胶囊 + 类型 + Host + 耗时 + 体积
        LinearLayout row2 = row();
        TextView status = text(diagnosticStatus(event), fontSize * 0.72f, diagnosticStatusColor(event, true));
        status.setTypeface(null, Typeface.BOLD);
        status.setSingleLine(true);
        status.setGravity(Gravity.CENTER);
        status.setMinimumHeight(dp(20));
        status.setPadding(dp(7), dp(2), dp(7), dp(2));
        status.setBackground(rounded(diagnosticStatusColor(event, false), Color.TRANSPARENT, 10));
        row2.addView(status, new LinearLayout.LayoutParams(-2, -2));

        TextView typeView = text(resourceTypeLabel(event.resourceType), fontSize * 0.74f, muted);
        LinearLayout.LayoutParams typeLp = new LinearLayout.LayoutParams(-2, -2);
        typeLp.leftMargin = dp(7);
        row2.addView(typeView, typeLp);

        TextView hostView = text(hostDisplay(event.url), fontSize * 0.74f, muted);
        hostView.setSingleLine(true);
        hostView.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams hostLp = new LinearLayout.LayoutParams(0, -2, 1);
        hostLp.leftMargin = dp(7);
        row2.addView(hostView, hostLp);

        TextView durView = text(durationLabel(event.durationMs), fontSize * 0.72f, muted);
        durView.setTypeface(Typeface.MONOSPACE);
        LinearLayout.LayoutParams durLp = new LinearLayout.LayoutParams(-2, -2);
        durLp.leftMargin = dp(6);
        row2.addView(durView, durLp);

        TextView sizeView = text(sizeLabel(event.sizeBytes), fontSize * 0.72f, muted);
        sizeView.setTypeface(Typeface.MONOSPACE);
        LinearLayout.LayoutParams sizeLp = new LinearLayout.LayoutParams(-2, -2);
        sizeLp.leftMargin = dp(6);
        row2.addView(sizeView, sizeLp);

        LinearLayout.LayoutParams r2Lp = new LinearLayout.LayoutParams(-1, -2);
        r2Lp.topMargin = dp(7);
        card.addView(row2, r2Lp);

        // 第三行：3dp 耗时占比条
        LinearLayout bar = row();
        bar.setBackground(rounded(line, Color.TRANSPARENT, 2));
        float ratio = event.durationMs <= 0 ? 0.08f
            : Math.max(0.08f, Math.min(1f, event.durationMs / (float) Math.max(1L, maxDuration)));
        View barFill = new View(this);
        barFill.setBackground(rounded(diagnosticBarColor(event), Color.TRANSPARENT, 2));
        bar.addView(barFill, new LinearLayout.LayoutParams(0, dp(3), ratio));
        bar.addView(new View(this), new LinearLayout.LayoutParams(0, dp(3), 1f - ratio));
        LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(-1, dp(3));
        barLp.topMargin = dp(7);
        card.addView(bar, barLp);

        if (expandedDiagnosticId == event.id) {
            LinearLayout details = column();
            details.setPadding(dp(10), dp(10), dp(10), dp(10));
            details.setBackground(rounded(event.failure ? errBoxBg : surface,
                event.failure ? errBoxLine : line, 9));
            details.setOnClickListener(ignored -> { /* 防止点击详情区误收起卡片 */ });

            LinearLayout detailHead = row();
            TextView title = text(event.failure
                ? "!  " + (event.detail.isEmpty() ? "请求失败" : event.detail) : "请求详情",
                fontSize * 0.84f, event.failure ? errFg : foreground);
            title.setTypeface(null, Typeface.BOLD);
            detailHead.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
            TextView timeView = text(new SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(event.timeMs),
                fontSize * 0.72f, muted);
            detailHead.addView(timeView, new LinearLayout.LayoutParams(-2, -2));
            details.addView(detailHead, new LinearLayout.LayoutParams(-1, -2));

            // 快捷复制条：复制 URL / 复制 cURL / 复制报文（窄屏或大字号横向滚动防裁切）
            HorizontalScrollView copyScroll = new HorizontalScrollView(this);
            copyScroll.setHorizontalScrollBarEnabled(false);
            LinearLayout copyBar = row();
            copyBar.addView(miniActionButton(R.drawable.browser_copy, "复制 URL",
                () -> copyToClipboard("请求 URL", event.url, false, "已复制请求 URL")));
            LinearLayout.LayoutParams curlLp = new LinearLayout.LayoutParams(-2, -2);
            curlLp.leftMargin = dp(6);
            copyBar.addView(miniActionButton(R.drawable.browser_copy, "复制 cURL",
                () -> copyToClipboard("cURL 命令",
                    BrowserAddressHelper.buildCurlCommand(event.method, event.url, event.requestBody),
                    false, "已复制 cURL 命令")), curlLp);
            if (supportsDiagnosticBodies(event)) {
                LinearLayout.LayoutParams bodyCopyLp = new LinearLayout.LayoutParams(-2, -2);
                bodyCopyLp.leftMargin = dp(6);
                copyBar.addView(miniActionButton(R.drawable.browser_copy, "复制报文", () -> {
                    boolean showResp = diagnosticBodyPages.getOrDefault(event.id, 1) == 1;
                    String contentText = showResp ? event.responseBody : event.requestBody;
                    if (contentText == null || contentText.isEmpty()) {
                        Toast.makeText(this, showResp ? "暂无接收数据" : "暂无请求数据", Toast.LENGTH_SHORT).show();
                    } else {
                        copyToClipboard("请求报文", formatDiagnosticBody(contentText, showResp ? event.responseMime : ""),
                            false, "已复制当前报文");
                    }
                }), bodyCopyLp);
            }
            copyScroll.addView(copyBar, new HorizontalScrollView.LayoutParams(-2, -2));
            LinearLayout.LayoutParams cbLp = new LinearLayout.LayoutParams(-1, -2);
            cbLp.topMargin = dp(8);
            cbLp.bottomMargin = dp(6);
            details.addView(copyScroll, cbLp);

            addDiagnosticDetail(details, "完整 URL", event.url);
            addDiagnosticDetail(details, "请求方法", methodName);
            addDiagnosticDetail(details, "资源类型", resourceTypeLabel(event.resourceType));
            addDiagnosticDetail(details, "状态", diagnosticStatus(event));
            if (event.failure) addDiagnosticDetail(details, "错误类型", event.status.isEmpty() ? "network" : event.status);
            addDiagnosticDetail(details, "发生时间",
                new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.getDefault()).format(event.timeMs));
            if (event.failure) addDiagnosticDetail(details, "重试建议", "检查电脑端上游服务或端口监听后重试");
            if (!event.headers.isEmpty()) addDiagnosticDetail(details, "请求头", event.headers);
            if (supportsDiagnosticBodies(event)) addDiagnosticBodyPager(details, event);

            LinearLayout.LayoutParams dLp = new LinearLayout.LayoutParams(-1, -2);
            dLp.topMargin = dp(8);
            card.addView(details, dLp);
        }

        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, -2);
        layout.topMargin = dp(8);
        diagnosticsListBody.addView(card, layout);
    }

    private void addDiagnosticDetail(LinearLayout container, String label, String value) {
        LinearLayout lineRow = row();
        lineRow.setGravity(Gravity.TOP);
        lineRow.addView(text(label, fontSize * 0.74f, muted), new LinearLayout.LayoutParams(dp(68), -2));
        TextView contentView = text(value == null ? "" : value, fontSize * 0.74f, foreground);
        contentView.setTextIsSelectable(true);
        lineRow.addView(contentView, new LinearLayout.LayoutParams(0, -2, 1));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.topMargin = dp(3);
        container.addView(lineRow, lp);
    }

    private void addDiagnosticBodyPager(LinearLayout container, BrowserSession.DiagnosticEvent event) {
        HorizontalScrollView requestPage = diagnosticBodyPage(event.requestBody, "", "暂无请求数据");
        HorizontalScrollView responsePage = diagnosticBodyPage(event.responseBody, event.responseMime, "暂无接收数据");
        LinearLayout body = column();
        body.addView(requestPage, new LinearLayout.LayoutParams(-1, -2));
        body.addView(responsePage, new LinearLayout.LayoutParams(-1, -2));

        TextView requestLabel = diagnosticBodyLabel("请求数据");
        TextView responseLabel = diagnosticBodyLabel("接收数据");
        View requestIndicator = new View(this), responseIndicator = new View(this);
        LinearLayout requestTab = diagnosticBodyTab(requestLabel, requestIndicator, () ->
            selectDiagnosticBody(body, requestPage, responsePage, requestLabel, responseLabel,
                requestIndicator, responseIndicator, event.id, false, true));
        LinearLayout responseTab = diagnosticBodyTab(responseLabel, responseIndicator, () ->
            selectDiagnosticBody(body, requestPage, responsePage, requestLabel, responseLabel,
                requestIndicator, responseIndicator, event.id, true, true));
        LinearLayout tabs = row();
        tabs.addView(requestTab);
        LinearLayout.LayoutParams rTabLp = new LinearLayout.LayoutParams(-2, -2);
        rTabLp.leftMargin = dp(16);
        tabs.addView(responseTab, rTabLp);
        LinearLayout.LayoutParams tabsLp = new LinearLayout.LayoutParams(-1, -2);
        tabsLp.topMargin = dp(6);
        container.addView(tabs, tabsLp);
        LinearLayout.LayoutParams bodyLp = new LinearLayout.LayoutParams(-1, -2);
        bodyLp.topMargin = dp(4);
        container.addView(body, bodyLp);
        selectDiagnosticBody(body, requestPage, responsePage, requestLabel, responseLabel,
            requestIndicator, responseIndicator, event.id, diagnosticBodyPages.getOrDefault(event.id, 1) == 1, false);
    }

    private void selectDiagnosticBody(LinearLayout body, HorizontalScrollView requestPage,
        HorizontalScrollView responsePage, TextView requestLabel, TextView responseLabel,
        View requestIndicator, View responseIndicator, long eventId, boolean response, boolean animate) {
        diagnosticBodyPages.put(eventId, response ? 1 : 0);
        requestLabel.setTextColor(response ? muted : accentTextColor);
        responseLabel.setTextColor(response ? accentTextColor : muted);
        requestIndicator.setBackgroundColor(response ? Color.TRANSPARENT : accent);
        responseIndicator.setBackgroundColor(response ? accent : Color.TRANSPARENT);
        HorizontalScrollView showing = response ? responsePage : requestPage;
        HorizontalScrollView hiding = response ? requestPage : responsePage;
        if (showing.getVisibility() == View.VISIBLE && hiding.getVisibility() == View.GONE) return;
        if (body.getTag() instanceof ValueAnimator previous) previous.cancel();
        int start = body.getHeight(), width = body.getWidth();
        requestPage.setVisibility(response ? View.GONE : View.VISIBLE);
        responsePage.setVisibility(response ? View.VISIBLE : View.GONE);
        if (!animate || !ValueAnimator.areAnimatorsEnabled() || width <= 0) {
            ViewGroup.LayoutParams current = body.getLayoutParams();
            current.height = ViewGroup.LayoutParams.WRAP_CONTENT;
            body.setLayoutParams(current);
            return;
        }
        showing.animate().cancel();
        showing.setAlpha(0.25f);
        showing.animate().alpha(1f).setDuration(CHROME_FADE_MS).setInterpolator(ANIM_ENTER).start();
        showing.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
        int target = showing.getMeasuredHeight();
        ViewGroup.LayoutParams params = body.getLayoutParams();
        params.height = Math.max(0, start);
        body.setLayoutParams(params);
        ValueAnimator animator = ValueAnimator.ofInt(Math.max(0, start), target);
        animator.setDuration(220L);
        animator.addUpdateListener(animation -> {
            params.height = (Integer) animation.getAnimatedValue();
            body.setLayoutParams(params);
        });
        animator.addListener(new android.animation.AnimatorListenerAdapter() {
            @Override public void onAnimationCancel(android.animation.Animator animation) {
                activeBodyAnimators.remove(animator);
                if (body.getTag() != animator) return;
                body.setTag(null);
                params.height = ViewGroup.LayoutParams.WRAP_CONTENT;
                body.setLayoutParams(params);
            }
            @Override public void onAnimationEnd(android.animation.Animator animation) {
                activeBodyAnimators.remove(animator);
                if (body.getTag() != animator) return;
                body.setTag(null);
                params.height = ViewGroup.LayoutParams.WRAP_CONTENT;
                body.setLayoutParams(params);
            }
        });
        body.setTag(animator);
        activeBodyAnimators.add(animator);
        animator.start();
    }

    private TextView diagnosticBodyLabel(String label) {
        TextView view = text(label, fontSize * 0.76f, muted);
        view.setTypeface(null, Typeface.BOLD);
        view.setGravity(Gravity.CENTER);
        view.setMinHeight(dp(28));
        view.setPadding(dp(4), dp(2), dp(4), dp(2));
        return view;
    }

    private LinearLayout diagnosticBodyTab(TextView label, View indicator, Runnable action) {
        LinearLayout tab = column();
        tab.addView(label, new LinearLayout.LayoutParams(-2, -2));
        tab.addView(indicator, new LinearLayout.LayoutParams(-1, dp(2)));
        tab.setOnClickListener(v -> {
            haptics.perform(v, "haptic-click");
            action.run();
        });
        return tab;
    }

    private boolean supportsDiagnosticBodies(BrowserSession.DiagnosticEvent event) {
        String type = event.resourceType == null ? "" : event.resourceType.toLowerCase(Locale.ROOT);
        return "xhr".equals(type) || "fetch".equals(type) || "xmlhttprequest".equals(type)
            || !event.requestBody.isEmpty() || !event.responseBody.isEmpty();
    }

    private HorizontalScrollView diagnosticBodyPage(String value, String mime, String empty) {
        String textVal = value == null || value.isEmpty() ? empty : formatDiagnosticBody(value, mime);
        HorizontalScrollView scroll = new HorizontalScrollView(this);
        scroll.setFillViewport(true);
        scroll.setHorizontalScrollBarEnabled(true);
        scroll.setVerticalScrollBarEnabled(false);
        TextView contentView = text(textVal, fontSize * 0.74f, value == null || value.isEmpty() ? muted : foreground);
        contentView.setTypeface(Typeface.MONOSPACE);
        contentView.setTextIsSelectable(true);
        contentView.setSingleLine(false);
        contentView.setHorizontallyScrolling(true);
        contentView.setMaxLines(Integer.MAX_VALUE);
        contentView.setIncludeFontPadding(false);
        contentView.setMinimumHeight(dp(72));
        contentView.setPadding(dp(8), dp(8), dp(8), dp(8));
        contentView.setBackground(rounded(background, line, 7));
        scroll.addView(contentView, new HorizontalScrollView.LayoutParams(-2, -2));
        return scroll;
    }

    private String formatDiagnosticBody(String value, String mime) {
        if (value == null) return "";
        String trimmed = value.trim();
        if (trimmed.isEmpty()) return "";
        boolean json = mime != null && mime.toLowerCase(Locale.ROOT).contains("json")
            || trimmed.startsWith("{") || trimmed.startsWith("[");
        if (!json) return value;
        try {
            JSONTokener tokener = new JSONTokener(trimmed);
            Object parsed = tokener.nextValue();
            // 若解析首段 JSON 后仍有未消费字符（如 NDJSON 多段报文或尾部注释），保留完整原文不截断。
            if (tokener.more()) return value;
            if (parsed instanceof JSONObject) return ((JSONObject) parsed).toString(2);
            if (parsed instanceof JSONArray) return ((JSONArray) parsed).toString(2);
        } catch (JSONException | RuntimeException ignored) { }
        return value;
    }

    // ================= 4. 分组卡片设置页 =================
    private View buildSettingsPage() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(background);

        LinearLayout body = column();
        body.setPadding(dp(16), dp(14), dp(16), dp(28));
        scroll.addView(body, new ScrollView.LayoutParams(-1, -2));

        body.addView(settingsGroupLabel("网络访问", 0));
        LinearLayout netCard = settingsCard();
        LinearLayout routeRow = row();
        routeRow.setPadding(dp(14), dp(12), dp(14), dp(12));
        LinearLayout routeText = column();
        routeText.addView(text("请求通道", fontSize, foreground));
        TextView routeSub = text("通过已连接电脑的本地网络转发请求", fontSize * 0.80f, muted);
        routeText.addView(routeSub);
        routeRow.addView(routeText, new LinearLayout.LayoutParams(0, -2, 1));
        LinearLayout routeRight = row();
        View okDot = new View(this);
        okDot.setBackground(rounded(okFg, Color.TRANSPARENT, 4));
        routeRight.addView(okDot, new LinearLayout.LayoutParams(dp(7), dp(7)));
        TextView routeVal = text("电脑端网络", fontSize * 0.88f, muted);
        LinearLayout.LayoutParams rvLp = new LinearLayout.LayoutParams(-2, -2);
        rvLp.leftMargin = dp(6);
        routeRight.addView(routeVal, rvLp);
        routeRow.addView(routeRight, new LinearLayout.LayoutParams(-2, -2));
        netCard.addView(routeRow, new LinearLayout.LayoutParams(-1, -2));
        body.addView(netCard, marginTop(8));

        body.addView(settingsGroupLabel("网站显示方式（UA）", 16));
        LinearLayout uaCard = settingsCard();
        LinearLayout uaHead = column();
        uaHead.setPadding(dp(14), dp(12), dp(14), dp(8));
        uaHead.addView(text("浏览器标识", fontSize, foreground));
        uaHead.addView(text("切换后自动刷新网页，也可在底栏「更多」一键直切", fontSize * 0.80f, muted));
        uaCard.addView(uaHead, new LinearLayout.LayoutParams(-1, -2));
        LinearLayout uaSeg = buildUaSegmentedControl(settingsUaButtons, false);
        LinearLayout.LayoutParams uaSegLp = new LinearLayout.LayoutParams(-1, -2);
        uaSegLp.setMargins(dp(14), 0, dp(14), dp(12));
        uaCard.addView(uaSeg, uaSegLp);
        body.addView(uaCard, marginTop(8));

        body.addView(settingsGroupLabel("隐私与凭据", 16));
        LinearLayout privCard = settingsCard();
        LinearLayout switchRow = row();
        switchRow.setPadding(dp(14), dp(10), dp(14), dp(10));
        LinearLayout swText = column();
        swText.addView(text("记录账号密码", fontSize, foreground));
        swText.addView(text("仅保存在当前服务来源下，方便内网重复登录", fontSize * 0.80f, muted));
        switchRow.addView(swText, new LinearLayout.LayoutParams(0, -2, 1));
        credentialRecordingSwitch = new Switch(this);
        credentialRecordingSwitch.setContentDescription("记录账号密码");
        credentialRecordingSwitch.setThumbTintList(new ColorStateList(
            new int[][]{{android.R.attr.state_checked}, {}}, new int[]{onAccent(), muted}));
        credentialRecordingSwitch.setTrackTintList(new ColorStateList(
            new int[][]{{android.R.attr.state_checked}, {}}, new int[]{accent, line}));
        credentialRecordingSwitch.setOnCheckedChangeListener((view, checked) -> {
            if (credentialSwitchSyncing || !ready || session == null) return;
            try { session.setCredentialRecordingEnabled(checked); }
            catch (RuntimeException failure) {
                Toast.makeText(this, failure.getMessage(), Toast.LENGTH_SHORT).show();
            }
            renderSettings();
        });
        switchRow.addView(credentialRecordingSwitch, new LinearLayout.LayoutParams(-2, -2));
        privCard.addView(switchRow, new LinearLayout.LayoutParams(-1, -2));
        privCard.addView(divider(), new LinearLayout.LayoutParams(-1, dp(1)));

        LinearLayout credentialsEntryRow = row();
        credentialsEntryRow.setPadding(dp(14), dp(12), dp(12), dp(12));
        credentialsEntryRow.setBackground(ripple());
        credentialsEntryRow.setOnClickListener(v -> {
            if (!ready) return;
            haptics.perform(v, "haptic-click");
            openCredentialsPage(true);
        });
        LinearLayout credText = column();
        credText.addView(text("账号密码记录", fontSize, foreground));
        credText.addView(text("查看、一键复制或删除已保存的登录凭据", fontSize * 0.80f, muted));
        credentialsEntryRow.addView(credText, new LinearLayout.LayoutParams(0, -2, 1));
        credentialsCountText = text("0 条", fontSize * 0.88f, muted);
        credentialsEntryRow.addView(credentialsCountText, new LinearLayout.LayoutParams(-2, -2));
        ImageView chevronRight = tintedIcon(R.drawable.browser_chevron_right, muted);
        LinearLayout.LayoutParams crLp = new LinearLayout.LayoutParams(dp(18), dp(18));
        crLp.leftMargin = dp(4);
        credentialsEntryRow.addView(chevronRight, crLp);
        privCard.addView(credentialsEntryRow, new LinearLayout.LayoutParams(-1, -2));
        body.addView(privCard, marginTop(8));

        credentialErrorValue = text("", fontSize * 0.80f, errFg);
        credentialErrorValue.setPadding(dp(4), dp(8), dp(4), 0);
        credentialErrorValue.setVisibility(View.GONE);
        body.addView(credentialErrorValue, new LinearLayout.LayoutParams(-1, -2));
        return scroll;
    }

    private LinearLayout buildUaSegmentedControl(Button[] targetButtons, boolean closeSheetOnPick) {
        LinearLayout seg = row();
        seg.setPadding(dp(3), dp(3), dp(3), dp(3));
        seg.setBackground(rounded(surface, line, 9));
        String[] labels = {"手机版", "电脑版", "iPhone"};
        String[] modes = {BrowserPreferences.UA_ANDROID, BrowserPreferences.UA_DESKTOP, BrowserPreferences.UA_IPHONE};
        for (int i = 0; i < 3; i++) {
            final String mode = modes[i];
            final String label = labels[i];
            Button btn = textButton(label, () -> {
                if (!ready || session == null) return;
                if (closeSheetOnPick && !sheetVisibleState) return;
                if (closeSheetOnPick) closeBottomSheet();
                try {
                    session.saveUserAgentMode(mode, () -> {
                        renderSettings();
                        render();
                        Toast.makeText(this, "已切换为" + label, Toast.LENGTH_SHORT).show();
                    });
                } catch (RuntimeException failure) {
                    Toast.makeText(this, failure.getMessage(), Toast.LENGTH_SHORT).show();
                }
            });
            btn.setTextSize(fontSize * 0.86f);
            btn.setTypeface(null, Typeface.BOLD);
            btn.setSingleLine(true);
            btn.setEllipsize(TextUtils.TruncateAt.END);
            btn.setMinHeight(0);
            btn.setMinimumHeight(dp(32));
            btn.setMinimumWidth(0);
            btn.setPadding(dp(4), dp(5), dp(4), dp(5));
            targetButtons[i] = btn;
            seg.addView(btn, new LinearLayout.LayoutParams(0, -2, 1));
        }
        return seg;
    }

    private void syncUaButtons(Button[] buttons, String current) {
        String[] modes = {BrowserPreferences.UA_ANDROID, BrowserPreferences.UA_DESKTOP, BrowserPreferences.UA_IPHONE};
        for (int i = 0; i < 3; i++) {
            if (buttons[i] == null) continue;
            boolean selected = modes[i].equals(current);
            buttons[i].setTextColor(selected ? onAccent() : muted);
            buttons[i].setBackground(rounded(selected ? accent : Color.TRANSPARENT, Color.TRANSPARENT, 7));
        }
    }

    private void renderSettings() {
        if (session == null) return;
        String currentUa = session.userAgentMode();
        syncUaButtons(settingsUaButtons, currentUa);
        syncUaButtons(sheetUaButtons, currentUa);
        if (sheetUaCurrentView != null) sheetUaCurrentView.setText("当前：" + userAgentLabel(currentUa));
        credentialSwitchSyncing = true;
        credentialRecordingSwitch.setChecked(session.credentialRecordingEnabled());
        credentialSwitchSyncing = false;
        try { credentialsCountText.setText(session.credentialCount() + " 条"); }
        catch (RuntimeException failure) { credentialsCountText.setText("读取失败"); }
        String credentialError = session.credentialError();
        credentialErrorValue.setText(credentialError);
        credentialErrorValue.setVisibility(credentialError.isEmpty() ? View.GONE : View.VISIBLE);
    }

    // ================= 5. 一键复制账号密码页 =================
    private View buildCredentialsPage() {
        LinearLayout wrap = column();
        wrap.setBackgroundColor(background);

        LinearLayout fixedTop = column();
        fixedTop.setPadding(dp(16), dp(12), dp(16), dp(8));
        createSearchField(fixedTop, "搜索来源域名、账号或子账号…", query -> {
            credentialsQuery = query;
            renderCredentialsPage();
        });
        wrap.addView(fixedTop, new LinearLayout.LayoutParams(-1, -2));

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        credentialsListBody = column();
        credentialsListBody.setPadding(dp(16), dp(4), dp(16), dp(24));
        scroll.addView(credentialsListBody, new ScrollView.LayoutParams(-1, -2));
        wrap.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        return wrap;
    }

    private void renderCredentialsPage() {
        if (session == null || credentialsListBody == null) return;
        lastCredentialsVersion = session.credentialsVersion();
        lastCredentialsQuery = credentialsQuery;
        String credentialError = session.credentialError();
        lastCredentialError = credentialError;
        credentialsListBody.removeAllViews();
        if (!credentialError.isEmpty()) {
            TextView warning = text(credentialError, fontSize * 0.82f, errFg);
            warning.setPadding(0, 0, 0, dp(10));
            credentialsListBody.addView(warning);
        }
        List<BrowserCredentialStore.Entry> entries;
        try { entries = session.credentials(); }
        catch (RuntimeException failure) {
            credentialsListBody.addView(emptyState(failure.getMessage()));
            return;
        }
        String q = credentialsQuery.trim().toLowerCase(Locale.ROOT);
        List<BrowserCredentialStore.Entry> filtered = new ArrayList<>();
        for (BrowserCredentialStore.Entry e : entries) {
            if (q.isEmpty() || (e.origin != null && e.origin.toLowerCase(Locale.ROOT).contains(q))
                || (e.username != null && e.username.toLowerCase(Locale.ROOT).contains(q))
                || (e.subaccount != null && e.subaccount.toLowerCase(Locale.ROOT).contains(q))) {
                filtered.add(e);
            }
        }
        if (filtered.isEmpty()) {
            if (credentialError.isEmpty())
                credentialsListBody.addView(emptyState(q.isEmpty() ? "暂无账号密码记录" : "没有匹配的账号密码"));
            return;
        }
        for (BrowserCredentialStore.Entry entry : filtered) addCredentialCard(entry);
    }

    private void addCredentialCard(BrowserCredentialStore.Entry entry) {
        LinearLayout card = column();
        card.setPadding(dp(14), dp(12), dp(14), dp(10));
        card.setBackground(rounded(cardColor, line, 12));

        LinearLayout head = row();
        TextView origin = text(displayAddress(entry.origin), fontSize * 0.94f, foreground);
        origin.setTypeface(null, Typeface.BOLD);
        origin.setSingleLine(true);
        origin.setEllipsize(TextUtils.TruncateAt.END);
        head.addView(origin, new LinearLayout.LayoutParams(0, -2, 1));
        ImageButton delete = iconButton(R.drawable.browser_delete, "删除账号密码记录", () -> {
            if (session == null) return;
            revealedCredentialIds.remove(entry.id);
            session.deleteCredential(entry.id);
        });
        head.addView(delete, new LinearLayout.LayoutParams(dp(34), dp(34)));
        card.addView(head, new LinearLayout.LayoutParams(-1, -2));

        String accountLine = "账号：" + (entry.username.isEmpty() ? "—" : entry.username)
            + (entry.subaccount.isEmpty() ? "" : "  ·  子账号：" + entry.subaccount);
        TextView accountView = text(accountLine, fontSize * 0.84f, foreground);
        accountView.setTextIsSelectable(true);
        accountView.setMaxLines(2);
        accountView.setEllipsize(TextUtils.TruncateAt.END);
        card.addView(accountView, marginTop(4));

        boolean revealed = revealedCredentialIds.contains(entry.id);
        TextView passView = text("密码：" + (revealed ? entry.password : "••••••••"),
            fontSize * 0.84f, revealed ? foreground : muted);
        if (revealed) {
            passView.setTypeface(Typeface.MONOSPACE);
            passView.setTextIsSelectable(true);
        }
        passView.setSingleLine(true);
        passView.setEllipsize(TextUtils.TruncateAt.END);
        card.addView(passView, marginTop(3));

        View sep = divider();
        LinearLayout.LayoutParams sepLp = new LinearLayout.LayoutParams(-1, dp(1));
        sepLp.topMargin = dp(10);
        sepLp.bottomMargin = dp(8);
        card.addView(sep, sepLp);

        HorizontalScrollView actionsScroll = new HorizontalScrollView(this);
        actionsScroll.setFillViewport(true);
        actionsScroll.setHorizontalScrollBarEnabled(false);
        LinearLayout actions = row();
        boolean addedLeftAction = false;
        if (!entry.username.isEmpty()) {
            actions.addView(miniActionButton(R.drawable.browser_copy, "复制账号",
                () -> copyToClipboard("账号", entry.username, false, "已复制账号")));
            addedLeftAction = true;
        }
        if (!entry.subaccount.isEmpty()) {
            LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(-2, -2);
            if (addedLeftAction) subLp.leftMargin = dp(6);
            actions.addView(miniActionButton(R.drawable.browser_copy, "复制子账号",
                () -> copyToClipboard("子账号", entry.subaccount, false, "已复制子账号")), subLp);
            addedLeftAction = true;
        }
        if (!addedLeftAction) {
            actions.addView(miniActionButton(R.drawable.browser_copy, "复制账号",
                () -> Toast.makeText(this, "当前记录无账号", Toast.LENGTH_SHORT).show()));
        }
        LinearLayout.LayoutParams cpPassLp = new LinearLayout.LayoutParams(-2, -2);
        cpPassLp.leftMargin = dp(6);
        actions.addView(miniActionButton(R.drawable.browser_copy, "复制密码", () -> {
            if (entry.password.isEmpty()) Toast.makeText(this, "当前记录无密码", Toast.LENGTH_SHORT).show();
            else copyToClipboard("密码", entry.password, true, "已复制密码");
        }), cpPassLp);
        View spacer = new View(this);
        LinearLayout.LayoutParams spLp = new LinearLayout.LayoutParams(0, 1, 1);
        spLp.leftMargin = dp(8);
        actions.addView(spacer, spLp);
        actions.addView(miniActionButton(0, revealed ? "隐藏密码" : "显示密码", () -> {
            if (revealed) revealedCredentialIds.remove(entry.id);
            else revealedCredentialIds.add(entry.id);
            renderCredentialsPage();
        }));
        actionsScroll.addView(actions, new HorizontalScrollView.LayoutParams(-2, -2));
        card.addView(actionsScroll, new LinearLayout.LayoutParams(-1, -2));

        credentialsListBody.addView(card, marginTop(8));
    }

    // ================= 6. 错误缺省覆盖层 =================
    private LinearLayout buildErrorOverlay() {
        LinearLayout box = column();
        box.setGravity(Gravity.CENTER);
        box.setPadding(dp(28), dp(28), dp(28), dp(28));
        box.setBackgroundColor(background);
        box.setClickable(true);
        box.setFocusable(true);

        FrameLayout iconWrap = new FrameLayout(this);
        iconWrap.setBackground(rounded(errBg, Color.TRANSPARENT, 14));
        ImageView icon = tintedIcon(R.drawable.browser_alert, errFg);
        FrameLayout.LayoutParams icLp = new FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER);
        iconWrap.addView(icon, icLp);
        box.addView(iconWrap, new LinearLayout.LayoutParams(dp(48), dp(48)));

        errorTitleView = text("正在准备浏览器…", fontSize * 1.07f, foreground);
        errorTitleView.setTypeface(null, Typeface.BOLD);
        errorTitleView.setGravity(Gravity.CENTER);
        box.addView(errorTitleView, marginTop(12));

        errorDetailView = text("", fontSize * 0.88f, muted);
        errorDetailView.setGravity(Gravity.CENTER);
        box.addView(errorDetailView, marginTop(6));

        LinearLayout btnRow = row();
        btnRow.setGravity(Gravity.CENTER);
        errorDiagButton = textButton("查看网络诊断", this::openDiagnosticsPage);
        errorDiagButton.setBackground(rippleRounded(cardColor, line, 9));
        errorDiagButton.setPadding(dp(14), dp(6), dp(14), dp(6));
        btnRow.addView(errorDiagButton, new LinearLayout.LayoutParams(-2, dp(38)));

        errorRetryButton = textButton("重新加载", () -> {
            if (ready && session != null) session.reload();
            else {
                session = null;
                acquireSession();
            }
        });
        errorRetryButton.setTextColor(onAccent());
        errorRetryButton.setTypeface(null, Typeface.BOLD);
        errorRetryButton.setBackground(rounded(accent, accent, 9));
        errorRetryButton.setPadding(dp(16), dp(6), dp(16), dp(6));
        LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(-2, dp(38));
        rLp.leftMargin = dp(10);
        btnRow.addView(errorRetryButton, rLp);
        box.addView(btnRow, marginTop(16));
        return box;
    }

    private void showErrorState(String title, String detail, boolean showDiag, boolean showRetry) {
        if (errorOverlay == null) return;
        errorTitleView.setText(title);
        errorDetailView.setText(detail);
        if (showDiag) {
            errorDiagButton.setText("查看网络诊断");
            errorDiagButton.setOnClickListener(v -> {
                haptics.perform(v, "haptic-click");
                openDiagnosticsPage();
            });
            errorDiagButton.setVisibility(View.VISIBLE);
        } else if (!ready) {
            errorDiagButton.setText("返回会话");
            errorDiagButton.setOnClickListener(v -> {
                haptics.perform(v, "haptic-click");
                finish();
            });
            errorDiagButton.setVisibility(View.VISIBLE);
        } else {
            errorDiagButton.setVisibility(View.GONE);
        }
        errorRetryButton.setVisibility(showRetry ? View.VISIBLE : View.GONE);
        errorOverlay.setVisibility(View.VISIBLE);
    }

    // ================= 7. 底部导航壳层（网页单行：会话/标签页 — 地址胶囊 — 首页/更多；首页 4 等分：首页/标签页/书签/更多） =================
    private LinearLayout buildBottomChrome() {
        LinearLayout chrome = column();
        chrome.setBackgroundColor(surface);
        chrome.addView(divider(), new LinearLayout.LayoutParams(-1, dp(1)));

        // 用户要求：在浏览页底栏「会话」右侧新增「标签页」入口，形成左右 2+2 对称单行底栏（约 54dp 高）：
        // 左侧「会话」(38×40dp) 与「标签页」(38×40dp，方框数字角标) 间距 2dp，中间地址胶囊自适应居中，
        // 右侧「首页」(38×40dp) 与「更多」(38×40dp，不显示网络错误角标) 间距 2dp。
        webBottomBar = row();
        webBottomBar.setPadding(dp(4), dp(8), dp(4), dp(6));

        // 左侧 38×40dp 无底框「会话」按钮（固定一键退出回 Elves 会话，系统返回键负责网页后退）
        LinearLayout exitSessionBtn = column();
        exitSessionBtn.setGravity(Gravity.CENTER);
        exitSessionBtn.setBackground(rippleRounded(Color.TRANSPARENT, Color.TRANSPARENT, 20));
        exitSessionBtn.setContentDescription("返回 Elves 会话");
        exitSessionBtn.addView(tintedIcon(R.drawable.browser_chat_back, foreground), new LinearLayout.LayoutParams(dp(16), dp(16)));
        TextView exitLabel = text("会话", 9f, muted);
        exitLabel.setTextSize(TypedValue.COMPLEX_UNIT_DIP, 9f);
        exitLabel.setIncludeFontPadding(false);
        exitLabel.setSingleLine(true);
        LinearLayout.LayoutParams exitLblLp = new LinearLayout.LayoutParams(-2, -2);
        exitLblLp.topMargin = dp(2);
        exitSessionBtn.addView(exitLabel, exitLblLp);
        exitSessionBtn.setOnClickListener(v -> {
            haptics.perform(v, "haptic-click");
            exitToMainSession();
        });
        webBottomBar.addView(exitSessionBtn, new LinearLayout.LayoutParams(dp(38), dp(40)));

        // 左侧「会话」右侧：38×40dp 无底框「标签页」按钮（方框内实时显示当前标签页数量）
        webTabsBtn = column();
        webTabsBtn.setGravity(Gravity.CENTER);
        webTabsBtn.setBackground(rippleRounded(Color.TRANSPARENT, Color.TRANSPARENT, 20));
        webTabsBtn.setContentDescription("打开标签页管理");
        webTabsCountText = createTabBadgeView(16, 9.5f, 3.5f, 1.4f, foreground);
        webTabsBtn.addView(webTabsCountText, new LinearLayout.LayoutParams(dp(16), dp(16)));
        TextView webTabsLabel = text("标签页", 9f, muted);
        webTabsLabel.setTextSize(TypedValue.COMPLEX_UNIT_DIP, 9f);
        webTabsLabel.setIncludeFontPadding(false);
        webTabsLabel.setSingleLine(true);
        LinearLayout.LayoutParams webTabsLblLp = new LinearLayout.LayoutParams(-2, -2);
        webTabsLblLp.topMargin = dp(2);
        webTabsBtn.addView(webTabsLabel, webTabsLblLp);
        webTabsBtn.setOnClickListener(v -> {
            if (!ready || session == null) return;
            haptics.perform(v, "haptic-click");
            openTabsPage();
        });
        LinearLayout.LayoutParams webTabsBtnLp = new LinearLayout.LayoutParams(dp(38), dp(40));
        webTabsBtnLp.leftMargin = dp(2);
        webBottomBar.addView(webTabsBtn, webTabsBtnLp);

        // 中间独立地址胶囊（通道/本地预览图标 + 地址文本 + 刷新/停止）
        LinearLayout urlPill = row();
        urlPill.setPadding(dp(10), 0, dp(4), 0);
        urlPill.setBackground(rippleRounded(cardColor, line, 20));
        urlPill.setOnClickListener(v -> {
            if (!ready || session == null) return;
            haptics.perform(v, "haptic-click");
            String localFile = workspaceDisplay(session.url);
            openAddressOverlay(localFile.isEmpty() ? session.url : localFile);
        });

        pillLeadIcon = tintedIcon(R.drawable.browser_network, okFg);
        urlPill.addView(pillLeadIcon, new LinearLayout.LayoutParams(dp(15), dp(15)));

        pillAddressText = text("", fontSize * 0.90f, foreground);
        pillAddressText.setSingleLine(true);
        pillAddressText.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams ptLp = new LinearLayout.LayoutParams(0, -2, 1);
        ptLp.leftMargin = dp(6);
        ptLp.rightMargin = dp(4);
        urlPill.addView(pillAddressText, ptLp);

        pillReloadButton = pillSmallIconButton(R.drawable.browser_reload, "刷新网页", () -> {
            if (!ready || session == null) return;
            if (session.progress < 100) session.stopLoading();
            else session.reload();
        });
        urlPill.addView(pillReloadButton, new LinearLayout.LayoutParams(dp(32), dp(32)));

        LinearLayout.LayoutParams pillLp = new LinearLayout.LayoutParams(0, dp(40), 1);
        pillLp.leftMargin = dp(4);
        pillLp.rightMargin = dp(4);
        webBottomBar.addView(urlPill, pillLp);

        // 右侧「首页」38×40dp 无底框轻按钮（位于「更多」左侧，一键返回浏览器首页）
        webHomeBtn = column();
        webHomeBtn.setGravity(Gravity.CENTER);
        webHomeBtn.setBackground(rippleRounded(Color.TRANSPARENT, Color.TRANSPARENT, 20));
        webHomeBtn.setContentDescription("返回浏览器首页");
        webHomeBtn.addView(tintedIcon(R.drawable.browser_home, foreground), new LinearLayout.LayoutParams(dp(16), dp(16)));
        TextView homeLabel = text("首页", 9f, muted);
        homeLabel.setTextSize(TypedValue.COMPLEX_UNIT_DIP, 9f);
        homeLabel.setIncludeFontPadding(false);
        homeLabel.setSingleLine(true);
        LinearLayout.LayoutParams homeLblLp = new LinearLayout.LayoutParams(-2, -2);
        homeLblLp.topMargin = dp(2);
        webHomeBtn.addView(homeLabel, homeLblLp);
        webHomeBtn.setOnClickListener(v -> {
            if (!ready || session == null) return;
            haptics.perform(v, "haptic-click");
            BrowserUiState.Transition transition = uiState.openHome();
            if (transition.shouldHideKeyboard()) hideKeyboard();
            session.showHome();
        });
        webBottomBar.addView(webHomeBtn, new LinearLayout.LayoutParams(dp(38), dp(40)));

        // 右侧 38×40dp 无底框「更多」按钮（用户要求底栏「更多」不显示网络报错角标，角标仅保留在抽屉内「网络」瓷砖）
        webMoreBtn = new FrameLayout(this);
        webMoreBtn.setBackground(rippleRounded(Color.TRANSPARENT, Color.TRANSPARENT, 20));
        webMoreBtn.setContentDescription("打开浏览器工具菜单");
        LinearLayout moreInner = column();
        moreInner.setGravity(Gravity.CENTER);
        moreInner.addView(tintedIcon(R.drawable.browser_more, foreground), new LinearLayout.LayoutParams(dp(18), dp(16)));
        TextView moreLabel = text("更多", 9f, muted);
        moreLabel.setTextSize(TypedValue.COMPLEX_UNIT_DIP, 9f);
        moreLabel.setIncludeFontPadding(false);
        moreLabel.setSingleLine(true);
        LinearLayout.LayoutParams moreLblLp = new LinearLayout.LayoutParams(-2, -2);
        moreLblLp.topMargin = dp(2);
        moreInner.addView(moreLabel, moreLblLp);
        webMoreBtn.addView(moreInner, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
        webMoreBtn.setOnClickListener(v -> {
            if (!ready || session == null) return;
            haptics.perform(v, "haptic-click");
            applyUiTransition(uiState.openBottomSheet());
        });
        LinearLayout.LayoutParams moreBtnLp = new LinearLayout.LayoutParams(dp(38), dp(40));
        moreBtnLp.leftMargin = dp(2);
        webBottomBar.addView(webMoreBtn, moreBtnLp);
        chrome.addView(webBottomBar, new LinearLayout.LayoutParams(-1, -2));

        // 用户要求：首页底部为 4 等分（首页 / 标签页 / 书签 / 更多），「标签页」紧跟在「首页」右侧，底栏「更多」不显示网络角标。
        appNavBar = row();
        appNavBar.setPadding(dp(8), dp(4), dp(8), dp(4));
        appHomeTab = navItem(R.drawable.browser_home, "首页", "浏览器首页", () -> {
            if (!ready || session == null) return;
            BrowserUiState.Transition transition = uiState.openHome();
            if (transition.shouldHideKeyboard()) hideKeyboard();
            session.showHome();
        });
        appTabsCountText = createTabBadgeView(18, 10f, 4f, 1.5f, muted);
        appTabsTab = navBadgeItem(appTabsCountText, "标签页", "打开标签页管理", this::openTabsPage);
        appLibraryTab = navItem(R.drawable.browser_bookmark, "书签", "打开书签与访问历史",
            () -> openLibraryPage(false));
        appMoreTab = navItem(R.drawable.browser_more, "更多", "打开浏览器工具菜单", () -> {
            if (!ready || session == null) return;
            applyUiTransition(uiState.openBottomSheet());
        });
        for (LinearLayout item : new LinearLayout[]{appHomeTab, appTabsTab, appLibraryTab, appMoreTab}) {
            item.setMinimumHeight(dp(48));
            item.setPadding(dp(2), dp(4), dp(2), dp(4));
            appNavBar.addView(item, new LinearLayout.LayoutParams(0, -2, 1));
        }
        chrome.addView(appNavBar, new LinearLayout.LayoutParams(-1, -2));

        return chrome;
    }

    private TextView createTabBadgeView(int sizeDp, float textDp, float radiusDp, float strokeDp, int color) {
        TextView badge = text("1", textDp, color);
        badge.setTextSize(TypedValue.COMPLEX_UNIT_DIP, textDp);
        badge.setTypeface(null, Typeface.BOLD);
        badge.setIncludeFontPadding(false);
        badge.setGravity(Gravity.CENTER);
        badge.setSingleLine(true);
        badge.setTag(new float[]{radiusDp, strokeDp});
        badge.setBackground(roundedStroke(Color.TRANSPARENT, color, radiusDp, strokeDp));
        return badge;
    }

    private void styleTabBadgeView(TextView badge, int color) {
        if (badge == null) return;
        badge.setTextColor(color);
        float radiusDp = 4f;
        float strokeDp = 1.5f;
        if (badge.getTag() instanceof float[] spec && spec.length >= 2) {
            radiusDp = spec[0];
            strokeDp = spec[1];
        }
        badge.setBackground(roundedStroke(Color.TRANSPARENT, color, radiusDp, strokeDp));
    }

    private static String formatTabCount(int count) {
        int safe = Math.max(1, count);
        return safe > 99 ? "99+" : String.valueOf(safe);
    }

    private LinearLayout navBadgeItem(TextView badgeView, String label, String desc, Runnable action) {
        LinearLayout item = column();
        item.setGravity(Gravity.CENTER);
        item.setBackground(ripple());
        item.setContentDescription(desc);
        item.setOnClickListener(v -> {
            if (!v.isEnabled()) return;
            haptics.perform(v, "haptic-click");
            action.run();
        });

        FrameLayout iconHost = new FrameLayout(this);
        iconHost.addView(badgeView, new FrameLayout.LayoutParams(dp(18), dp(18), Gravity.CENTER));
        item.addView(iconHost, new LinearLayout.LayoutParams(dp(40), dp(24)));

        TextView txt = text(label, Math.max(10f, fontSize * 0.71f), foreground);
        txt.setSingleLine(true);
        txt.setEllipsize(TextUtils.TruncateAt.END);
        txt.setIncludeFontPadding(false);
        item.addView(txt, new LinearLayout.LayoutParams(-2, -2));
        item.setTag(new Object[]{badgeView, txt});
        return item;
    }

    private TextView createErrorBadgeView() {
        TextView badge = text("", 9.5f, Color.WHITE);
        badge.setTextSize(TypedValue.COMPLEX_UNIT_DIP, 9.5f);
        badge.setTypeface(null, Typeface.BOLD);
        badge.setIncludeFontPadding(false);
        badge.setGravity(Gravity.CENTER);
        badge.setMinimumWidth(dp(15));
        badge.setMinimumHeight(dp(15));
        badge.setPadding(dp(4), dp(1), dp(4), dp(1));
        badge.setBackground(rounded(errSolid, Color.TRANSPARENT, 8));
        badge.setVisibility(View.GONE);
        return badge;
    }

    private LinearLayout navItem(int iconRes, String label, String desc, Runnable action) {
        LinearLayout item = column();
        item.setGravity(Gravity.CENTER);
        item.setBackground(ripple());
        item.setContentDescription(desc);
        item.setOnClickListener(v -> {
            if (!v.isEnabled()) return;
            haptics.perform(v, "haptic-click");
            action.run();
        });

        FrameLayout iconHost = new FrameLayout(this);
        ImageView icon = tintedIcon(iconRes, foreground);
        iconHost.addView(icon, new FrameLayout.LayoutParams(dp(20), dp(20), Gravity.CENTER));
        item.addView(iconHost, new LinearLayout.LayoutParams(dp(40), dp(24)));

        TextView txt = text(label, Math.max(10f, fontSize * 0.71f), foreground);
        txt.setSingleLine(true);
        txt.setEllipsize(TextUtils.TruncateAt.END);
        txt.setIncludeFontPadding(false);
        item.addView(txt, new LinearLayout.LayoutParams(-2, -2));
        item.setTag(new Object[]{icon, txt});
        return item;
    }

    private void styleNavItem(LinearLayout item, boolean active, boolean enabled, boolean mutedWhenInactive) {
        item.setEnabled(enabled);
        item.setAlpha(enabled ? 1f : 0.32f);
        Object tag = item.getTag();
        if (tag instanceof Object[] pair) {
            int tint = active ? accentTextColor : mutedWhenInactive ? muted : foreground;
            if (pair[0] instanceof ImageView iconView) {
                iconView.setImageTintList(ColorStateList.valueOf(tint));
            } else if (pair[0] instanceof TextView badgeView) {
                styleTabBadgeView(badgeView, tint);
            }
            ((TextView) pair[1]).setTextColor(tint);
        }
    }

    private void updateErrorBadge(TextView badge, int count) {
        if (badge == null) return;
        if (count <= 0) {
            badge.setVisibility(View.GONE);
        } else {
            badge.setText(count > 99 ? "99+" : String.valueOf(count));
            badge.setVisibility(View.VISIBLE);
        }
    }

    // ================= 8. 沉浸式搜索 / 地址编辑层 =================
    private LinearLayout buildAddressOverlay() {
        LinearLayout overlay = column();
        overlay.setBackgroundColor(background);
        overlay.setClickable(true);
        overlay.setFocusable(true);
        overlay.setVisibility(View.GONE);

        // 用户确认的参考图布局：顶部极简 `<` 返回 + 居中「搜索」标题；中间底部对齐候选列表（右侧 `↙` 填入）；
        // 底部大圆角多行悬浮输入卡（不含快捷输入条），右上 `⊗` 清空、右下蓝色圆形 `→` 提交。
        FrameLayout header = new FrameLayout(this);
        ImageButton backBtn = iconButton(R.drawable.browser_chevron_left, "关闭搜索", this::closeAddressOverlay);
        FrameLayout.LayoutParams backLp = new FrameLayout.LayoutParams(dp(40), dp(40), Gravity.START | Gravity.CENTER_VERTICAL);
        backLp.leftMargin = dp(8);
        header.addView(backBtn, backLp);
        TextView titleView = text("搜索", fontSize * 1.14f, foreground);
        titleView.setTypeface(null, Typeface.BOLD);
        header.addView(titleView, new FrameLayout.LayoutParams(-2, -2, Gravity.CENTER));
        overlay.addView(header, new LinearLayout.LayoutParams(-1, dp(48)));

        // 中间区域：底部对齐候选列表，方便单手拇指就近点选
        addressSuggestionsScroll = new ScrollView(this);
        addressSuggestionsScroll.setFillViewport(true);
        addressSuggestionsScroll.setVerticalScrollBarEnabled(false);
        addressSuggestionsBody = column();
        addressSuggestionsBody.setGravity(Gravity.BOTTOM);
        addressSuggestionsBody.setPadding(0, dp(8), 0, dp(8));
        addressSuggestionsScroll.addView(addressSuggestionsBody, new ScrollView.LayoutParams(-1, -2));
        overlay.addView(addressSuggestionsScroll, new LinearLayout.LayoutParams(-1, 0, 1));

        // 底部悬浮多行输入卡片（不放快捷输入芯片条）
        LinearLayout composerWrap = column();
        composerWrap.setPadding(dp(12), dp(4), dp(12), dp(10));

        LinearLayout composer = column();
        composer.setPadding(dp(15), dp(12), dp(12), dp(10));
        composer.setBackground(rounded(cardColor, line, 22));
        composer.setElevation(dp(4));

        LinearLayout topRow = row();
        topRow.setGravity(Gravity.TOP);

        addressOverlayInput = new EditText(this);
        addressOverlayInput.setHint("输入网址、端口、项目路径或搜索内容");
        addressOverlayInput.setTextSize(fontSize * 1.03f);
        addressOverlayInput.setTextColor(foreground);
        addressOverlayInput.setHintTextColor(muted);
        addressOverlayInput.setBackgroundColor(Color.TRANSPARENT);
        addressOverlayInput.setPadding(0, dp(2), dp(6), dp(2));
        addressOverlayInput.setGravity(Gravity.TOP | Gravity.START);
        // 必须先设 InputType 再关闭单行模式，避免 AOSP TextView.setInputType(无 MULTI_LINE) 强制 applySingleLine(true) 覆盖多行折行。
        addressOverlayInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        addressOverlayInput.setSingleLine(false);
        addressOverlayInput.setHorizontallyScrolling(false);
        addressOverlayInput.setMinLines(2);
        addressOverlayInput.setMaxLines(4);
        addressOverlayInput.setImeOptions(EditorInfo.IME_ACTION_GO);
        addressOverlayInput.setSaveEnabled(false);
        addressOverlayInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) { }
            @Override public void afterTextChanged(Editable s) {
                addressClearBtn.setVisibility(s.length() > 0 ? View.VISIBLE : View.INVISIBLE);
                renderAddressSuggestions(s.toString());
            }
        });
        submitOnEnter(addressOverlayInput);
        topRow.addView(addressOverlayInput, new LinearLayout.LayoutParams(0, -2, 1));

        addressClearBtn = pillSmallIconButton(R.drawable.browser_clear_circle, "清空输入", () -> {
            addressOverlayInput.setText("");
            addressOverlayInput.requestFocus();
        });
        addressClearBtn.setPadding(dp(4), dp(4), dp(4), dp(4));
        addressClearBtn.setVisibility(View.INVISIBLE);
        topRow.addView(addressClearBtn, new LinearLayout.LayoutParams(dp(28), dp(28)));
        composer.addView(topRow, new LinearLayout.LayoutParams(-1, -2));

        LinearLayout bottomRow = row();
        bottomRow.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        ImageButton goBtn = new ImageButton(this);
        goBtn.setImageResource(R.drawable.browser_arrow_right);
        goBtn.setImageTintList(ColorStateList.valueOf(onAccent()));
        goBtn.setContentDescription("前往或搜索");
        goBtn.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        goBtn.setPadding(dp(7), dp(7), dp(7), dp(7));
        goBtn.setBackground(rippleRounded(accent, accent, 16));
        goBtn.setOnClickListener(v -> {
            haptics.perform(v, "haptic-click");
            navigate(addressOverlayInput);
        });
        bottomRow.addView(goBtn, new LinearLayout.LayoutParams(dp(32), dp(32)));
        composer.addView(bottomRow, marginTop(8));

        composerWrap.addView(composer, new LinearLayout.LayoutParams(-1, -2));
        overlay.addView(composerWrap, new LinearLayout.LayoutParams(-1, -2));
        return overlay;
    }

    private void openAddressOverlay(String initialText) {
        applyUiTransition(uiState.openAddressOverlay());
        // setText 会触发 TextWatcher 自动刷新建议列表，不重复渲染。
        addressOverlayInput.setText(initialText);
        if (!initialText.isEmpty() && !initialText.endsWith(":") && !initialText.endsWith(".") && !initialText.endsWith("/")) {
            addressOverlayInput.selectAll();
        } else {
            addressOverlayInput.setSelection(initialText.length());
        }
        addressOverlayInput.post(() -> {
            if (uiState.overlay() != BrowserUiState.Overlay.ADDRESS || isFinishing() || isDestroyed()) return;
            addressOverlayInput.requestFocus();
            InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
            if (imm != null) imm.showSoftInput(addressOverlayInput, InputMethodManager.SHOW_IMPLICIT);
        });
    }

    private void closeAddressOverlay() {
        applyUiTransition(uiState.closeAddressOverlay());
    }

    private void renderAddressSuggestions(String rawQuery) {
        if (addressSuggestionsBody == null || session == null) return;
        addressSuggestionsBody.removeAllViews();
        String trimmed = rawQuery == null ? "" : rawQuery.replace("\r", "").replace("\n", "").trim();
        String q = trimmed.toLowerCase(Locale.ROOT);
        List<BrowserPreferences.HistoryEntry> history = session.recentHistory(24);
        List<BrowserPreferences.HistoryEntry> matched = new ArrayList<>();
        for (BrowserPreferences.HistoryEntry e : history) {
            if (q.isEmpty() || matchesQuery(e.title, e.url, q)) {
                matched.add(e);
                if (matched.size() >= 8) break;
            }
        }
        if (matched.isEmpty()) {
            if (!q.isEmpty()) {
                addressSuggestionsBody.addView(buildSearchSuggestionRow(
                    false, "访问或搜索：" + trimmed, "", trimmed, () -> navigate(addressOverlayInput)));
            }
            return;
        }
        // 底部对齐排列：最近访问 / 最相关条目放最底部紧贴输入框上方，方便单手拇指触达。
        for (int i = matched.size() - 1; i >= 0; i--) {
            BrowserPreferences.HistoryEntry entry = matched.get(i);
            String localDisplay = workspaceDisplay(entry.url);
            boolean isFile = !localDisplay.isEmpty();
            String primary = recordLabel(entry.title, entry.url);
            String secondary = isFile ? localDisplay : recordSubtitle(entry.url);
            if (secondary.equals(primary)) secondary = "";
            String fillValue = isFile ? localDisplay : entry.url;
            addressSuggestionsBody.addView(buildSearchSuggestionRow(isFile, primary, secondary, fillValue, () -> {
                closeAddressOverlay();
                navigateSaved(entry.url);
            }));
        }
        if (addressSuggestionsScroll != null && addressSuggestionsBody != null) {
            // 使用 scrollTo 而非 fullScroll(FOCUS_DOWN)，防止 ScrollView 抢走输入框焦点打断连续输入。
            addressSuggestionsScroll.post(() -> addressSuggestionsScroll.scrollTo(
                0, Math.max(0, addressSuggestionsBody.getHeight() - addressSuggestionsScroll.getHeight())));
        }
    }

    private LinearLayout buildSearchSuggestionRow(
        boolean isFile,
        String primary,
        String secondary,
        String fillValue,
        Runnable onOpen
    ) {
        LinearLayout item = row();
        item.setMinimumHeight(dp(46));
        item.setPadding(dp(20), dp(9), dp(12), dp(9));
        item.setBackground(ripple());
        item.setOnClickListener(v -> {
            haptics.perform(v, "haptic-click");
            onOpen.run();
        });

        ImageView lead = tintedIcon(isFile ? R.drawable.browser_file : R.drawable.browser_search,
            isFile ? accentTextColor : muted);
        item.addView(lead, new LinearLayout.LayoutParams(dp(16), dp(16)));

        LinearLayout meta = column();
        TextView titleView = text(primary, fontSize * 0.98f, foreground);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        meta.addView(titleView);
        if (secondary != null && !secondary.isEmpty()) {
            TextView subView = text(secondary, fontSize * 0.78f, muted);
            subView.setSingleLine(true);
            subView.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(-1, -2);
            subLp.topMargin = dp(1);
            meta.addView(subView, subLp);
        }
        LinearLayout.LayoutParams metaLp = new LinearLayout.LayoutParams(0, -2, 1);
        metaLp.leftMargin = dp(12);
        metaLp.rightMargin = dp(6);
        item.addView(meta, metaLp);

        ImageButton fillBtn = pillSmallIconButton(R.drawable.browser_fill_arrow, "填入输入框", () -> {
            if (addressOverlayInput == null) return;
            addressOverlayInput.setText(fillValue);
            addressOverlayInput.setSelection(fillValue.length());
            addressOverlayInput.requestFocus();
        });
        fillBtn.setImageTintList(ColorStateList.valueOf(foreground));
        fillBtn.setAlpha(0.75f);
        item.addView(fillBtn, new LinearLayout.LayoutParams(dp(32), dp(32)));
        return item;
    }

    // ================= 9. 底部工具抽屉 (Bottom Sheet) =================
    private FrameLayout buildBottomSheet() {
        // 拆分为独立背景遮罩 sheetBackdrop 与实体抽屉 sheetFrame，实现遮罩淡入淡出与抽屉滑入滑出解耦，避免底色透视闪烁。
        FrameLayout container = new FrameLayout(this);
        container.setVisibility(View.GONE);

        sheetBackdrop = new View(this);
        sheetBackdrop.setBackgroundColor(Color.argb(122, 0, 0, 0));
        sheetBackdrop.setOnClickListener(v -> {
            if (sheetVisibleState) closeBottomSheet();
        });
        container.addView(sheetBackdrop, new FrameLayout.LayoutParams(-1, -1));

        sheetFrame = new FrameLayout(this);
        GradientDrawable sheetBg = new GradientDrawable();
        sheetBg.setColor(surface);
        float r = dp(20);
        sheetBg.setCornerRadii(new float[]{r, r, r, r, 0, 0, 0, 0});
        sheetBg.setStroke(dp(1), line);
        sheetFrame.setBackground(sheetBg);
        sheetFrame.setClickable(true);
        sheetFrame.setFocusable(true);

        // 顶部固定栏：居中指示条 + 右侧显式关闭按钮（横屏/分屏/大字号滚动时始终可见，配合禁用返回手势规范）
        FrameLayout sheetHeader = new FrameLayout(this);
        View handle = new View(this);
        handle.setBackground(rounded(muted, Color.TRANSPARENT, 2));
        handle.setAlpha(0.35f);
        sheetHeader.addView(handle, new FrameLayout.LayoutParams(dp(36), dp(4), Gravity.CENTER));
        ImageButton closeSheetBtn = pillSmallIconButton(R.drawable.browser_delete, "关闭工具菜单", this::closeBottomSheet);
        FrameLayout.LayoutParams closeLp = new FrameLayout.LayoutParams(dp(32), dp(32), Gravity.END | Gravity.CENTER_VERTICAL);
        closeLp.rightMargin = dp(10);
        sheetHeader.addView(closeSheetBtn, closeLp);
        sheetFrame.addView(sheetHeader, new FrameLayout.LayoutParams(-1, dp(36), Gravity.TOP));

        sheetScroll = new ScrollView(this);
        sheetScroll.setPadding(dp(16), 0, dp(16), dp(20));
        sheetScroll.setClipToPadding(false);
        LinearLayout sheet = column();

        // 当前页摘要与复制链接（仅网页态展示，首页打开更多抽屉时自动隐藏）
        sheetUrlCard = row();
        sheetUrlCard.setPadding(dp(12), dp(10), dp(10), dp(10));
        sheetUrlCard.setBackground(rounded(cardColor, line, 11));
        LinearLayout urlMeta = column();
        sheetTitleView = text("", fontSize * 0.94f, foreground);
        sheetTitleView.setTypeface(null, Typeface.BOLD);
        sheetTitleView.setSingleLine(true);
        sheetTitleView.setEllipsize(TextUtils.TruncateAt.END);
        sheetUrlView = text("", fontSize * 0.78f, muted);
        sheetUrlView.setSingleLine(true);
        sheetUrlView.setEllipsize(TextUtils.TruncateAt.END);
        urlMeta.addView(sheetTitleView);
        urlMeta.addView(sheetUrlView);
        sheetUrlCard.addView(urlMeta, new LinearLayout.LayoutParams(0, -2, 1));
        LinearLayout.LayoutParams copyUrlLp = new LinearLayout.LayoutParams(-2, -2);
        copyUrlLp.leftMargin = dp(8);
        sheetUrlCard.addView(miniActionButton(R.drawable.browser_copy, "复制", () -> {
            if (!sheetVisibleState) return;
            if (session != null && !session.url.isEmpty()) {
                copyToClipboard("网页链接", session.url, false, "已复制当前链接");
                closeBottomSheet();
            }
        }), copyUrlLp);
        sheet.addView(sheetUrlCard, new LinearLayout.LayoutParams(-1, -2));

        // 用户要求：更多菜单沿用现有结构，仅在上方 4 个高频入口中加入「网络」改为一行 5 个。
        sheetTilesGrid = row();
        sheetBookmarkTile = sheetTile(R.drawable.browser_bookmark, "收藏", false, () -> {
            if (session == null || session.home) return;
            boolean before = session.bookmarked();
            session.toggleBookmark();
            Toast.makeText(this, before ? "已取消书签" : "已加入常用书签", Toast.LENGTH_SHORT).show();
        });
        Object[] bmRefs = (Object[]) sheetBookmarkTile.getTag();
        sheetBookmarkIcon = (ImageView) bmRefs[0];
        sheetBookmarkLabel = (TextView) bmRefs[1];
        sheetReloadTile = sheetTile(R.drawable.browser_reload, "刷新", false, () -> {
            if (session == null || session.home) return;
            closeBottomSheet();
            session.reload();
        });
        LinearLayout libTile = sheetTile(R.drawable.browser_history, "书签历史", false, () -> {
            closeBottomSheet();
            openLibraryPage(false);
        });
        sheetNetworkTile = sheetTile(R.drawable.browser_network, "网络", true, () -> {
            closeBottomSheet();
            openDiagnosticsPage();
        });
        Object[] netRefs = (Object[]) sheetNetworkTile.getTag();
        sheetNetworkBadge = (TextView) netRefs[2];
        LinearLayout credTile = sheetTile(R.drawable.browser_key, "账号密码", false, () -> {
            closeBottomSheet();
            openCredentialsPage(false);
        });
        LinearLayout[] tiles = {sheetBookmarkTile, sheetReloadTile, libTile, sheetNetworkTile, credTile};
        for (int i = 0; i < tiles.length; i++) {
            LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(0, -2, 1);
            if (i > 0) tLp.leftMargin = dp(6);
            sheetTilesGrid.addView(tiles[i], tLp);
        }
        sheet.addView(sheetTilesGrid, marginTop(12));

        // UA 三段直切卡片（1 步切换，无需进设置页）
        LinearLayout uaBox = column();
        uaBox.setPadding(dp(12), dp(10), dp(12), dp(10));
        uaBox.setBackground(rounded(cardColor, line, 12));
        LinearLayout uaHead = row();
        uaHead.addView(text("网站显示方式（UA）", fontSize * 0.84f, muted), new LinearLayout.LayoutParams(0, -2, 1));
        sheetUaCurrentView = text("当前：手机版", fontSize * 0.84f, muted);
        uaHead.addView(sheetUaCurrentView, new LinearLayout.LayoutParams(-2, -2));
        uaBox.addView(uaHead, new LinearLayout.LayoutParams(-1, -2));
        uaBox.addView(buildUaSegmentedControl(sheetUaButtons, true), marginTop(8));
        sheet.addView(uaBox, marginTop(12));

        // 底部双按钮：浏览器设置 / 返回 Elves 会话
        LinearLayout footRow = row();
        footRow.addView(sheetFootButton(R.drawable.browser_settings, "浏览器设置", () -> {
            closeBottomSheet();
            openSettingsPage();
        }), new LinearLayout.LayoutParams(0, -2, 1));
        LinearLayout.LayoutParams exitLp = new LinearLayout.LayoutParams(0, -2, 1);
        exitLp.leftMargin = dp(8);
        footRow.addView(sheetFootButton(R.drawable.browser_chat_back, "返回 Elves 会话", this::exitToMainSession), exitLp);
        sheet.addView(footRow, marginTop(12));

        sheetScroll.addView(sheet, new ScrollView.LayoutParams(-1, -2));
        FrameLayout.LayoutParams scrollLp = new FrameLayout.LayoutParams(-1, -2);
        scrollLp.topMargin = dp(36);
        sheetFrame.addView(sheetScroll, scrollLp);

        FrameLayout.LayoutParams sLp = new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM);
        sLp.topMargin = dp(48);
        container.addView(sheetFrame, sLp);
        return container;
    }

    private void closeBottomSheet() {
        applyUiTransition(uiState.closeBottomSheet());
    }

    private LinearLayout sheetTile(int iconRes, String label, boolean withBadge, Runnable action) {
        LinearLayout tile = column();
        tile.setGravity(Gravity.CENTER);
        tile.setPadding(dp(2), dp(11), dp(2), dp(11));
        tile.setBackground(rippleRounded(cardColor, line, 12));
        tile.setOnClickListener(v -> {
            if (!v.isEnabled() || !sheetVisibleState) return;
            haptics.perform(v, "haptic-click");
            action.run();
        });
        FrameLayout iconHost = new FrameLayout(this);
        ImageView iv = tintedIcon(iconRes, foreground);
        iconHost.addView(iv, new FrameLayout.LayoutParams(dp(20), dp(20), Gravity.CENTER));
        TextView badge = null;
        if (withBadge) {
            badge = createErrorBadgeView();
            FrameLayout.LayoutParams bLp = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.END);
            iconHost.addView(badge, bLp);
        }
        tile.addView(iconHost, new LinearLayout.LayoutParams(dp(40), dp(22)));
        TextView tv = text(label, Math.min(fontSize * 0.74f, 11f), foreground);
        tv.setSingleLine(true);
        tv.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, -2);
        lp.topMargin = dp(5);
        tile.addView(tv, lp);
        tile.setTag(new Object[]{iv, tv, badge});
        return tile;
    }

    private LinearLayout sheetFootButton(int iconRes, String label, Runnable action) {
        LinearLayout btn = row();
        btn.setGravity(Gravity.CENTER);
        btn.setMinimumHeight(dp(42));
        btn.setPadding(dp(8), dp(8), dp(8), dp(8));
        btn.setBackground(rippleRounded(cardColor, line, 10));
        btn.setOnClickListener(v -> {
            if (!sheetVisibleState) return;
            haptics.perform(v, "haptic-click");
            action.run();
        });
        btn.addView(tintedIcon(iconRes, foreground), new LinearLayout.LayoutParams(dp(16), dp(16)));
        TextView tv = text(label, fontSize * 0.88f, foreground);
        tv.setTypeface(null, Typeface.BOLD);
        tv.setSingleLine(true);
        tv.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, -2);
        lp.leftMargin = dp(6);
        btn.addView(tv, lp);
        return btn;
    }

    private void renderBottomSheetContent() {
        if (session == null) return;
        boolean onWeb = !session.home;
        sheetUrlCard.setVisibility(onWeb ? View.VISIBLE : View.GONE);
        if (sheetTilesGrid != null && sheetTilesGrid.getLayoutParams() instanceof LinearLayout.LayoutParams gLp) {
            int desiredTop = onWeb ? dp(12) : 0;
            if (gLp.topMargin != desiredTop) {
                gLp.topMargin = desiredTop;
                sheetTilesGrid.setLayoutParams(gLp);
            }
        }
        if (onWeb) {
            String title = session.pageTitle();
            sheetTitleView.setText(title.isEmpty() ? displayAddress(session.url) : title);
            String localDisplay = workspaceDisplay(session.url);
            sheetUrlView.setText(localDisplay.isEmpty() ? session.url : localDisplay);
        }

        boolean bm = onWeb && session.bookmarked();
        sheetBookmarkTile.setEnabled(onWeb);
        sheetBookmarkTile.setAlpha(onWeb ? 1f : 0.36f);
        sheetBookmarkIcon.setImageResource(bm ? R.drawable.browser_bookmark_filled : R.drawable.browser_bookmark);
        sheetBookmarkIcon.setImageTintList(ColorStateList.valueOf(bm ? accentTextColor : foreground));
        sheetBookmarkLabel.setText(bm ? "已收藏" : "收藏");
        sheetBookmarkLabel.setTextColor(bm ? accentTextColor : foreground);
        sheetBookmarkTile.setBackground(rippleRounded(bm ? accentSoftColor : cardColor, bm ? accent : line, 12));

        sheetReloadTile.setEnabled(onWeb);
        sheetReloadTile.setAlpha(onWeb ? 1f : 0.36f);

        int errCount = session.diagnosticErrorCount();
        updateErrorBadge(sheetNetworkBadge, errCount);
        sheetNetworkTile.setBackground(rippleRounded(errCount > 0 ? errBoxBg : cardColor,
            errCount > 0 ? errBoxLine : line, 12));
        renderSettings();
    }

    // ================= 10. 页面跳转与主渲染 =================
    private void applyUiTransition(BrowserUiState.Transition transition) {
        if (transition.shouldHideKeyboard()) hideKeyboard();
        if (transition.shouldFinishActivity()) {
            finish();
            return;
        }
        render();
    }

    private void openTabsPage() {
        if (!ready || session == null) return;
        session.captureActiveTabThumbnail();
        lastTabsVersion = -1L;
        lastActiveTabId = -1L;
        applyUiTransition(uiState.openTabs());
    }

    private void confirmCloseAllTabs() {
        if (session == null) return;
        int count = session.tabCount();
        AlertDialog alert = newAlertBuilder()
            .setTitle("关闭全部标签页")
            .setMessage("确定关闭当前全部 " + count + " 个标签页并返回空白首页吗？")
            .setCancelable(false)
            .setNegativeButton("取消", null)
            .setPositiveButton("全部关闭", (dialog, which) -> {
                if (session == null) return;
                session.closeAllTabs();
                uiState.markWebEnteredFromHome(false);
                applyUiTransition(uiState.closeTabs());
            })
            .create();
        showDialog(alert);
    }

    private void openLibraryPage(boolean showHistory) {
        if (!ready || session == null) return;
        lastLibraryVersion = -1L;
        applyUiTransition(uiState.openLibrary(showHistory));
    }

    private void openDiagnosticsPage() {
        if (!ready || session == null) return;
        lastDiagnosticsVersion = -1L;
        applyUiTransition(uiState.openDiagnostics());
    }

    private void openSettingsPage() {
        if (!ready || session == null) return;
        applyUiTransition(uiState.openSettings());
    }

    private void openCredentialsPage(boolean fromSettings) {
        if (!ready || session == null) return;
        revealedCredentialIds.clear();
        lastCredentialsVersion = -1L;
        applyUiTransition(uiState.openCredentials(fromSettings));
    }

    private void navigateSubPageBack() {
        applyUiTransition(uiState.navigateSubPageBack());
    }

    private void clearCurrentPage() {
        if (!ready || session == null) return;
        BrowserUiState.Page page = uiState.page();
        if (page == BrowserUiState.Page.LIBRARY) {
            if (uiState.isLibraryShowingHistory()) confirmClearHistory();
            else confirmClearBookmarks();
        } else if (page == BrowserUiState.Page.CREDENTIALS) {
            confirmClearCredentials();
        } else if (page == BrowserUiState.Page.DIAGNOSTICS) {
            diagnosticBodyPages.clear();
            expandedDiagnosticId = -1L;
            session.clearDiagnosticEvents();
            Toast.makeText(this, "网络记录已清空", Toast.LENGTH_SHORT).show();
        }
    }

    private AlertDialog.Builder newAlertBuilder() {
        int theme = darkTheme()
            ? android.R.style.Theme_Material_Dialog_Alert
            : android.R.style.Theme_Material_Light_Dialog_Alert;
        return new AlertDialog.Builder(this, theme);
    }

    private void confirmClearCredentials() {
        AlertDialog alert = newAlertBuilder()
            .setTitle("清空账号密码记录")
            .setMessage("确定删除当前来源的全部账号密码记录吗？此操作不可恢复。")
            .setCancelable(false)
            .setNegativeButton("暂不清空", null)
            .setPositiveButton("清空", (dialog, which) -> {
                if (session == null) return;
                try {
                    revealedCredentialIds.clear();
                    session.clearCredentials();
                    Toast.makeText(this, "账号密码记录已清空", Toast.LENGTH_SHORT).show();
                } catch (RuntimeException failure) {
                    Toast.makeText(this, failure.getMessage(), Toast.LENGTH_SHORT).show();
                }
            })
            .create();
        showDialog(alert);
    }

    private void confirmClearHistory() {
        AlertDialog alert = newAlertBuilder()
            .setTitle("清空访问历史")
            .setMessage("确定删除当前来源的全部访问历史吗？")
            .setCancelable(false)
            .setNegativeButton("暂不清空", null)
            .setPositiveButton("清空", (dialog, which) -> {
                if (session == null) return;
                try {
                    session.clearHistory();
                    Toast.makeText(this, "访问历史已清空", Toast.LENGTH_SHORT).show();
                } catch (RuntimeException failure) {
                    Toast.makeText(this, failure.getMessage(), Toast.LENGTH_SHORT).show();
                }
            })
            .create();
        showDialog(alert);
    }

    private void confirmClearBookmarks() {
        AlertDialog alert = newAlertBuilder()
            .setTitle("清空全部书签")
            .setMessage("确定删除当前来源的全部书签吗？")
            .setCancelable(false)
            .setNegativeButton("暂不清空", null)
            .setPositiveButton("清空", (dialog, which) -> {
                if (session == null) return;
                try {
                    session.clearBookmarks();
                    Toast.makeText(this, "全部书签已清空", Toast.LENGTH_SHORT).show();
                } catch (RuntimeException failure) {
                    Toast.makeText(this, failure.getMessage(), Toast.LENGTH_SHORT).show();
                }
            })
            .create();
        showDialog(alert);
    }

    private void navigate(EditText input) {
        if (!ready || session == null) return;
        try {
            String value = input.getText().toString().replace("\r", "").replace("\n", "");
            boolean wasHome = session.home;
            session.navigate(value);
            if (wasHome) {
                session.setWebEnteredFromHome(true);
                uiState.markWebEnteredFromHome(true);
            }
            applyUiTransition(uiState.closeAddressOverlay());
        } catch (IllegalArgumentException invalid) {
            input.setError(invalid.getMessage());
        }
    }

    private void navigateSaved(String target) {
        if (!ready || session == null || target == null || target.isEmpty()) return;
        try {
            boolean wasHome = session.home;
            session.navigate(target);
            if (wasHome) {
                session.setWebEnteredFromHome(true);
                uiState.markWebEnteredFromHome(true);
            }
            applyUiTransition(uiState.navigateSavedTarget());
        } catch (IllegalArgumentException invalid) {
            Toast.makeText(this, invalid.getMessage(), Toast.LENGTH_SHORT).show();
        }
    }

    private void submitOnEnter(EditText input) {
        input.setOnEditorActionListener((view, action, event) -> {
            boolean enter = event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER
                && event.getAction() == KeyEvent.ACTION_DOWN;
            if (action == EditorInfo.IME_ACTION_GO || action == EditorInfo.IME_ACTION_DONE || enter) {
                navigate(input);
                return true;
            }
            return false;
        });
    }

    private void syncActiveWebView() {
        if (session == null || webContainer == null) return;
        android.webkit.WebView activeView = session.activeWebView();
        if (activeView == null) return;
        if (webContainer.getChildCount() == 1 && webContainer.getChildAt(0) == activeView) return;
        webContainer.removeAllViews();
        if (activeView.getParent() instanceof ViewGroup parent) parent.removeView(activeView);
        webContainer.addView(activeView, new FrameLayout.LayoutParams(-1, -1));
    }

    private void render() {
        if (ready && session != null) syncActiveWebView();
        boolean home = session == null || session.home;
        BrowserUiState.Projection viewState = uiState.project(home);

        boolean prevHomeHeaderVisible = homeHeader.getVisibility() == View.VISIBLE;
        boolean prevSubHeaderVisible = subHeader.getVisibility() == View.VISIBLE;
        boolean prevBottomChromeVisible = bottomChrome.getVisibility() == View.VISIBLE;
        String prevSubTitle = subHeading.getText() == null ? "" : subHeading.getText().toString();

        // 顶栏策略：首页显示轻顶栏，二级页显示标准返回顶栏，网页浏览态隐藏顶栏释放 +50dp 空间
        homeHeader.setVisibility(viewState.showHomeHeader() ? View.VISIBLE : View.GONE);
        subHeader.setVisibility(viewState.showSubHeader() ? View.VISIBLE : View.GONE);
        subHeaderDivider.setVisibility(viewState.showSubHeader() ? View.VISIBLE : View.GONE);
        if (viewState.showSubHeader()) {
            subHeading.setText(viewState.subTitle());
            subClearButton.setVisibility(viewState.showSubClear() ? View.VISIBLE : View.GONE);
            subClearButton.setEnabled(ready && viewState.showSubClear());
        }

        // 页面互斥显示与层级过渡动效（首次冷渲染直接就位，后续按层级方向平滑切换并保护活跃退场动画不被高频进度回调打断）
        RenderedSurface nextSurface = resolveRenderedSurface(viewState);
        int nextDepth = resolveSurfaceDepth(nextSurface);
        int transitionDirection = syncPageSurface(nextSurface, nextDepth);

        // 进度条仅网页加载中显示
        boolean loadingWeb = ready && viewState.showWeb() && session != null && session.progress < 100;
        progress.setVisibility(loadingWeb ? View.VISIBLE : View.GONE);
        if (session != null) progress.setProgress(session.progress);

        // 底栏与系统导航栏联动
        bottomChrome.setVisibility(viewState.showBottomChrome() ? View.VISIBLE : View.GONE);
        webBottomBar.setVisibility(viewState.showWebBottomBar() ? View.VISIBLE : View.GONE);
        appNavBar.setVisibility(viewState.showAppNavBar() ? View.VISIBLE : View.GONE);
        if (transitionDirection != 0 && ValueAnimator.areAnimatorsEnabled()) {
            if (viewState.showSubHeader()) {
                if (!prevSubHeaderVisible) {
                    animateSubtleFadeIn(subHeader, CHROME_FADE_MS);
                    animateHeaderTitleShift(subHeading, transitionDirection);
                } else if (!prevSubTitle.equals(viewState.subTitle())) {
                    animateHeaderTitleShift(subHeading, transitionDirection);
                }
            }
            if (viewState.showHomeHeader() && !prevHomeHeaderVisible) {
                animateSubtleFadeIn(homeHeader, CHROME_FADE_MS);
            }
            if (viewState.showBottomChrome() && !prevBottomChromeVisible) {
                bottomChrome.animate().cancel();
                bottomChrome.setAlpha(0f);
                bottomChrome.setTranslationY(dp(10));
                bottomChrome.animate()
                    .alpha(1f)
                    .translationY(0f)
                    .setDuration(CHROME_FADE_MS)
                    .setInterpolator(ANIM_ENTER)
                    .start();
            }
        }
        int chromeTopBg = viewState.showTabsPage() ? surface : background;
        rootHost.setBackgroundColor(chromeTopBg);
        root.setBackgroundColor(chromeTopBg);
        applySystemBars(chromeTopBg, viewState.navBarUsesSurface() ? surface : background);
        applyWindowInsets();

        int tabCount = session != null ? session.tabCount() : 1;
        String tabCountText = formatTabCount(tabCount);
        if (appTabsCountText != null) appTabsCountText.setText(tabCountText);
        if (webTabsCountText != null) webTabsCountText.setText(tabCountText);

        styleNavItem(appHomeTab, viewState.showHome(), ready, true);
        styleNavItem(appTabsTab, viewState.showTabsPage(), ready, true);
        styleNavItem(appLibraryTab, viewState.showLibraryPage(), ready, true);
        styleNavItem(appMoreTab, viewState.showSheetOverlay(), ready, true);

        if (session != null) {
            if (viewState.showWeb()) {
                boolean localFile = !workspaceDisplay(session.url).isEmpty();
                pillLeadIcon.setImageResource(localFile ? R.drawable.browser_file : R.drawable.browser_network);
                pillLeadIcon.setImageTintList(ColorStateList.valueOf(localFile ? accentTextColor : okFg));
                pillAddressText.setText(displayAddress(session.url));
                pillReloadButton.setImageResource(session.progress < 100 ? R.drawable.browser_delete : R.drawable.browser_reload);
                pillReloadButton.setContentDescription(session.progress < 100 ? "停止加载" : "刷新网页");
                webTabsBtn.setEnabled(ready);
                webTabsBtn.setAlpha(ready ? 1f : 0.36f);
                webHomeBtn.setEnabled(ready);
                webHomeBtn.setAlpha(ready ? 1f : 0.36f);
                webMoreBtn.setEnabled(ready);
                webMoreBtn.setAlpha(ready ? 1f : 0.36f);
            }
            if (!session.error.isEmpty() && viewState.showWeb()) {
                showErrorState("无法连接到该页面",
                    getString(R.string.browser_retry_message, session.error), true, true);
            } else if (ready) {
                errorOverlay.setVisibility(View.GONE);
            }
        }

        if (viewState.showTabsPage() && session != null) {
            long tabsVer = session.tabsVersion();
            long curTabId = session.activeTabId();
            if (tabsVer != lastTabsVersion || curTabId != lastActiveTabId) {
                renderTabsPage();
            }
        }

        if (viewState.showHome()) {
            long libVer = session != null && ready ? session.libraryVersion() : -2L;
            if (libVer != lastHomeLibraryVersion) {
                lastHomeLibraryVersion = libVer;
                renderHomeDynamicSections();
            }
        }
        if (viewState.showLibraryPage() && session != null) {
            long libVer = session.libraryVersion();
            if (libVer != lastLibraryVersion || uiState.isLibraryShowingHistory() != lastLibraryShowingHistory
                || !libraryQuery.equals(lastLibraryQuery)) {
                renderLibraryList();
            }
        }
        if (viewState.showDiagnosticsPage() && session != null) {
            long diagVer = session.diagnosticsVersion();
            // 用户正展开某条请求查看或划选报文时，冻结后台新事件触发的整表重建，避免选区与滚动位置被重置；
            // 初次进入页面（lastDiagnosticsVersion == -1L）仍正常渲染一次。
            if (lastDiagnosticsVersion == -1L || (diagVer != lastDiagnosticsVersion && expandedDiagnosticId == -1L)) {
                renderDiagnosticsPage();
            }
        }
        if (viewState.showCredentialsPage() && session != null) {
            long credVer = session.credentialsVersion();
            String credErr = session.credentialError();
            if (credVer != lastCredentialsVersion || !credentialsQuery.equals(lastCredentialsQuery)
                || !credErr.equals(lastCredentialError)) {
                renderCredentialsPage();
            }
        }
        if (viewState.showSettingsPage()) renderSettings();

        // 全屏浮层双向投影与过渡动效：无论由哪条路径开关浮层，均按状态平滑入场/退场并确保终止态一致。
        syncAddressOverlayVisibility(viewState.showAddressOverlay());
        boolean showSheet = viewState.showSheetOverlay() && session != null;
        if (showSheet) renderBottomSheetContent();
        syncBottomSheetVisibility(showSheet);
    }

    private RenderedSurface resolveRenderedSurface(BrowserUiState.Projection viewState) {
        if (viewState.showTabsPage()) return RenderedSurface.TABS;
        if (viewState.showLibraryPage()) return RenderedSurface.LIBRARY;
        if (viewState.showDiagnosticsPage()) return RenderedSurface.DIAGNOSTICS;
        if (viewState.showSettingsPage()) return RenderedSurface.SETTINGS;
        if (viewState.showCredentialsPage()) return RenderedSurface.CREDENTIALS;
        if (viewState.showWeb()) return RenderedSurface.WEB;
        return RenderedSurface.HOME;
    }

    private int resolveSurfaceDepth(RenderedSurface surfaceKey) {
        return switch (surfaceKey) {
            case HOME, WEB -> 0;
            case TABS, LIBRARY, DIAGNOSTICS, SETTINGS -> 1;
            case CREDENTIALS -> uiState.isReturnToSettingsFromCredentials() ? 2 : 1;
        };
    }

    private View viewForSurface(RenderedSurface surfaceKey) {
        if (surfaceKey == null) return null;
        return switch (surfaceKey) {
            case HOME -> homePage;
            case WEB -> webContainer;
            case TABS -> tabsPage;
            case LIBRARY -> libraryPage;
            case DIAGNOSTICS -> diagnosticsPage;
            case SETTINGS -> settingsPage;
            case CREDENTIALS -> credentialsPage;
        };
    }

    private View[] allPageViews() {
        return new View[]{homePage, webContainer, tabsPage, libraryPage, diagnosticsPage, settingsPage, credentialsPage};
    }

    // 返回页面切换方向：+1 前进推入，-1 返回退回，0 无页面切换（含首次冷渲染或同页刷新）。
    private int syncPageSurface(RenderedSurface nextSurface, int nextDepth) {
        View incoming = viewForSurface(nextSurface);
        if (activeSurface == null) {
            activeSurface = nextSurface;
            activeSurfaceDepth = nextDepth;
            animatingOutPage = null;
            for (View page : allPageViews()) {
                if (page == null) continue;
                page.animate().cancel();
                page.setAlpha(1f);
                page.setTranslationX(0f);
                page.setVisibility(page == incoming ? View.VISIBLE : View.GONE);
            }
            if (errorOverlay != null) errorOverlay.bringToFront();
            return 0;
        }
        if (activeSurface == nextSurface) {
            activeSurfaceDepth = nextDepth;
            for (View page : allPageViews()) {
                if (page == null) continue;
                if (page == incoming) {
                    if (page.getVisibility() != View.VISIBLE) page.setVisibility(View.VISIBLE);
                } else if (page != animatingOutPage) {
                    page.setVisibility(View.GONE);
                }
            }
            return 0;
        }

        RenderedSurface prevSurface = activeSurface;
        int prevDepth = activeSurfaceDepth;
        activeSurface = nextSurface;
        activeSurfaceDepth = nextDepth;

        int direction;
        if (nextDepth > prevDepth) direction = 1;
        else if (nextDepth < prevDepth) direction = -1;
        else if (prevSurface == RenderedSurface.HOME && nextSurface == RenderedSurface.WEB) direction = 1;
        else if (prevSurface == RenderedSurface.WEB && nextSurface == RenderedSurface.HOME) direction = -1;
        else direction = 1;

        View outgoing = viewForSurface(prevSurface);
        final int token = ++pageAnimToken;
        animatingOutPage = null;
        for (View page : allPageViews()) {
            if (page == null) continue;
            page.animate().cancel();
            if (page != incoming && page != outgoing) {
                page.setAlpha(1f);
                page.setTranslationX(0f);
                page.setVisibility(View.GONE);
            }
        }

        if (incoming == null || outgoing == null || !ValueAnimator.areAnimatorsEnabled()
            || content == null || content.getWidth() <= 0) {
            if (outgoing != null) {
                outgoing.setAlpha(1f);
                outgoing.setTranslationX(0f);
                outgoing.setVisibility(View.GONE);
            }
            if (incoming != null) {
                incoming.setAlpha(1f);
                incoming.setTranslationX(0f);
                incoming.setVisibility(View.VISIBLE);
            }
            if (errorOverlay != null) errorOverlay.bringToFront();
            return direction;
        }

        float width = content.getWidth();
        float slideIn = Math.min(Math.max(width * 0.26f, dp(64)), dp(120));
        float slideBack = Math.min(Math.max(width * 0.10f, dp(24)), dp(44));
        incoming.setVisibility(View.VISIBLE);
        outgoing.setVisibility(View.VISIBLE);
        if (direction > 0) incoming.bringToFront();
        else outgoing.bringToFront();
        if (errorOverlay != null) errorOverlay.bringToFront();
        animatingOutPage = outgoing;

        if (direction > 0) {
            incoming.setTranslationX(slideIn);
            incoming.setAlpha(incoming == webContainer ? 1f : 0f);
            incoming.animate()
                .translationX(0f)
                .alpha(1f)
                .setDuration(PAGE_ENTER_MS)
                .setInterpolator(ANIM_ENTER)
                .withEndAction(() -> {
                    if (token != pageAnimToken) return;
                    incoming.setTranslationX(0f);
                    incoming.setAlpha(1f);
                })
                .start();

            outgoing.animate()
                .translationX(-slideBack)
                .alpha(outgoing == webContainer ? 1f : 0f)
                .setDuration(PAGE_EXIT_MS)
                .setInterpolator(ANIM_ENTER)
                .withEndAction(() -> {
                    if (token != pageAnimToken) return;
                    outgoing.setVisibility(View.GONE);
                    outgoing.setTranslationX(0f);
                    outgoing.setAlpha(1f);
                    if (animatingOutPage == outgoing) animatingOutPage = null;
                })
                .start();
        } else {
            incoming.setTranslationX(-slideBack);
            incoming.setAlpha(incoming == webContainer ? 1f : 0.45f);
            incoming.animate()
                .translationX(0f)
                .alpha(1f)
                .setDuration(PAGE_ENTER_MS)
                .setInterpolator(ANIM_ENTER)
                .withEndAction(() -> {
                    if (token != pageAnimToken) return;
                    incoming.setTranslationX(0f);
                    incoming.setAlpha(1f);
                })
                .start();

            outgoing.animate()
                .translationX(slideIn)
                .alpha(0f)
                .setDuration(PAGE_EXIT_MS)
                .setInterpolator(ANIM_EXIT)
                .withEndAction(() -> {
                    if (token != pageAnimToken) return;
                    outgoing.setVisibility(View.GONE);
                    outgoing.setTranslationX(0f);
                    outgoing.setAlpha(1f);
                    if (animatingOutPage == outgoing) animatingOutPage = null;
                })
                .start();
        }
        return direction;
    }

    private void syncAddressOverlayVisibility(boolean show) {
        if (addressOverlay == null) return;
        if (show) {
            if (addressVisibleState) return;
            addressVisibleState = true;
            final int token = ++addressAnimToken;
            boolean wasHidden = addressOverlay.getVisibility() != View.VISIBLE;
            addressOverlay.animate().cancel();
            addressOverlay.setVisibility(View.VISIBLE);
            if (!ValueAnimator.areAnimatorsEnabled()) {
                addressOverlay.setAlpha(1f);
                addressOverlay.setTranslationY(0f);
                return;
            }
            if (wasHidden) {
                addressOverlay.setAlpha(0f);
                addressOverlay.setTranslationY(dp(24));
            }
            addressOverlay.animate()
                .alpha(1f)
                .translationY(0f)
                .setDuration(ADDRESS_ENTER_MS)
                .setInterpolator(ANIM_ENTER)
                .withEndAction(() -> {
                    if (token != addressAnimToken) return;
                    addressOverlay.setAlpha(1f);
                    addressOverlay.setTranslationY(0f);
                })
                .start();
        } else {
            if (!addressVisibleState) {
                if (addressOverlay.getVisibility() != View.GONE && addressAnimToken == 0) {
                    addressOverlay.setVisibility(View.GONE);
                }
                return;
            }
            addressVisibleState = false;
            final int token = ++addressAnimToken;
            addressOverlay.animate().cancel();
            if (!ValueAnimator.areAnimatorsEnabled() || addressOverlay.getVisibility() != View.VISIBLE) {
                addressOverlay.setVisibility(View.GONE);
                addressOverlay.setAlpha(1f);
                addressOverlay.setTranslationY(0f);
                return;
            }
            addressOverlay.animate()
                .alpha(0f)
                .translationY(dp(20))
                .setDuration(ADDRESS_EXIT_MS)
                .setInterpolator(ANIM_EXIT)
                .withEndAction(() -> {
                    if (token != addressAnimToken) return;
                    addressOverlay.setVisibility(View.GONE);
                    addressOverlay.setAlpha(1f);
                    addressOverlay.setTranslationY(0f);
                })
                .start();
        }
    }

    private void clearPendingSheetPreDraw() {
        if (pendingSheetPreDraw != null && sheetFrame != null) {
            ViewTreeObserver vto = sheetFrame.getViewTreeObserver();
            if (vto.isAlive()) vto.removeOnPreDrawListener(pendingSheetPreDraw);
        }
        pendingSheetPreDraw = null;
    }

    private void syncBottomSheetVisibility(boolean show) {
        if (sheetOverlay == null || sheetBackdrop == null || sheetFrame == null) return;
        if (show) {
            if (sheetVisibleState) return;
            sheetVisibleState = true;
            final int token = ++sheetAnimToken;
            boolean wasHidden = sheetOverlay.getVisibility() != View.VISIBLE;
            clearPendingSheetPreDraw();
            sheetBackdrop.animate().cancel();
            sheetFrame.animate().cancel();
            sheetBackdrop.setClickable(true);
            sheetOverlay.setVisibility(View.VISIBLE);
            if (wasHidden && sheetScroll != null) sheetScroll.scrollTo(0, 0);
            if (!ValueAnimator.areAnimatorsEnabled()) {
                sheetBackdrop.setAlpha(1f);
                sheetFrame.setTranslationY(0f);
                return;
            }
            if (wasHidden) {
                sheetBackdrop.setAlpha(0f);
                // 通过一次性 OnPreDrawListener 在首次布局后读取精确抽屉高度并从底边滑入，消除 1 帧闪烁。
                pendingSheetPreDraw = new ViewTreeObserver.OnPreDrawListener() {
                    @Override public boolean onPreDraw() {
                        ViewTreeObserver vto = sheetFrame.getViewTreeObserver();
                        if (vto.isAlive()) vto.removeOnPreDrawListener(this);
                        if (pendingSheetPreDraw == this) pendingSheetPreDraw = null;
                        if (token != sheetAnimToken || !sheetVisibleState) return true;
                        float startY = Math.max(sheetFrame.getHeight(), dp(260));
                        sheetFrame.setTranslationY(startY);
                        sheetBackdrop.animate()
                            .alpha(1f)
                            .setDuration(SHEET_BACKDROP_ENTER_MS)
                            .setInterpolator(ANIM_ENTER)
                            .start();
                        sheetFrame.animate()
                            .translationY(0f)
                            .setDuration(SHEET_ENTER_MS)
                            .setInterpolator(ANIM_ENTER)
                            .withEndAction(() -> {
                                if (token != sheetAnimToken) return;
                                sheetFrame.setTranslationY(0f);
                            })
                            .start();
                        return false;
                    }
                };
                sheetFrame.getViewTreeObserver().addOnPreDrawListener(pendingSheetPreDraw);
                sheetFrame.requestLayout();
                sheetOverlay.invalidate();
            } else {
                sheetBackdrop.animate()
                    .alpha(1f)
                    .setDuration(SHEET_BACKDROP_ENTER_MS)
                    .setInterpolator(ANIM_ENTER)
                    .start();
                sheetFrame.animate()
                    .translationY(0f)
                    .setDuration(SHEET_ENTER_MS)
                    .setInterpolator(ANIM_ENTER)
                    .withEndAction(() -> {
                        if (token != sheetAnimToken) return;
                        sheetFrame.setTranslationY(0f);
                    })
                    .start();
            }
        } else {
            if (!sheetVisibleState) {
                if (sheetOverlay.getVisibility() != View.GONE && sheetAnimToken == 0) {
                    sheetOverlay.setVisibility(View.GONE);
                }
                return;
            }
            sheetVisibleState = false;
            final int token = ++sheetAnimToken;
            clearPendingSheetPreDraw();
            sheetBackdrop.setClickable(false);
            sheetBackdrop.animate().cancel();
            sheetFrame.animate().cancel();
            if (!ValueAnimator.areAnimatorsEnabled() || sheetOverlay.getVisibility() != View.VISIBLE) {
                sheetOverlay.setVisibility(View.GONE);
                sheetBackdrop.setAlpha(1f);
                sheetFrame.setTranslationY(0f);
                return;
            }
            float endY = Math.max(sheetFrame.getHeight(), dp(260));
            sheetBackdrop.animate()
                .alpha(0f)
                .setDuration(SHEET_BACKDROP_EXIT_MS)
                .setInterpolator(ANIM_EXIT)
                .start();
            sheetFrame.animate()
                .translationY(endY)
                .setDuration(SHEET_EXIT_MS)
                .setInterpolator(ANIM_EXIT)
                .withEndAction(() -> {
                    if (token != sheetAnimToken) return;
                    sheetOverlay.setVisibility(View.GONE);
                    sheetBackdrop.setAlpha(1f);
                    sheetFrame.setTranslationY(0f);
                })
                .start();
        }
    }

    private void animateSubtleFadeIn(View view, long durationMs) {
        if (view == null || !ValueAnimator.areAnimatorsEnabled()) return;
        view.animate().cancel();
        view.setAlpha(0f);
        view.animate()
            .alpha(1f)
            .setDuration(durationMs)
            .setInterpolator(ANIM_ENTER)
            .start();
    }

    private void animateHeaderTitleShift(View view, int direction) {
        if (view == null || !ValueAnimator.areAnimatorsEnabled()) return;
        view.animate().cancel();
        view.setAlpha(0.2f);
        view.setTranslationX(direction > 0 ? dp(14) : -dp(14));
        view.animate()
            .alpha(1f)
            .translationX(0f)
            .setDuration(200L)
            .setInterpolator(ANIM_ENTER)
            .start();
    }

    private void animateDirectionalReveal(View view, int direction) {
        if (view == null || !ValueAnimator.areAnimatorsEnabled()) return;
        view.animate().cancel();
        view.setAlpha(0.25f);
        view.setTranslationX(direction > 0 ? dp(16) : -dp(16));
        view.animate()
            .alpha(1f)
            .translationX(0f)
            .setDuration(SEGMENT_SWITCH_MS)
            .setInterpolator(ANIM_ENTER)
            .start();
    }

    private void cancelUiTransitionAnimators() {
        pageAnimToken++;
        sheetAnimToken++;
        addressAnimToken++;
        clearPendingSheetPreDraw();
        for (View page : allPageViews()) {
            if (page == null) continue;
            page.animate().cancel();
            page.setAlpha(1f);
            page.setTranslationX(0f);
        }
        if (animatingOutPage != null) {
            animatingOutPage.setVisibility(View.GONE);
            animatingOutPage = null;
        }
        for (View chrome : new View[]{homeHeader, subHeader, subHeading, bottomChrome, libraryListBody, diagnosticsListBody}) {
            if (chrome == null) continue;
            chrome.animate().cancel();
            chrome.setAlpha(1f);
            chrome.setTranslationX(0f);
            chrome.setTranslationY(0f);
        }
        if (addressOverlay != null) {
            addressOverlay.animate().cancel();
            addressOverlay.setAlpha(1f);
            addressOverlay.setTranslationY(0f);
            addressOverlay.setVisibility(addressVisibleState ? View.VISIBLE : View.GONE);
        }
        if (sheetOverlay != null && sheetBackdrop != null && sheetFrame != null) {
            sheetBackdrop.animate().cancel();
            sheetFrame.animate().cancel();
            sheetBackdrop.setAlpha(1f);
            sheetFrame.setTranslationY(0f);
            sheetBackdrop.setClickable(sheetVisibleState);
            sheetOverlay.setVisibility(sheetVisibleState ? View.VISIBLE : View.GONE);
        }
    }

    private void resetRenderedVersions() {
        lastHomeLibraryVersion = -1L;
        lastTabsVersion = -1L;
        lastActiveTabId = -1L;
        lastLibraryVersion = -1L;
        lastDiagnosticsVersion = -1L;
        lastCredentialsVersion = -1L;
        cancelBodyAnimators();
    }

    private void cancelBodyAnimators() {
        if (activeBodyAnimators.isEmpty()) return;
        List<ValueAnimator> copy = new ArrayList<>(activeBodyAnimators);
        activeBodyAnimators.clear();
        for (ValueAnimator animator : copy) animator.cancel();
    }

    // ================= 11. 会话附着、认证、文件选择与生命周期 =================
    private void attachSession() {
        if (session == null || isFinishing() || isDestroyed()) return;
        if (session != attachedSession) {
            attachedSession = session;
            expandedDiagnosticId = -1L;
            diagnosticBodyPages.clear();
        }
        ready = false;
        resetRenderedVersions();
        session.attach(this, this, () -> {
            if (!resumed || isFinishing() || isDestroyed()) return;
            if (session == null) return;
            syncActiveWebView();
            ready = true;
            if (!launchIntentApplied) {
                launchIntentApplied = true;
                String pendingThreadId = initialThreadId;
                initialThreadId = "";
                String pendingUrl = initialUrl;
                initialUrl = "";
                if (!pendingUrl.isEmpty()) {
                    try {
                        session.openExternalUrlInTab(pendingUrl, pendingThreadId);
                        session.setWebEnteredFromHome(false);
                        uiState.markWebEnteredFromHome(false);
                    } catch (IllegalArgumentException invalid) {
                        Toast.makeText(this, invalid.getMessage(), Toast.LENGTH_SHORT).show();
                    }
                } else {
                    if (!pendingThreadId.isEmpty()) {
                        session.setWorkspaceThreadId(pendingThreadId);
                    } else {
                        // 从新建会话等无工作区入口打开浏览器时清空旧会话绑定，防止串读上一会话工作区。
                        session.clearWorkspaceThreadId();
                    }
                    uiState.markWebEnteredFromHome(session.isWebEnteredFromHome());
                }
            } else {
                uiState.markWebEnteredFromHome(session.isWebEnteredFromHome());
            }
            deliverFileResult();
            render();
        });
    }

    @Override public void changed() { if (!isFinishing() && !isDestroyed()) render(); }

    @Override public void invalidated(String message) {
        diagnostic("native.browser.lifecycle", DiagnosticsPolicy.fields(
            "phase", "failure", "reason", "failed"));
        cancelFileChooser();
        if (authDialog != null) { authDialog.cancel(); authDialog = null; }
        dismissActiveDialog();
        session = null;
        attachedSession = null;
        ready = false;
        BrowserUiState.Transition transition = uiState.onSessionInvalidated();
        if (transition.shouldHideKeyboard()) hideKeyboard();
        expandedDiagnosticId = -1L;
        diagnosticBodyPages.clear();
        resetRenderedVersions();
        activeSurface = null;
        sheetVisibleState = false;
        addressVisibleState = false;
        cancelUiTransitionAnimators();
        if (progress != null) progress.setVisibility(View.GONE);
        // 先渲染收起旧壳层、浮层与二级页，再展示错误覆盖层，避免 render() 按旧会话状态覆写错误态。
        render();
        showErrorState("浏览器暂不可用",
            message == null || message.isEmpty() ? "请返回会话后重试" : message, false, authority != null);
    }

    @Override public void requestAuthentication(String host, HttpAuthHandler handler) {
        if (!resumed || isFinishing() || isDestroyed()) { handler.cancel(); return; }
        if (authDialog != null) { authDialog.cancel(); authDialog = null; }
        LinearLayout fields = column();
        fields.setPadding(dp(20), dp(8), dp(20), 0);
        EditText username = input("用户名", fontSize), password = input("密码", fontSize);
        password.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        fields.addView(username);
        fields.addView(password);
        // 用户明确要求：认证弹窗不可经返回手势或弹窗外点击关闭，只能点击按钮操作。
        authDialog = newAlertBuilder()
            .setTitle(host + " 需要登录")
            .setView(fields)
            .setCancelable(false)
            .setPositiveButton("登录", (d, which) -> {
                String user = username.getText().toString(), secret = password.getText().toString();
                if (session != null) session.recordHttpCredentials(user, secret);
                handler.proceed(user, secret);
            })
            .setNegativeButton("取消", (d, which) -> handler.cancel())
            .setOnCancelListener(d -> handler.cancel())
            .create();
        authDialog.setCanceledOnTouchOutside(false);
        authDialog.setOnDismissListener(d -> { if (authDialog == d) authDialog = null; });
        authDialog.show();
        Button positive = authDialog.getButton(AlertDialog.BUTTON_POSITIVE);
        if (positive != null) positive.setTextColor(accentTextColor);
        Button negative = authDialog.getButton(AlertDialog.BUTTON_NEGATIVE);
        if (negative != null) negative.setTextColor(foreground);
    }

    @Override public void chooseFiles(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams parameters) {
        cancelFileChooser();
        if (!ready || !resumed || session == null) { callback.onReceiveValue(null); return; }
        fileChooser = callback;
        fileChooserSession = session;
        fileChooserGeneration = session.pageGeneration();
        fileRequest = nextFileRequest++;
        if (nextFileRequest > 60000) nextFileRequest = 5300;
        try {
            startActivityForResult(parameters.createIntent(), fileRequest);
        } catch (ActivityNotFoundException | SecurityException | IllegalArgumentException unavailable) {
            Intent documents = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE);
            String[] acceptTypes = parameters.getAcceptTypes();
            String mime = acceptTypes != null && acceptTypes.length == 1
                && acceptTypes[0] != null && !acceptTypes[0].trim().isEmpty()
                ? acceptTypes[0].trim() : "*/*";
            documents.setType(mime).putExtra(Intent.EXTRA_ALLOW_MULTIPLE,
                parameters.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE);
            if (acceptTypes != null && acceptTypes.length > 1) {
                documents.putExtra(Intent.EXTRA_MIME_TYPES, acceptTypes);
            }
            try { startActivityForResult(documents, fileRequest); }
            catch (ActivityNotFoundException | SecurityException | IllegalArgumentException failed) {
                cancelFileChooser();
            }
        }
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != fileRequest || fileChooser == null) return;
        List<Uri> chosen = new ArrayList<>();
        if (resultCode == RESULT_OK && data != null) {
            ClipData items = data.getClipData();
            if (items != null) {
                for (int i = 0; i < items.getItemCount(); i++) chosen.add(items.getItemAt(i).getUri());
            } else if (data.getData() != null) chosen.add(data.getData());
        }
        boolean safe = true;
        for (Uri uri : chosen) {
            safe &= uri != null && "content".equals(uri.getScheme())
                && !getPackageName().concat(".diagnostics").equals(uri.getAuthority())
                && !getPackageName().concat(".app-updates").equals(uri.getAuthority())
                && checkUriPermission(uri, android.os.Process.myPid(), android.os.Process.myUid(),
                    Intent.FLAG_GRANT_READ_URI_PERMISSION) == android.content.pm.PackageManager.PERMISSION_GRANTED;
        }
        fileResult = safe && !chosen.isEmpty() ? chosen.toArray(new Uri[0]) : null;
        fileResultReady = true;
        deliverFileResult();
    }

    private void deliverFileResult() {
        if (!fileResultReady || !ready || !resumed || fileChooser == null) return;
        ValueCallback<Uri[]> callback = fileChooser;
        Uri[] result = session == fileChooserSession && session.canDeliverFiles(fileChooserGeneration)
            ? fileResult : null;
        fileChooser = null;
        fileChooserSession = null;
        fileRequest = -1;
        fileResult = null;
        fileResultReady = false;
        callback.onReceiveValue(result);
    }

    private void cancelFileChooser() {
        int previousRequest = fileRequest;
        ValueCallback<Uri[]> callback = fileChooser;
        fileChooser = null;
        fileChooserSession = null;
        fileRequest = -1;
        fileResult = null;
        fileResultReady = false;
        if (callback != null) callback.onReceiveValue(null);
        if (previousRequest >= 0) {
            try { finishActivity(previousRequest); }
            catch (IllegalArgumentException | IllegalStateException ignored) { }
        }
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        haptics.setForeground(true);
        if (session != null) attachSession();
    }

    @Override protected void onPause() {
        resumed = false;
        ready = false;
        haptics.setForeground(false);
        cancelBodyAnimators();
        cancelUiTransitionAnimators();
        if (authDialog != null) { authDialog.cancel(); authDialog = null; }
        dismissActiveDialog();
        if (session != null) session.detach(this);
        super.onPause();
    }

    @Override protected void onDestroy() {
        diagnostic("native.browser.lifecycle", DiagnosticsPolicy.fields("phase", "destroy"));
        haptics.setForeground(false);
        cancelBodyAnimators();
        cancelUiTransitionAnimators();
        if (authDialog != null) { authDialog.cancel(); authDialog = null; }
        dismissActiveDialog();
        cancelFileChooser();
        if (session != null) session.detach(this);
        if (Build.VERSION.SDK_INT >= 33 && backCallback != null)
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
        super.onDestroy();
    }

    // 一键退出内置浏览器返回 Elves 主会话（由首页顶栏与网页单行底栏左侧「会话」按钮直接触发）。
    private void exitToMainSession() {
        hideKeyboard();
        finish();
    }

    // 用户确认的全场景系统返回键分层策略：
    // 1. 模态认证/确认弹窗禁用返回；2. 搜索/更多浮层关闭；3. 二级内页回宿主页（凭据页由设置进入则先回设置）；
    // 4. 网页态优先回退上一网页地址，退无可退时若由首页进入则回首页，否则直接回 Elves 会话；5. 首页直接回 Elves 会话。
    private void handleSystemBack() {
        if ((authDialog != null && authDialog.isShowing())
            || (activeDialog != null && activeDialog.isShowing())) {
            return;
        }
        boolean sessionReady = ready && session != null;
        boolean sessionHome = !sessionReady || session.home;
        boolean canGoBack = sessionReady && !sessionHome && session.canGoBack();
        BrowserUiState.BackDecision decision = uiState.handleSystemBack(sessionReady, sessionHome, canGoBack);
        if (decision.shouldHideKeyboard()) hideKeyboard();
        switch (decision.action()) {
            case CLOSE_ADDRESS_OVERLAY, CLOSE_BOTTOM_SHEET, CLOSE_SUB_PAGE -> render();
            case WEB_BACK -> {
                if (session == null || !session.back()) {
                    if (session != null && uiState.consumeWebEnteredFromHome()) {
                        session.showHome();
                        render();
                    } else {
                        finish();
                    }
                }
            }
            case RETURN_HOME -> {
                if (session != null) session.showHome();
                render();
            }
            case EXIT_SESSION -> finish();
        }
    }

    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() {
        handleSystemBack();
    }

    @SuppressWarnings("deprecation")
    @Override public void finish() {
        super.finish();
        overridePendingTransition(R.anim.browser_hold, R.anim.browser_exit);
    }

    // ================= 12. 通用 UI 构建与格式化工具 =================
    private LinearLayout buildRecordItemView(String title, String target, Runnable open, Runnable remove, boolean fullUrlSub) {
        LinearLayout row = row();
        row.setMinimumHeight(dp(52));
        row.setPadding(dp(12), dp(8), dp(6), dp(8));
        row.setBackground(ripple());
        row.setOnClickListener(v -> {
            haptics.perform(v, "haptic-click");
            open.run();
        });

        boolean isFile = !workspaceDisplay(target).isEmpty();
        boolean isLocal = !isFile && (target.contains("localhost") || target.contains("127.0.0.1") || target.contains("192.168."));
        FrameLayout badge = new FrameLayout(this);
        badge.setBackground(rounded(isFile ? okBg : isLocal ? accentSoftColor : surface,
            isFile || isLocal ? Color.TRANSPARENT : line, 8));
        if (isFile) {
            badge.addView(tintedIcon(R.drawable.browser_file, okFg),
                new FrameLayout.LayoutParams(dp(16), dp(16), Gravity.CENTER));
        } else {
            String primary = recordLabel(title, target);
            String initial = BrowserAddressHelper.firstGlyph(primary);
            TextView initTv = text(initial, fontSize * 0.84f, isLocal ? accentTextColor : muted);
            initTv.setTypeface(null, Typeface.BOLD);
            initTv.setGravity(Gravity.CENTER);
            badge.addView(initTv, new FrameLayout.LayoutParams(-1, -1));
        }
        row.addView(badge, new LinearLayout.LayoutParams(dp(30), dp(30)));

        LinearLayout labels = column();
        TextView titleView = text(recordLabel(title, target), fontSize * 0.92f, foreground);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        TextView subView = text(fullUrlSub ? recordSubtitle(target) : displayAddress(target), fontSize * 0.76f, muted);
        subView.setSingleLine(true);
        subView.setEllipsize(TextUtils.TruncateAt.END);
        labels.addView(titleView);
        labels.addView(subView);
        LinearLayout.LayoutParams lbLp = new LinearLayout.LayoutParams(0, -2, 1);
        lbLp.leftMargin = dp(10);
        row.addView(labels, lbLp);

        if (remove != null) {
            ImageButton del = iconButton(R.drawable.browser_delete, "删除记录", remove);
            row.addView(del, new LinearLayout.LayoutParams(dp(38), dp(38)));
        }
        return row;
    }

    private EditText createSearchField(LinearLayout parent, String hint, java.util.function.Consumer<String> onQuery) {
        LinearLayout box = row();
        box.setPadding(dp(10), 0, dp(6), 0);
        box.setBackground(rounded(surface, line, 10));
        box.addView(tintedIcon(R.drawable.browser_search, muted), new LinearLayout.LayoutParams(dp(16), dp(16)));

        EditText edit = new EditText(this);
        edit.setHint(hint);
        edit.setTextSize(fontSize * 0.88f);
        edit.setTextColor(foreground);
        edit.setHintTextColor(muted);
        edit.setSingleLine(true);
        edit.setBackgroundColor(Color.TRANSPARENT);
        edit.setPadding(0, dp(4), 0, dp(4));
        edit.setGravity(Gravity.CENTER_VERTICAL);
        edit.setMinHeight(dp(38));
        edit.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
        edit.setSaveEnabled(false);
        LinearLayout.LayoutParams edLp = new LinearLayout.LayoutParams(0, -2, 1);
        edLp.leftMargin = dp(8);
        box.addView(edit, edLp);

        ImageButton clearBtn = pillSmallIconButton(R.drawable.browser_delete, "清空搜索", () -> edit.setText(""));
        clearBtn.setVisibility(View.GONE);
        box.addView(clearBtn, new LinearLayout.LayoutParams(dp(28), dp(28)));

        edit.setOnEditorActionListener((view, action, event) -> {
            boolean enter = event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER
                && event.getAction() == KeyEvent.ACTION_DOWN;
            if (action == EditorInfo.IME_ACTION_SEARCH || action == EditorInfo.IME_ACTION_DONE || enter) {
                hideKeyboard();
                return true;
            }
            return false;
        });
        edit.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) { }
            @Override public void afterTextChanged(Editable s) {
                clearBtn.setVisibility(s.length() > 0 ? View.VISIBLE : View.GONE);
                onQuery.accept(s.toString());
            }
        });
        parent.addView(box, marginTop(8));
        return edit;
    }

    private LinearLayout miniActionButton(int iconRes, String label, Runnable action) {
        LinearLayout btn = row();
        btn.setGravity(Gravity.CENTER);
        btn.setMinimumHeight(dp(28));
        btn.setPadding(dp(9), dp(4), dp(9), dp(4));
        btn.setBackground(rippleRounded(cardColor, line, 6));
        btn.setOnClickListener(v -> {
            haptics.perform(v, "haptic-click");
            action.run();
        });
        if (iconRes != 0) {
            btn.addView(tintedIcon(iconRes, foreground), new LinearLayout.LayoutParams(dp(12), dp(12)));
        }
        TextView tv = text(label, fontSize * 0.78f, foreground);
        tv.setSingleLine(true);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, -2);
        if (iconRes != 0) lp.leftMargin = dp(4);
        btn.addView(tv, lp);
        btn.setLayoutParams(new LinearLayout.LayoutParams(-2, -2));
        return btn;
    }

    private void copyToClipboard(String label, String content, boolean sensitive, String toastMsg) {
        ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (cm == null) return;
        String value = content == null ? "" : content;
        boolean truncated = false;
        if (value.length() > MAX_CLIPBOARD_CHARS) {
            value = value.substring(0, MAX_CLIPBOARD_CHARS);
            truncated = true;
        }
        ClipData clip = ClipData.newPlainText(label, value);
        if (sensitive && Build.VERSION.SDK_INT >= 33) {
            PersistableBundle extras = new PersistableBundle();
            extras.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true);
            clip.getDescription().setExtras(extras);
        }
        try {
            cm.setPrimaryClip(clip);
            Toast.makeText(this, truncated ? toastMsg + "（内容较长已截断）" : toastMsg, Toast.LENGTH_SHORT).show();
        } catch (RuntimeException failure) {
            Toast.makeText(this, "复制失败，内容过长或剪贴板不可用", Toast.LENGTH_SHORT).show();
        }
    }

    private TextView settingsGroupLabel(String title, int topMarginDp) {
        TextView tv = text(title, fontSize * 0.84f, muted);
        tv.setTypeface(null, Typeface.BOLD);
        tv.setPadding(dp(4), dp(topMarginDp), dp(4), 0);
        return tv;
    }

    private LinearLayout settingsCard() {
        LinearLayout card = column();
        card.setBackground(rounded(cardColor, line, 12));
        return card;
    }

    private Button segButton(String label, Runnable action) {
        Button btn = textButton(label, action);
        btn.setTextSize(fontSize * 0.88f);
        btn.setTypeface(null, Typeface.BOLD);
        btn.setSingleLine(true);
        btn.setEllipsize(TextUtils.TruncateAt.END);
        btn.setMinHeight(0);
        btn.setMinimumHeight(dp(34));
        btn.setPadding(dp(6), dp(5), dp(6), dp(5));
        return btn;
    }

    private void styleSegButton(Button btn, boolean active) {
        btn.setTextColor(active ? foreground : muted);
        btn.setBackground(rounded(active ? cardColor : Color.TRANSPARENT, Color.TRANSPARENT, 7));
    }

    private String diagnosticStatus(BrowserSession.DiagnosticEvent event) {
        if (event.failure) return event.statusCode > 0 ? String.valueOf(event.statusCode) : "失败";
        if (event.statusCode > 0) return String.valueOf(event.statusCode);
        // 页面结束不能证明请求成功；缺少真实状态时显示中性的“未确认”，与会话采集规则一致。
        if ("未确认".equals(event.status)) return "未确认";
        return event.response ? "完成" : "请求";
    }

    private int diagnosticStatusColor(BrowserSession.DiagnosticEvent event, boolean textColor) {
        if (event.failure) return textColor ? errFg : errBg;
        if ("未确认".equals(event.status) || event.statusCode >= 300 && event.statusCode < 400)
            return textColor ? muted : neutralBg;
        if (event.response) return textColor ? okFg : okBg;
        return textColor ? accentTextColor : accentSoftColor;
    }

    private int diagnosticBarColor(BrowserSession.DiagnosticEvent event) {
        if (event.failure) return errFg;
        if ("未确认".equals(event.status) || event.statusCode >= 300 && event.statusCode < 400) return muted;
        if (event.response) return okFg;
        return accent;
    }

    private String urlPathDisplay(String value) {
        if (value == null || value.isEmpty()) return "";
        try {
            Uri uri = Uri.parse(value);
            String path = uri.getEncodedPath();
            String query = uri.getEncodedQuery();
            if (path == null || path.isEmpty()) path = "/";
            return query == null || query.isEmpty() ? path : path + "?" + query;
        } catch (RuntimeException ignored) {
            return value;
        }
    }

    private String hostDisplay(String value) {
        if (value == null || value.isEmpty()) return "";
        try {
            Uri uri = Uri.parse(value);
            String host = uri.getHost();
            if (host == null) return value;
            int port = uri.getPort();
            return port > 0 ? host + ":" + port : host;
        } catch (RuntimeException ignored) {
            return value;
        }
    }

    private String resourceTypeLabel(String value) {
        return value == null || value.isEmpty() ? "resource" : value;
    }

    private String durationLabel(long durationMs) {
        if (durationMs <= 0) return "--";
        if (durationMs < 1000) return durationMs + "ms";
        if (durationMs < 60_000) return compactDecimal(durationMs / 1000d) + "s";
        if (durationMs < 3_600_000) return compactDecimal(durationMs / 60_000d) + "m";
        return compactDecimal(durationMs / 3_600_000d) + "h";
    }

    private String compactDecimal(double value) {
        if (value >= 100) return String.format(Locale.ROOT, "%.0f", value);
        return String.format(Locale.ROOT, "%.1f", value).replaceAll("\\.0$", "");
    }

    private String sizeLabel(long sizeBytes) {
        if (sizeBytes <= 0) return "0 B";
        if (sizeBytes < 1024) return sizeBytes + " B";
        if (sizeBytes < 1024 * 1024) return String.format(Locale.getDefault(), "%.1f KB", sizeBytes / 1024f);
        return String.format(Locale.getDefault(), "%.1f MB", sizeBytes / (1024f * 1024f));
    }

    private String userAgentLabel(String mode) {
        if (BrowserPreferences.UA_DESKTOP.equals(mode)) return "电脑版";
        if (BrowserPreferences.UA_IPHONE.equals(mode)) return "iPhone";
        return "手机版";
    }

    private String recordLabel(String title, String target) {
        Uri uri = Uri.parse(target);
        if ("www.baidu.com".equals(uri.getHost()) && "/s".equals(uri.getPath())
            && uri.getQueryParameter("wd") != null) return uri.getQueryParameter("wd");
        return title == null || title.trim().isEmpty() ? displayAddress(target) : title.trim();
    }

    private String recordSubtitle(String target) {
        Uri uri = Uri.parse(target);
        if ("www.baidu.com".equals(uri.getHost()) && "/s".equals(uri.getPath())
            && uri.getQueryParameter("wd") != null) return "搜索：" + uri.getQueryParameter("wd");
        return target;
    }

    private String workspaceDisplay(String address) {
        if (session == null || address == null || address.isEmpty()) return "";
        return BrowserRoutePolicy.workspaceViewDisplay(session.serviceOrigin(), address);
    }

    private String displayAddress(String address) {
        if (address == null || address.isEmpty()) return "";
        String localFile = workspaceDisplay(address);
        if (!localFile.isEmpty()) return localFile;
        Uri uri = Uri.parse(address);
        if ("www.baidu.com".equals(uri.getHost()) && "/s".equals(uri.getPath())
            && uri.getQueryParameter("wd") != null) return uri.getQueryParameter("wd");
        String host = uri.getHost();
        if (host == null) return address;
        int port = uri.getPort();
        return port > 0 ? host + ":" + port : host;
    }

    private TextView emptyState(String value) {
        TextView view = text(value, fontSize * 0.90f, muted);
        view.setPadding(dp(8), dp(20), dp(8), dp(20));
        return view;
    }

    private void hideKeyboard() {
        InputMethodManager keyboard = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        if (keyboard != null && rootHost != null) {
            keyboard.hideSoftInputFromWindow(rootHost.getWindowToken(), 0);
            rootHost.requestFocus();
        }
    }

    private void diagnostic(String name, JSONObject fields) {
        BrowserAuthority.recordDiagnostic(authority, name, fields);
    }

    private void dismissActiveDialog() {
        if (activeDialog != null) {
            activeDialog.dismiss();
            activeDialog = null;
        }
    }

    private void showDialog(AlertDialog dialog) {
        dismissActiveDialog();
        activeDialog = dialog;
        // 用户明确要求：确认弹窗不可通过返回手势或点击外部取消，只能点击按钮操作。
        dialog.setCancelable(false);
        dialog.setCanceledOnTouchOutside(false);
        dialog.setOnDismissListener(d -> { if (activeDialog == d) activeDialog = null; });
        dialog.show();
        Button positive = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        if (positive != null) positive.setTextColor(accentTextColor);
        Button negative = dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
        if (negative != null) negative.setTextColor(foreground);
    }

    private int dp(float value) { return Math.round(value * getResources().getDisplayMetrics().density); }
    private LinearLayout.LayoutParams marginTop(int topDp) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.topMargin = dp(topDp);
        return lp;
    }
    private LinearLayout column() {
        LinearLayout view = new LinearLayout(this);
        view.setOrientation(LinearLayout.VERTICAL);
        return view;
    }
    private LinearLayout row() {
        LinearLayout view = new LinearLayout(this);
        view.setOrientation(LinearLayout.HORIZONTAL);
        view.setGravity(Gravity.CENTER_VERTICAL);
        return view;
    }
    private TextView text(String value, float size, int color) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        return view;
    }
    private EditText input(String hint, float size) {
        EditText view = new EditText(this);
        view.setHint(hint);
        view.setTextSize(size);
        view.setTextColor(foreground);
        view.setHintTextColor(muted);
        view.setSingleLine(true);
        view.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        view.setImeOptions(EditorInfo.IME_ACTION_GO);
        view.setSaveEnabled(false);
        return view;
    }
    private ImageView tintedIcon(int res, int tint) {
        ImageView iv = new ImageView(this);
        iv.setImageResource(res);
        iv.setImageTintList(ColorStateList.valueOf(tint));
        iv.setScaleType(ImageView.ScaleType.FIT_CENTER);
        return iv;
    }
    private Button textButton(String label, Runnable action) {
        Button view = new Button(this);
        view.setText(label);
        view.setAllCaps(false);
        view.setTextSize(fontSize * 0.86f);
        view.setTextColor(foreground);
        view.setMinWidth(0);
        view.setMinimumWidth(dp(44));
        view.setMinHeight(0);
        view.setMinimumHeight(dp(36));
        view.setPadding(dp(10), dp(4), dp(10), dp(4));
        view.setBackground(ripple());
        view.setOnClickListener(v -> {
            haptics.perform(v, "haptic-click");
            action.run();
        });
        return view;
    }
    private ImageButton iconButton(int resource, String description, Runnable action) {
        ImageButton view = new ImageButton(this);
        view.setImageResource(resource);
        view.setImageTintList(ColorStateList.valueOf(foreground));
        view.setContentDescription(description);
        view.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        view.setPadding(dp(9), dp(9), dp(9), dp(9));
        view.setBackground(ripple());
        view.setOnClickListener(v -> {
            haptics.perform(v, "haptic-click");
            action.run();
        });
        return view;
    }
    private ImageButton pillSmallIconButton(int resource, String description, Runnable action) {
        ImageButton view = new ImageButton(this);
        view.setImageResource(resource);
        view.setImageTintList(ColorStateList.valueOf(muted));
        view.setContentDescription(description);
        view.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        view.setPadding(dp(7), dp(7), dp(7), dp(7));
        view.setBackground(rippleRounded(Color.TRANSPARENT, Color.TRANSPARENT, 16));
        view.setOnClickListener(v -> {
            haptics.perform(v, "haptic-click");
            action.run();
        });
        return view;
    }
    private boolean darkTheme() { return !isLightColor(background); }
    private int accentWithAlpha(int alpha) {
        return Color.argb(alpha, Color.red(accent), Color.green(accent), Color.blue(accent));
    }
    private int onAccent() {
        double brightness = Color.red(accent) * 0.299 + Color.green(accent) * 0.587 + Color.blue(accent) * 0.114;
        return brightness > 150 ? Color.rgb(23, 23, 23) : Color.WHITE;
    }
    private RippleDrawable ripple() {
        return rippleRounded(Color.TRANSPARENT, Color.TRANSPARENT, 10);
    }
    private RippleDrawable rippleRounded(int fill, int border, float radius) {
        return new RippleDrawable(ColorStateList.valueOf((foreground & 0x00ffffff) | 0x22000000),
            rounded(fill, border, radius), rounded(Color.WHITE, Color.TRANSPARENT, radius));
    }
    private GradientDrawable rounded(int fill, int border, float radius) {
        return roundedStroke(fill, border, radius, 1f);
    }
    private GradientDrawable roundedStroke(int fill, int border, float radius, float strokeDp) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(fill);
        drawable.setCornerRadius(dp(radius));
        drawable.setStroke(dp(strokeDp), border);
        return drawable;
    }
    private View divider() {
        View view = new View(this);
        view.setBackgroundColor(line);
        return view;
    }
}
