package com.junxin367.codexelves;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/** 当前授权、会话与 HTML 所在目录专属的虚拟 HTTPS 来源。 */
final class WorkspacePreview {
    private static final Set<String> ASSETS = Set.of(
        "html", "htm", "xhtml", "css", "js", "mjs", "cjs", "json", "jsonl", "map",
        "svg", "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp",
        "woff", "woff2", "ttf", "otf", "eot", "wasm");
    // 用户要求同目录资源、HTTPS 外链及页面存储可用。allow-same-origin 只用于这个
    // 独立预览来源，绝不追加到 Harness 服务来源；动态读取仅限当前预览目录。
    static final String CONTENT_POLICY = "sandbox allow-scripts allow-same-origin; "
        + "default-src 'self' data: blob:; "
        + "style-src 'self' 'unsafe-inline' https: data:; "
        + "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:; "
        + "img-src 'self' https: data: blob:; font-src 'self' https: data: blob:; "
        + "connect-src 'self'; frame-src 'none'; object-src 'none'; worker-src 'none'; "
        + "base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

    final String serviceOrigin;
    final String owner;
    final String origin;
    private final String host;
    private final String sourceRoot;

    private WorkspacePreview(String serviceOrigin, String owner, String sourceRoot) throws Exception {
        this.serviceOrigin = serviceOrigin;
        this.owner = owner;
        this.sourceRoot = sourceRoot;
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(
            (owner + "\n" + serviceOrigin + "\n" + sourceRoot).getBytes(StandardCharsets.UTF_8));
        StringBuilder name = new StringBuilder();
        // 取 160 位摘要，标签长度小于 DNS 的 63 字符限制；每个目录独立注册域，避免共享父域 Cookie。
        for (int index = 0; index < 20; index++) name.append(String.format(Locale.ROOT, "%02x", digest[index] & 255));
        host = "elves-" + name + ".invalid";
        origin = "https://" + host;
    }

    static WorkspacePreview create(String serviceOrigin, String owner, String sourceUrl) {
        if (owner == null || owner.isEmpty()
            || !WorkspaceDocumentClient.isWorkspaceDocument(serviceOrigin, sourceUrl)) return null;
        try {
            String path = new URI(sourceUrl).getPath();
            if (!Set.of("html", "htm", "xhtml").contains(extension(path))) return null;
            return new WorkspacePreview(serviceOrigin, owner, path.substring(0, path.lastIndexOf('/') + 1));
        } catch (Exception invalid) { return null; }
    }

    static boolean isPreviewUrl(String address) {
        try {
            String candidate = new URI(address).getHost();
            return candidate != null
                && candidate.toLowerCase(Locale.ROOT).matches("elves-[a-f0-9]{40}\\.invalid\\.?");
        } catch (Exception invalid) { return false; }
    }

    String browserUrl(String sourceUrl) {
        if (!WorkspaceDocumentClient.isWorkspaceDocument(serviceOrigin, sourceUrl)) return null;
        try {
            URI source = new URI(sourceUrl);
            String path = source.getPath();
            if (!path.startsWith(sourceRoot)) return null;
            String relative = path.substring(sourceRoot.length());
            if (!allowedPath(relative)) return null;
            return new URI("https", null, host, -1, "/" + relative, null, source.getFragment()).toASCIIString();
        } catch (Exception invalid) { return null; }
    }

    String sourceUrl(String browserUrl) {
        try {
            URI target = new URI(browserUrl);
            if (!"https".equalsIgnoreCase(target.getScheme()) || !host.equalsIgnoreCase(target.getHost())
                || target.getRawUserInfo() != null || target.getPort() != -1 && target.getPort() != 443) return null;
            String path = target.getPath();
            if (path == null || !path.startsWith("/") || !allowedPath(path.substring(1))) return null;
            URI service = new URI(serviceOrigin);
            // 查询参数只用于静态文件的缓存标识，不传给 Harness；路径始终拼接在原生批准的目录下。
            return new URI(service.getScheme(), null, service.getHost(), service.getPort(),
                sourceRoot + path.substring(1), null, null).toASCIIString();
        } catch (Exception invalid) { return null; }
    }

    boolean accepts(String browserUrl, String method) {
        return "GET".equals(method) && sourceUrl(browserUrl) != null;
    }

    private static boolean allowedPath(String path) {
        if (path.isEmpty() || path.length() > 16 * 1024 || !ASSETS.contains(extension(path))) return false;
        for (String segment : path.split("/", -1)) {
            // 目录只提供网页资源；不开放隐藏配置、父目录、Windows ADS 或嵌套编码的路径分隔符。
            if (segment.isEmpty() || segment.startsWith(".") || segment.contains(":")
                || segment.matches("(?s).*[\\\\\\x00-\\x1f\\x7f].*")
                || segment.matches("(?i).*%(?:2e|2f|5c|00).*")) return false;
        }
        return true;
    }

    private static String extension(String path) {
        int dot = path.lastIndexOf('.');
        return dot < 0 || dot < path.lastIndexOf('/') ? "" : path.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    String responseMime(String browserUrl, WorkspaceDocumentClient.Document document) {
        if (!"application/octet-stream".equals(document.mime())) return document.mime();
        String source = sourceUrl(browserUrl);
        if (source == null) return document.mime();
        return switch (extension(URI.create(source).getPath())) {
            case "woff" -> "font/woff";
            case "woff2" -> "font/woff2";
            case "ttf" -> "font/ttf";
            case "otf" -> "font/otf";
            case "eot" -> "application/vnd.ms-fontobject";
            case "wasm" -> "application/wasm";
            default -> document.mime();
        };
    }

    Map<String, String> responseHeaders(String browserUrl, WorkspaceDocumentClient.Document document) {
        if (sourceUrl(browserUrl) == null) throw new SecurityException("预览来源不匹配");
        Map<String, String> headers = new LinkedHashMap<>();
        // 仅为虚拟来源建立预览策略；不透传服务 Cookie、CORS 授权或其他会话响应头。
        headers.put("Content-Security-Policy", CONTENT_POLICY);
        headers.put("Cache-Control", "no-store");
        headers.put("Content-Length", String.valueOf(document.bytes().length));
        headers.put("X-Content-Type-Options", "nosniff");
        headers.put("Referrer-Policy", "no-referrer");
        headers.put("Cross-Origin-Resource-Policy", "same-origin");
        headers.put("Cross-Origin-Opener-Policy", "same-origin");
        return headers;
    }
}
