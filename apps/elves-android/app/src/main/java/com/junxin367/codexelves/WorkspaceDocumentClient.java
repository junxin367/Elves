package com.junxin367.codexelves;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.net.Proxy;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import okhttp3.Call;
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
    private final Set<Call> currentCalls = new HashSet<>();
    // 单文件最多 4 MiB，同时读取正文的请求限制为 4 个；CSS、模块和图片不能互相取消。
    private final Semaphore readSlots = new Semaphore(4);
    private volatile boolean closed;

    record Document(int status, String reason, String mime, String encoding,
        Map<String, String> headers, byte[] bytes) { }

    /** 诊断仅携带受控阶段与长度，不包含请求头、文件路径或正文。 */
    static final class ReadFailure extends IOException {
        final String stage;
        final int status;
        final long expectedBytes, loadedBytes;

        ReadFailure(String stage, int status, long expectedBytes, long loadedBytes, IOException cause) {
            super("工作区文件读取失败", cause);
            this.stage = stage;
            this.status = status;
            this.expectedBytes = Math.max(0L, expectedBytes);
            this.loadedBytes = loadedBytes;
        }
    }

    WorkspaceDocumentClient() {
        http = new OkHttpClient.Builder()
            // 工作区文件是当前 Harness 的授权 API，直接访问已配对服务；
            // 不再经浏览器隧道让电脑重新访问自身公网入口，普通网页仍由 BrowserProxy 转发。
            .proxy(Proxy.NO_PROXY)
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
            .connectTimeout(15, TimeUnit.SECONDS).readTimeout(45, TimeUnit.SECONDS)
            .callTimeout(60, TimeUnit.SECONDS).build();
    }

    record ParsedWorkspacePath(String threadId, String leading, List<String> segments) {
        String displayFilePath() {
            String prefix = "%2F%2F".equals(leading) ? "//" : "%2F".equals(leading) ? "/" : "";
            return prefix + String.join("/", segments);
        }
    }

    static ParsedWorkspacePath parseWorkspaceRawPath(String rawPath) {
        String prefix = "/api/workspace/view/";
        if (rawPath == null || !rawPath.startsWith(prefix)) return null;
        String rest = rawPath.substring(prefix.length());
        int slash = rest.indexOf('/');
        if (slash <= 0 || slash == rest.length() - 1) return null;
        String threadId = rest.substring(0, slash);
        if (!threadId.matches("[A-Za-z0-9_-]{1,120}")) return null;
        String rawTail = rest.substring(slash + 1);
        // 保留 WSL UNC（%2F%2F）与 Linux 绝对路径（%2F）的前导编码斜杠，避免 URI.getPath() 先解码产生空段而被误拒。
        String leading = "";
        if (rawTail.regionMatches(true, 0, "%2F%2F", 0, 6)) {
            leading = "%2F%2F";
            rawTail = rawTail.substring(6);
        } else if (rawTail.regionMatches(true, 0, "%2F", 0, 3)) {
            leading = "%2F";
            rawTail = rawTail.substring(3);
        }
        if (rawTail.isEmpty()) return null;
        String[] parts = rawTail.split("/", -1);
        List<String> segments = new ArrayList<>(parts.length);
        for (String part : parts) {
            String decoded = decodeSegment(part);
            if (decoded == null || decoded.isEmpty() || ".".equals(decoded) || "..".equals(decoded)
                || decoded.indexOf('/') >= 0 || decoded.indexOf('\\') >= 0
                || decoded.matches("(?s).*[\\x00-\\x1f\\x7f].*")) return null;
            segments.add(decoded);
        }
        return new ParsedWorkspacePath(threadId, leading, Collections.unmodifiableList(segments));
    }

    static ParsedWorkspacePath parseWorkspaceUrl(String serviceOrigin, String target) {
        try {
            URI origin = new URI(serviceOrigin), uri = new URI(target);
            if (!sameOrigin(origin, uri) || uri.getRawUserInfo() != null || uri.getRawQuery() != null) return null;
            return parseWorkspaceRawPath(uri.getRawPath());
        } catch (Exception invalid) { return null; }
    }

    static String decodeSegment(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        ByteArrayOutputStream out = new ByteArrayOutputStream(raw.length());
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            if (ch == '%') {
                if (i + 2 >= raw.length()) return null;
                int hi = Character.digit(raw.charAt(i + 1), 16);
                int lo = Character.digit(raw.charAt(i + 2), 16);
                if (hi < 0 || lo < 0) return null;
                out.write((hi << 4) | lo);
                i += 2;
            } else {
                // 按码点编码未转义字符，避免拆断增补平面 Unicode（如 Emoji 代理对）。
                int cp = raw.codePointAt(i);
                byte[] utf8 = new String(Character.toChars(cp)).getBytes(StandardCharsets.UTF_8);
                out.write(utf8, 0, utf8.length);
                i += Character.charCount(cp) - 1;
            }
        }
        try {
            return StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(out.toByteArray()))
                .toString();
        } catch (CharacterCodingException invalid) {
            return null;
        }
    }

    static boolean isWorkspaceDocument(String serviceOrigin, String target) {
        return parseWorkspaceUrl(serviceOrigin, target) != null;
    }

    static boolean matches(String serviceOrigin, String approvedUrl, String target,
        String method, boolean mainFrame) {
        if (!mainFrame || !"GET".equals(method) || approvedUrl == null) return false;
        ParsedWorkspacePath approved = parseWorkspaceUrl(serviceOrigin, approvedUrl);
        ParsedWorkspacePath actual = parseWorkspaceUrl(serviceOrigin, target);
        // 片段不参与 HTTP 文件身份；直接按 (threadId, leading, segments) 结构化比对，避免段内 %2F 与前导 %2F 拼接碰撞。
        return approved != null && approved.equals(actual);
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
        cancel();
        return read(serviceOrigin, target, cookie, userAgent, stillAuthorized);
    }

    Document loadPreview(WorkspacePreview preview, String browserUrl, String cookie,
        String userAgent, BooleanSupplier stillAuthorized) throws IOException {
        if (!preview.accepts(browserUrl, "GET")) throw new IOException("文件资源不属于当前预览目录");
        return read(preview.serviceOrigin, preview.sourceUrl(browserUrl), cookie, userAgent, stillAuthorized);
    }

    private Document read(String serviceOrigin, String target, String cookie,
        String userAgent, BooleanSupplier stillAuthorized) throws IOException {
        // 用户要求两种刷新都能读取原文件。授权来自原生会话，不能沿用沙箱页面的 Origin:null、
        // 丢失的 SameSite Cookie 或页面提供的请求头；预览资源只能由目录映射生成文件接口地址。
        Request.Builder request = new Request.Builder().url(target).get()
            .header("Cookie", cookie).header("Origin", serviceOrigin)
            .header("Accept-Encoding", "identity").header("Cache-Control", "no-cache")
            .header("skip_zrok_interstitial", "true");
        if (userAgent != null && !userAgent.isEmpty()) request.header("User-Agent", userAgent);
        long expected = generation.get();
        Call call = http.newCall(request.build());
        boolean acquired = false;
        String stage = "document-request";
        int status = 0;
        long expectedBytes = 0L, loadedBytes = 0L;
        try {
            acquireReadSlot(expected, stillAuthorized);
            acquired = true;
            synchronized (this) {
                checkCurrent(expected, stillAuthorized);
                currentCalls.add(call);
            }
            try (Response response = authorizedCall(call, expected, stillAuthorized).execute()) {
                stage = "document-response";
                status = response.code();
                // 文件接口没有重定向契约；不能让设备 Cookie 随跳转进入其他文件或站点。
                if (response.code() >= 300 && response.code() < 400)
                    throw new IOException("工作区文件接口没有返回完整文件");
                ResponseBody body = response.body();
                if (body == null) throw new IOException("工作区文件响应没有正文");
                expectedBytes = body.contentLength();
                String coding = response.header("Content-Encoding", "identity");
                if (!"identity".equalsIgnoreCase(coding)) throw new IOException("工作区文件响应编码不受支持");
                if (body.contentLength() > MAX_BYTES) throw new IOException("浏览器文件超过 4 MiB");
                stage = "document-body";
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                try (InputStream stream = body.byteStream()) {
                    byte[] buffer = new byte[8192];
                    for (int count; (count = stream.read(buffer)) != -1;) {
                        if (bytes.size() + count > MAX_BYTES) throw new IOException("浏览器文件超过 4 MiB");
                        bytes.write(buffer, 0, count);
                        loadedBytes = bytes.size();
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
                stage = "document-policy";
                List<String> cspHeaders = response.headers("Content-Security-Policy");
                if (("text/html".equals(mime) || "application/xhtml+xml".equals(mime))
                    && !hasIsolatedHtmlPolicy(cspHeaders))
                    throw new IOException("电脑端尚未提供工作区 HTML 隔离策略，请更新后重试");
                if (("image/svg+xml".equals(mime) || "application/xml".equals(mime) || "text/xml".equals(mime))
                    && !hasSandboxedNonScriptPolicy(cspHeaders))
                    throw new IOException("电脑端尚未提供工作区 SVG/XML 无脚本隔离策略，请更新后重试");
                stage = "document-authorization";
                checkCurrent(expected, stillAuthorized);
                return new Document(response.code(), response.message().isEmpty() ? "Response" : response.message(),
                    mime, encoding, headers, bytes.toByteArray());
            }
        } catch (IOException failure) {
            throw new ReadFailure(stage, status, expectedBytes, loadedBytes, failure);
        } finally {
            synchronized (this) { currentCalls.remove(call); }
            if (acquired) readSlots.release();
        }
    }

    private void acquireReadSlot(long expected, BooleanSupplier stillAuthorized) throws IOException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        try {
            while (true) {
                checkCurrent(expected, stillAuthorized);
                if (readSlots.tryAcquire(100, TimeUnit.MILLISECONDS)) return;
                if (System.nanoTime() >= deadline) throw new java.net.SocketTimeoutException("文件资源等待超时");
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new InterruptedIOException("文件资源读取已中断");
        }
    }

    private static boolean hasSandboxedNonScriptPolicy(java.util.List<String> values) {
        for (String value : values) {
            for (String policy : value.split(",")) {
                for (String directive : policy.split(";")) {
                    String normalized = directive.trim().toLowerCase(Locale.ROOT);
                    if (!normalized.matches("sandbox(?:\\s.*)?")) continue;
                    List<String> tokens = java.util.Arrays.asList(normalized.split("\\s+"));
                    if (!tokens.contains("allow-same-origin") && !tokens.contains("allow-scripts")) return true;
                    break;
                }
            }
        }
        return false;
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
        if (closed || expected != generation.get()) throw new InterruptedIOException("文件读取已取消");
        if (!stillAuthorized.getAsBoolean()) throw new SecurityException("文件读取授权已失效");
    }

    private Call authorizedCall(Call call, long expected, BooleanSupplier stillAuthorized) throws IOException {
        checkCurrent(expected, stillAuthorized);
        return call;
    }

    synchronized void cancel() {
        generation.incrementAndGet();
        for (Call call : currentCalls) call.cancel();
        currentCalls.clear();
    }

    @Override public void close() {
        closed = true;
        cancel();
        http.connectionPool().evictAll();
        http.dispatcher().executorService().shutdown();
    }
}
