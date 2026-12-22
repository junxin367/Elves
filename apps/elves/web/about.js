// 程序版本、网页资源版本与主窗口深浅主题由原生端传入；
// 窗口采用复用主 WebView2 环境 + 隐藏复用策略，确认按钮与 Esc 仅隐藏/关闭关于窗口自身，不提供复制功能。
// 用户指定双主题品牌 Logo：浅色模式用 A2 晴空琉璃（elves-about-logo-light.svg），深色模式用方案 A 主版（elves-about-logo.svg）。
const brandLogoNode = document.getElementById("about-brand-logo");
const lightSchemeMedia = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)") : null;

function syncAboutLogo(theme) {
  if (!brandLogoNode) return;
  const resolved = theme === "dark" || theme === "light"
    ? theme
    : document.documentElement.dataset.theme === "dark" || document.documentElement.dataset.theme === "light"
      ? document.documentElement.dataset.theme
      : lightSchemeMedia?.matches
        ? "light"
        : "dark";
  const nextSrc = resolved === "light" ? "elves-about-logo-light.svg" : "elves-about-logo.svg";
  if (brandLogoNode.getAttribute("src") !== nextSrc) brandLogoNode.setAttribute("src", nextSrc);
}

function applyAboutTheme(theme) {
  if (theme === "dark" || theme === "light") {
    document.documentElement.dataset.theme = theme;
  }
  syncAboutLogo(theme);
}

lightSchemeMedia?.addEventListener?.("change", () => syncAboutLogo());

const params = new URL(location.href).searchParams;
applyAboutTheme(params.get("theme"));

const version = (params.get("version") || "未知").slice(0, 160);
const resourceRevision = (params.get("resourceRevision") || "未知").slice(0, 32);
const platformLabel = (params.get("platform") || "").trim().slice(0, 64);

const versionNode = document.getElementById("about-version");
if (versionNode) {
  versionNode.textContent = version;
  versionNode.title = version;
}
const revisionNode = document.getElementById("about-resource-revision");
if (revisionNode) {
  revisionNode.textContent = resourceRevision;
  revisionNode.title = resourceRevision;
}
const platformNode = document.getElementById("about-platform");
if (platformNode && platformLabel) {
  platformNode.textContent = platformLabel;
}

const confirmButton = document.getElementById("about-confirm");
const errorNode = document.getElementById("about-error");
let closing = false;

function resetAboutState() {
  closing = false;
  if (confirmButton) confirmButton.disabled = false;
  if (errorNode) {
    errorNode.textContent = "";
    errorNode.hidden = true;
  }
}

window.__elvesApplyAboutTheme = applyAboutTheme;
window.__elvesPrepareAbout = theme => {
  applyAboutTheme(theme);
  resetAboutState();
};

async function closeAbout() {
  if (closing || confirmButton?.disabled) return;
  closing = true;
  if (confirmButton) confirmButton.disabled = true;
  if (errorNode) errorNode.hidden = true;
  try {
    await window.__TAURI__.core.invoke("client_close_about");
    // 窗口隐藏复用时立即复位交互状态，确保下次秒开时确认按钮与 Esc 保持可用。
    resetAboutState();
  } catch (error) {
    closing = false;
    if (errorNode) {
      errorNode.textContent = `关闭失败：${String(error)}`;
      errorNode.hidden = false;
    }
    if (confirmButton) confirmButton.disabled = false;
  }
}

confirmButton?.addEventListener("click", () => {
  void closeAbout();
});

document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.isComposing) {
    event.preventDefault();
    void closeAbout();
  }
});
