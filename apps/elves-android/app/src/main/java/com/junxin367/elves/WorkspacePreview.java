package com.junxin367.elves;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/** 当前授权、服务与会话工作区范围专属的虚拟 HTTPS 来源。 */
final class WorkspacePreview {
    private static final Set<String> ASSETS = Set.of(
        "html", "htm", "xhtml", "css", "js", "mjs", "cjs", "json", "jsonl", "map",
        "svg", "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp",
        "woff", "woff2", "ttf", "otf", "eot", "wasm");
    // 用户要求工作区内同目录及跨目录相对资源（如 temp/*.html 引用 ../assets/...）、HTTPS 外链及页面存储可用。
    // allow-same-origin 只用于这个独立预览来源，绝不追加到 Harness 服务来源；所有静态资源读取仍由服务端核对当前会话工作区边界。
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
    private final String threadId;
    private final String leading;
    private final List<String> rootSegments;
    private final String sourceRoot;

    private WorkspacePreview(String serviceOrigin, String owner, String threadId, String leading,
        List<String> rootSegments, String sourceRoot) throws Exception {
        this.serviceOrigin = serviceOrigin;
        this.owner = owner;
        this.threadId = threadId;
        this.leading = leading;
        this.rootSegments = rootSegments;
        this.sourceRoot = sourceRoot;
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(
            (owner + "\n" + serviceOrigin + "\n" + sourceRoot).getBytes(StandardCharsets.UTF_8));
        StringBuilder name = new StringBuilder();
        // 取 160 位摘要，标签长度小于 DNS 的 63 字符限制；每个会话工作区根独立注册域，避免共享父域 Cookie。
        for (int index = 0; index < 20; index++) name.append(String.format(Locale.ROOT, "%02x", digest[index] & 255));
        host = "elves-" + name + ".invalid";
        origin = "https://" + host;
    }

    static WorkspacePreview create(String serviceOrigin, String owner, String sourceUrl) {
        if (owner == null || owner.isEmpty()) return null;
        WorkspaceDocumentClient.ParsedWorkspacePath parsed =
            WorkspaceDocumentClient.parseWorkspaceUrl(serviceOrigin, sourceUrl);
        if (parsed == null) return null;
        try {
            List<String> segments = parsed.segments();
            String fileName = segments.get(segments.size() - 1);
            if (!Set.of("html", "htm", "xhtml").contains(extension(fileName))) return null;
            List<String> rootSegments = resolveRootSegments(parsed);
            if (rootSegments == null) return null;
            // 用户要求支持 temp/permission-menu-preview.html 引用 ../assets/... 等工作区内跨目录资源：
            // 不再将虚拟根截断在 HTML 所在叶子目录，而是保留工作区/盘符/根下的真实目录层级，
            // 让浏览器按 RFC 3986 自然归约 ../ 并由服务端 /api/workspace/view 严格校验工作区项目边界。
            return new WorkspacePreview(serviceOrigin, owner, parsed.threadId(), parsed.leading(),
                rootSegments, canonicalSourceRoot(parsed, rootSegments));
        } catch (Exception invalid) { return null; }
    }

    private static List<String> resolveRootSegments(WorkspaceDocumentClient.ParsedWorkspacePath parsed) {
        List<String> segments = parsed.segments();
        String leading = parsed.leading();
        if ("%2F%2F".equals(leading)) {
            // WSL / UNC 路径（//server/share/...）：固化前两段 server/share，禁止跨发行版或共享访问。
            if (segments.size() < 3) return null;
            return List.of(segments.get(0), segments.get(1));
        }
        if (leading.isEmpty() && !segments.isEmpty() && segments.get(0).matches("^[A-Za-z]:$")) {
            // Windows 绝对路径（E:/...）：盘符固化在 sourceRoot 中，不进入虚拟路径，继续维持 allowedPath 禁冒号约束。
            if (segments.size() < 2) return null;
            return List.of(segments.get(0));
        }
        return List.of();
    }

    private static String canonicalSourceRoot(WorkspaceDocumentClient.ParsedWorkspacePath parsed, List<String> rootSegments) {
        StringBuilder root = new StringBuilder("/api/workspace/view/")
            .append(parsed.threadId()).append('/').append(parsed.leading());
        if (!rootSegments.isEmpty()) {
            for (int index = 0; index < rootSegments.size(); index++) {
                if (index > 0) root.append('/');
                root.append(encodeSegment(rootSegments.get(index)));
            }
            root.append('/');
        }
        return root.toString();
    }

    static boolean isPreviewUrl(String address) {
        try {
            String candidate = new URI(address).getHost();
            return candidate != null
                && candidate.toLowerCase(Locale.ROOT).matches("elves-[a-f0-9]{40}\\.invalid\\.?");
        } catch (Exception invalid) { return false; }
    }

    String browserUrl(String sourceUrl) {
        WorkspaceDocumentClient.ParsedWorkspacePath parsed =
            WorkspaceDocumentClient.parseWorkspaceUrl(serviceOrigin, sourceUrl);
        if (parsed == null || !threadId.equals(parsed.threadId()) || !leading.equals(parsed.leading())) return null;
        List<String> segments = parsed.segments();
        if (segments.size() <= rootSegments.size()) return null;
        for (int index = 0; index < rootSegments.size(); index++) {
            if (!rootSegments.get(index).equals(segments.get(index))) return null;
        }
        String relative = String.join("/", segments.subList(rootSegments.size(), segments.size()));
        if (!allowedPath(relative)) return null;
        try {
            URI source = new URI(sourceUrl);
            return new URI("https", null, host, -1, "/" + relative, null, source.getFragment()).toASCIIString();
        } catch (Exception invalid) { return null; }
    }

    String sourceUrl(String browserUrl) {
        try {
            URI target = new URI(browserUrl);
            if (!"https".equalsIgnoreCase(target.getScheme()) || !host.equalsIgnoreCase(target.getHost())
                || target.getRawUserInfo() != null || target.getPort() != -1 && target.getPort() != 443) return null;
            // 基于 getRawPath() 逐段解码，拦截单重编码分隔符 %2F / %2f 绕过。
            String rawPath = target.getRawPath();
            if (rawPath == null || !rawPath.startsWith("/")) return null;
            String relative = decodeRelativePath(rawPath.substring(1));
            if (relative == null || !allowedPath(relative)) return null;
            URI service = new URI(serviceOrigin);
            String encodedRelative = encodeRelativePath(relative);
            String authority = service.getRawAuthority();
            if (authority == null) return null;
            // 查询参数只用于静态文件的缓存标识，不传给 Harness；保留 sourceRoot 的规范编码（含 %2F / %2F%2F）。
            return new URI(service.getScheme() + "://" + authority + sourceRoot + encodedRelative).toASCIIString();
        } catch (Exception invalid) { return null; }
    }

    private static String decodeRelativePath(String rawRelative) {
        if (rawRelative == null || rawRelative.isEmpty()) return null;
        StringBuilder decoded = new StringBuilder();
        String[] parts = rawRelative.split("/", -1);
        for (int index = 0; index < parts.length; index++) {
            String segment = WorkspaceDocumentClient.decodeSegment(parts[index]);
            if (segment == null || segment.isEmpty() || segment.indexOf('/') >= 0) return null;
            if (index > 0) decoded.append('/');
            decoded.append(segment);
        }
        return decoded.toString();
    }

    private static String encodeSegment(String segment) {
        StringBuilder encoded = new StringBuilder();
        byte[] bytes = segment.getBytes(StandardCharsets.UTF_8);
        for (byte b : bytes) {
            int v = b & 0xff;
            if ((v >= 'A' && v <= 'Z') || (v >= 'a' && v <= 'z') || (v >= '0' && v <= '9')
                || v == '-' || v == '_' || v == '.' || v == '~') {
                encoded.append((char) v);
            } else {
                encoded.append(String.format(Locale.ROOT, "%%%02X", v));
            }
        }
        return encoded.toString();
    }

    private static String encodeRelativePath(String relative) {
        StringBuilder encoded = new StringBuilder();
        String[] parts = relative.split("/", -1);
        for (int index = 0; index < parts.length; index++) {
            if (index > 0) encoded.append('/');
            encoded.append(encodeSegment(parts[index]));
        }
        return encoded.toString();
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
