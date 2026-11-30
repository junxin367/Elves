package com.junxin367.codexelves;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import okhttp3.Call;
import okhttp3.Credentials;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/** 已由原生导航批准的工作区主文档读取；不向页面脚本或子资源提供设备凭据。 */
final class WorkspaceDocumentClient implements AutoCloseable {
    // 与 Harness workspace.rs 的浏览器文件 4 MiB 上限同步；先读完整并复核授权，再交给 WebView。
    private static final int MAX_BYTES = 4 * 1024 * 1024;
    private final AtomicLong generation = new AtomicLong();
    private final OkHttpClient http;
    private Call currentCall;

    record Document(int status, String reason, String mime, String encoding,
        Map<String, String> headers, byte[] bytes) { }

    WorkspaceDocumentClient(String proxyHost, int proxyPort, String proxyPassword) {
        String proxyCredential = Credentials.basic(BrowserProxy.USER, proxyPassword);
        http = new OkHttpClient.Builder()
            .proxy(new Proxy(Proxy.Type.HTTP, new InetSocketAddress(proxyHost, proxyPort)))
            .proxyAuthenticator((route, response) -> response.request().header("Proxy-Authorization") != null
                ? null : response.request().newBuilder().header("Proxy-Authorization", proxyCredential).build())
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
            .connectTimeout(15, TimeUnit.SECONDS).readTimeout(45, TimeUnit.SECONDS)
            .callTimeout(60, TimeUnit.SECONDS).build();
    }

    static boolean isWorkspaceDocument(String serviceOrigin, String target) {
        try {
            URI origin = new URI(serviceOrigin), uri = new URI(target);
            String prefix = "/api/workspace/view/", path = uri.getPath();
            if (!sameOrigin(origin, uri) || uri.getRawUserInfo() != null || uri.getRawQuery() != null
                || path == null || !path.startsWith(prefix)) return false;
            String rest = path.substring(prefix.length());
            int slash = rest.indexOf('/');
            if (slash <= 0 || slash == rest.length() - 1
                || !rest.substring(0, slash).matches("[A-Za-z0-9_-]{1,120}")) return false;
            for (String part : rest.substring(slash + 1).split("/", -1)) {
                if (part.isEmpty() || ".".equals(part) || "..".equals(part)
                    || part.matches("(?s).*[\\\\\\x00-\\x1f\\x7f].*")) return false;
            }
            return true;
        } catch (Exception invalid) { return false; }
    }

    static boolean matches(String serviceOrigin, String approvedUrl, String target,
        String method, boolean mainFrame) {
        if (!mainFrame || !"GET".equals(method) || approvedUrl == null
            || !isWorkspaceDocument(serviceOrigin, approvedUrl)
            || !isWorkspaceDocument(serviceOrigin, target)) return false;
        try {
            // 片段不参与 HTTP 文件身份；百分号编码的等价路径仍是同一原生批准的文件。
            return new URI(approvedUrl).getPath().equals(new URI(target).getPath());
        } catch (Exception invalid) { return false; }
    }

    private static boolean sameOrigin(URI first, URI second) {
        String scheme = first.getScheme();
        if (!("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))
            || !scheme.equalsIgnoreCase(second.getScheme()) || first.getHost() == null
            || second.getHost() == null || !first.getHost().equalsIgnoreCase(second.getHost())) return false;
        int defaultPort = "https".equalsIgnoreCase(scheme) ? 443 : 80;
        return (first.getPort() < 0 ? defaultPort : first.getPort())
            == (second.getPort() < 0 ? defaultPort : second.getPort());
    }

    Document load(String serviceOrigin, String approvedUrl, String target, String cookie,
        String userAgent, BooleanSupplier stillAuthorized) throws IOException {
        if (!matches(serviceOrigin, approvedUrl, target, "GET", true))
            throw new IOException("文件读取目标不属于已打开的工作区文件");
        // 用户要求两种刷新都能读取原文件。授权来自原生会话，不能沿用沙箱页面的 Origin:null、
        // 丢失的 SameSite Cookie 或页面提供的请求头；仍经过同一个电脑网络代理。
        Request.Builder request = new Request.Builder().url(target).get()
            .header("Cookie", cookie).header("Origin", serviceOrigin)
            .header("Accept-Encoding", "identity").header("Cache-Control", "no-cache")
            // BrowserProxy 的普通 HTTP 隧道只处理一次请求；客户端也必须禁止复用该连接。
            .header("Connection", "close");
        if (userAgent != null && !userAgent.isEmpty()) request.header("User-Agent", userAgent);
        long expected;
        Call call;
        synchronized (this) {
            expected = generation.incrementAndGet();
            if (currentCall != null) currentCall.cancel();
            call = http.newCall(request.build());
            currentCall = call;
        }
        try (Response response = authorizedCall(call, expected, stillAuthorized).execute()) {
            // 文件接口没有重定向契约；不能让设备 Cookie 随跳转进入其他文件或站点。
            if (response.code() >= 300 && response.code() < 400)
                throw new IOException("工作区文件接口没有返回完整文件");
            ResponseBody body = response.body();
            if (body == null) throw new IOException("工作区文件响应没有正文");
            String coding = response.header("Content-Encoding", "identity");
            if (!"identity".equalsIgnoreCase(coding)) throw new IOException("工作区文件响应编码不受支持");
            if (body.contentLength() > MAX_BYTES) throw new IOException("浏览器文件超过 4 MiB");
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            try (InputStream stream = body.byteStream()) {
                byte[] buffer = new byte[8192];
                for (int count; (count = stream.read(buffer)) != -1;) {
                    if (bytes.size() + count > MAX_BYTES) throw new IOException("浏览器文件超过 4 MiB");
                    bytes.write(buffer, 0, count);
                }
            }
            MediaType type = body.contentType();
            String mime = type == null ? "application/octet-stream" : type.type() + "/" + type.subtype();
            String encoding = type == null ? "UTF-8" : type.charset(StandardCharsets.UTF_8).name();
            Map<String, String> headers = new LinkedHashMap<>();
            for (String name : response.headers().names()) {
                String lower = name.toLowerCase(Locale.ROOT);
                if ("connection".equals(lower) || "keep-alive".equals(lower) || "transfer-encoding".equals(lower)
                    || "proxy-authenticate".equals(lower) || "set-cookie".equals(lower)) continue;
                headers.put(name, String.join(", ", response.headers(name)));
            }
            if ("text/html".equals(mime)
                && !hasIsolatedHtmlPolicy(response.headers("Content-Security-Policy")))
                throw new IOException("电脑端尚未提供工作区 HTML 隔离策略，请更新后重试");
            checkCurrent(expected, stillAuthorized);
            return new Document(response.code(), response.message().isEmpty() ? "Response" : response.message(),
                mime, encoding, headers, bytes.toByteArray());
        } finally {
            synchronized (this) { if (currentCall == call) currentCall = null; }
        }
    }

    private static boolean hasIsolatedHtmlPolicy(java.util.List<String> values) {
        for (String value : values) {
            for (String policy : value.split(",")) {
                for (String directive : policy.split(";")) {
                    String normalized = directive.trim().toLowerCase(Locale.ROOT);
                    if (!normalized.matches("sandbox(?:\\s.*)?")) continue;
                    if (!java.util.Arrays.asList(normalized.split("\\s+")).contains("allow-same-origin")) return true;
                    // 同一策略内浏览器只采用首个同名指令，不能用后续 sandbox 误判为已隔离。
                    break;
                }
            }
        }
        return false;
    }

    private void checkCurrent(long expected, BooleanSupplier stillAuthorized) throws IOException {
        if (expected != generation.get()) throw new InterruptedIOException("文件读取已取消");
        if (!stillAuthorized.getAsBoolean()) throw new SecurityException("文件读取授权已失效");
    }

    private Call authorizedCall(Call call, long expected, BooleanSupplier stillAuthorized) throws IOException {
        checkCurrent(expected, stillAuthorized);
        return call;
    }

    synchronized void cancel() {
        generation.incrementAndGet();
        if (currentCall != null) currentCall.cancel();
        currentCall = null;
    }

    @Override public void close() {
        cancel();
        http.connectionPool().evictAll();
        http.dispatcher().executorService().shutdown();
    }
}
