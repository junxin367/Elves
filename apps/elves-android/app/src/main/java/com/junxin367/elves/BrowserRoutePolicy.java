package com.junxin367.elves;

import android.net.Uri;
import java.net.IDN;
import java.net.InetAddress;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/** Local-address helpers used for URL normalization and external-link routing. */
final class BrowserRoutePolicy {
    static final String PROXY_HOST = "127.0.0.2";
    static final String PROXY_FALLBACK_HOST = "127.0.0.1";
    private static final List<String> LOCAL_SUFFIXES =
        List.of("localhost", "local", "lan", "home.arpa");
    // 用户要求内置浏览器支持直接输入工作区相对路径（如 temp/permission-menu-preview.html、./docs/index.html）；
    // 带多段路径时首段须非域名/IP/端口/localhost 且末尾为可浏览网页/图片扩展名，避免误拦截普通网站与内网主机。
    private static final Set<String> RELATIVE_FILE_EXTENSIONS = Set.of(
        "html", "htm", "xhtml", "svg", "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp");
    private static final Set<String> SINGLE_SEGMENT_HTML_EXTENSIONS = Set.of("html", "htm", "xhtml");

    private BrowserRoutePolicy() { }

    static String normalizeHost(String input) {
        if (input == null) throw new IllegalArgumentException("地址为空");
        String host = input.trim().toLowerCase(Locale.ROOT);
        if (host.startsWith("[") && host.endsWith("]")) host = host.substring(1, host.length() - 1);
        if (host.endsWith(".")) host = host.substring(0, host.length() - 1);
        if (host.isEmpty() || host.length() > 253 || host.matches(".*[\\s/@?#%\\\\].*"))
            throw new IllegalArgumentException("地址格式无效");
        if (host.contains(":")) {
            if (!host.matches("[0-9a-f:.]+")) throw new IllegalArgumentException("IPv6 地址无效");
            try {
                InetAddress address = InetAddress.getByName(host);
                return address.getAddress().length == 4 ? address.getHostAddress() : host;
            }
            catch (Exception invalid) { throw new IllegalArgumentException("IPv6 地址无效"); }
        }
        if (host.matches("[0-9.]+")) {
            String[] parts = host.split("\\.", -1);
            if (parts.length != 4) throw new IllegalArgumentException("请输入完整 IPv4 地址");
            List<String> normalized = new ArrayList<>();
            for (String part : parts) {
                if (part.isEmpty() || part.length() > 3)
                    throw new IllegalArgumentException("IPv4 地址无效");
                int number = Integer.parseInt(part);
                if (number > 255) throw new IllegalArgumentException("IPv4 地址无效");
                normalized.add(Integer.toString(number));
            }
            return String.join(".", normalized);
        }
        String ascii = IDN.toASCII(host, IDN.USE_STD3_ASCII_RULES).toLowerCase(Locale.ROOT);
        if (ascii.isEmpty() || ascii.length() > 253 || ascii.contains(".."))
            throw new IllegalArgumentException("域名格式无效");
        return ascii;
    }

    static boolean isIp(String host) {
        return host.contains(":") || host.matches("[0-9]+(?:\\.[0-9]+){3}");
    }

    static boolean reservedProxyHost(String host) {
        try {
            String normalized = normalizeHost(host);
            // 127.0.0.1 作为网页目标时指向电脑，不能因手机代理也可监听它而禁止访问。
            return PROXY_HOST.equals(normalized);
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }

    static boolean usesComputer(String input) {
        String host = normalizeHost(input);
        if (isIp(host)) {
            try {
                byte[] bytes = InetAddress.getByName(host).getAddress();
                if (bytes.length == 4) {
                    int a = bytes[0] & 255, b = bytes[1] & 255;
                    return a == 127 || a == 10 || a == 172 && b >= 16 && b <= 31
                        || a == 192 && b == 168 || a == 169 && b == 254;
                }
                boolean loopback = bytes[15] == 1;
                for (int i = 0; i < 15; i++) loopback &= bytes[i] == 0;
                return loopback || (bytes[0] & 254) == 252
                    || (bytes[0] & 255) == 254 && (bytes[1] & 192) == 128;
            } catch (Exception invalid) { return false; }
        }
        if (!host.contains(".")) return true;
        for (String suffix : LOCAL_SUFFIXES)
            if (matchesDomain(host, suffix)) return true;
        return false;
    }

    private static boolean matchesDomain(String host, String domain) {
        if (domain.startsWith("*.")) {
            return host.endsWith(domain.substring(1));
        }
        return host.equals(domain) || host.endsWith("." + domain);
    }

    static String navigationUrl(String input) {
        if (input == null) throw new IllegalArgumentException("请输入网址或搜索内容");
        String text = input.trim();
        if (text.isEmpty() || text.length() > 8192 || text.matches("(?s).*[\\x00-\\x1f\\x7f].*"))
            throw new IllegalArgumentException("网址或搜索内容无效");
        if (isLocalFileInput(text))
            throw new IllegalArgumentException("本地文件请从远程会话的文件链接打开");
        boolean explicit = text.matches("(?i)^https?://.*");
        boolean hostPort = text.matches("^[^/\\s:]+:[0-9]+(?:[/?#].*)?$");
        if (!explicit && text.matches("^[A-Za-z][A-Za-z0-9+.-]*:.*") && !hostPort)
            throw new IllegalArgumentException("仅支持 HTTP 和 HTTPS 网址");
        if (!explicit && (text.matches("(?s).*\\s.*")
            || !hostPort && !text.contains(".") && !text.startsWith("[")
                && !text.equalsIgnoreCase("localhost"))) {
            try {
                return "https://www.baidu.com/s?wd=" + URLEncoder.encode(text, StandardCharsets.UTF_8.name());
            } catch (java.io.UnsupportedEncodingException impossible) {
                throw new AssertionError(impossible);
            }
        }
        try {
            URI parsed = new URI((explicit ? "" : "https://") + text.replace(" ", "%20"));
            if (parsed.getRawUserInfo() != null || parsed.getRawAuthority() == null)
                throw new IllegalArgumentException("网址不能包含账号密码");
            String authority = parsed.getRawAuthority();
            String rawHost;
            int port = -1;
            if (authority.startsWith("[")) {
                int end = authority.indexOf(']');
                if (end < 0) throw new IllegalArgumentException("IPv6 地址无效");
                rawHost = authority.substring(1, end);
                if (end + 1 < authority.length()) {
                    if (authority.charAt(end + 1) != ':') throw new IllegalArgumentException("端口无效");
                    port = Integer.parseInt(authority.substring(end + 2));
                }
            } else {
                int colon = authority.lastIndexOf(':');
                rawHost = colon < 0 ? authority : authority.substring(0, colon);
                if (colon >= 0) port = Integer.parseInt(authority.substring(colon + 1));
            }
            String host = normalizeHost(rawHost);
            if (port == 0 || port > 65535 || port < -1)
                throw new IllegalArgumentException("端口必须为 1 到 65535");
            // 无提示地拦截内部代理地址；setError(null) 同时清除地址栏错误图标。
            if (reservedProxyHost(host)) throw new IllegalArgumentException();
            String scheme = explicit ? parsed.getScheme().toLowerCase(Locale.ROOT)
                : usesComputer(host) || hostPort || port >= 0 ? "http" : "https";
            String targetHost = host.contains(":") ? "[" + host + "]" : host;
            String path = parsed.getRawPath();
            String result = scheme + "://" + targetHost + (port < 0 ? "" : ":" + port)
                + (path == null || path.isEmpty() ? "/" : path)
                + (parsed.getRawQuery() == null ? "" : "?" + parsed.getRawQuery())
                + (parsed.getRawFragment() == null ? "" : "#" + parsed.getRawFragment());
            return new URI(result).toASCIIString();
        } catch (Exception invalid) {
            if (invalid instanceof IllegalArgumentException) throw (IllegalArgumentException) invalid;
            throw new IllegalArgumentException("网址格式无效");
        }
    }

    static boolean isLocalFileInput(String input) {
        if (input == null) return false;
        String text = input.trim();
        return text.matches("(?i)^[a-z]:[\\\\/].*")
            || text.startsWith("\\\\")
            || text.startsWith("//")
            || (text.startsWith("/") && text.length() > 1)
            || text.matches("(?i)^file:(//)?[^\\s].*")
            || isRelativeLocalFileInput(text);
    }

    static boolean isRelativeLocalFileInput(String input) {
        if (input == null) return false;
        String text = input.trim();
        if (text.isEmpty() || text.length() > 8192 || text.contains("://")
            || text.indexOf('?') >= 0 || text.indexOf('#') >= 0
            || text.matches("(?s).*[\\s\\x00-\\x1f\\x7f].*")) return false;
        if ((text.startsWith("./") || text.startsWith(".\\")) && text.length() > 2) {
            return hasSafeRelativeSegments(text.substring(2));
        }
        boolean hasBackslash = text.indexOf('\\') >= 0;
        String normalized = text.replace('\\', '/');
        int slash = normalized.indexOf('/');
        if (slash > 0) {
            String first = normalized.substring(0, slash);
            // 首段含点（example.com / 192.168.1.1）、冒号（localhost:5173）或为 localhost 时一律视为网址主机，不误判为相对文件。
            if (first.contains(".") || first.contains(":") || "localhost".equalsIgnoreCase(first)) return false;
            if (!hasSafeRelativeSegments(normalized)) return false;
            return hasBackslash || RELATIVE_FILE_EXTENSIONS.contains(fileExtension(normalized));
        }
        if (normalized.contains(":")) return false;
        return hasSafeRelativeSegments(normalized) && SINGLE_SEGMENT_HTML_EXTENSIONS.contains(fileExtension(normalized));
    }

    private static boolean hasSafeRelativeSegments(String rawPath) {
        String normalized = rawPath.replace('\\', '/');
        String[] segments = normalized.split("/", -1);
        boolean hasReal = false;
        for (String segment : segments) {
            if (segment.isEmpty() || "..".equals(segment) || segment.contains(":")) return false;
            if (".".equals(segment)) continue;
            hasReal = true;
        }
        return hasReal;
    }

    private static String fileExtension(String normalizedPath) {
        int slash = normalizedPath.lastIndexOf('/');
        int dot = normalizedPath.lastIndexOf('.');
        if (dot <= slash + 1 || dot == normalizedPath.length() - 1) return "";
        return normalizedPath.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    static String workspaceViewThread(String serviceOrigin, String rawUrl) {
        WorkspaceDocumentClient.ParsedWorkspacePath parsed =
            WorkspaceDocumentClient.parseWorkspaceUrl(serviceOrigin, rawUrl);
        return parsed == null ? "" : parsed.threadId();
    }

    static String workspaceViewFile(String serviceOrigin, String rawUrl) {
        WorkspaceDocumentClient.ParsedWorkspacePath parsed =
            WorkspaceDocumentClient.parseWorkspaceUrl(serviceOrigin, rawUrl);
        return parsed == null ? "" : parsed.displayFilePath();
    }

    static boolean isWorkspaceViewUrl(String serviceOrigin, String rawUrl) {
        return WorkspaceDocumentClient.parseWorkspaceUrl(serviceOrigin, rawUrl) != null;
    }

    static String workspaceViewDisplay(String serviceOrigin, String rawUrl) {
        return workspaceViewFile(serviceOrigin, rawUrl);
    }

    static String workspaceViewUrl(String origin, String threadId, String input) {
        if (origin == null || threadId == null || threadId.isEmpty() || input == null)
            throw new IllegalArgumentException("本地文件地址无效");
        String path = input.trim().replace('\\', '/');
        if (path.matches("(?i)^file:(//)?[^\\s].*")) {
            Uri uri = Uri.parse(path);
            String host = uri.getHost();
            // AOSP Uri.parse("file:///...") 会将空 authority 解析为 ""（非 null），仅拒绝显式非 localhost 主机。
            if (host != null && !host.isEmpty() && !"localhost".equalsIgnoreCase(host))
                throw new IllegalArgumentException("本地文件地址无效");
            path = uri.isOpaque()
                ? (uri.getSchemeSpecificPart() == null ? "" : uri.getSchemeSpecificPart())
                : (uri.getPath() == null ? "" : uri.getPath());
        }
        if (path.startsWith("/") && path.length() > 2 && path.charAt(2) == ':')
            path = path.substring(1);
        // 与前端 localFileBrowserUrl 一致：保留 WSL UNC（// -> %2F%2F）与 Linux 绝对路径（/ -> %2F）的前导编码。
        String leading = "";
        if (path.startsWith("//")) {
            leading = "%2F%2F";
            path = path.substring(2);
        } else if (path.startsWith("/")) {
            leading = "%2F";
            path = path.substring(1);
        }
        String[] segments = path.split("/", -1);
        if (segments.length == 0 || path.isEmpty()) throw new IllegalArgumentException("本地文件地址无效");
        StringBuilder encoded = new StringBuilder(origin)
            .append("/api/workspace/view/").append(encodeSegment(threadId)).append('/').append(leading);
        boolean hasSegment = false;
        for (String segment : segments) {
            if (".".equals(segment) && leading.isEmpty()) continue;
            if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment))
                throw new IllegalArgumentException("本地文件地址无效");
            if (hasSegment) encoded.append('/');
            encoded.append(encodeSegment(segment));
            hasSegment = true;
        }
        if (!hasSegment) throw new IllegalArgumentException("本地文件地址无效");
        return encoded.toString();
    }

    private static String encodeSegment(String value) {
        try {
            return URLEncoder.encode(value, StandardCharsets.UTF_8.name())
                .replace("+", "%20");
        } catch (java.io.UnsupportedEncodingException impossible) {
            throw new AssertionError(impossible);
        }
    }
}
