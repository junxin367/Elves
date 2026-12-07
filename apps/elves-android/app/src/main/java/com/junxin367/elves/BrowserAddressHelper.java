package com.junxin367.elves;

import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 浏览器地址栏与文本格式化纯工具方法（无 Android 依赖，可独立单测）。
 */
final class BrowserAddressHelper {
    private static final Pattern PORT_SCHEME_ONLY =
        Pattern.compile("^https?://$", Pattern.CASE_INSENSITIVE);
    private static final Pattern PORT_SCHEME_URL =
        Pattern.compile("^(https?://(?:\\[[^\\]]+\\]|[^/:?#\\s]+))(?::\\d*)?([/?#]\\S*)?$", Pattern.CASE_INSENSITIVE);
    private static final Pattern PORT_BARE_HOST =
        Pattern.compile("^(\\[[^\\]]+\\]|[^/:?#\\s]+)(?::\\d*)?([/?#]\\S*)?$");

    private BrowserAddressHelper() { }

    static String applyPortSuffix(String current, String portToken) {
        String trimmed = current == null ? "" : current.trim();
        if (trimmed.isEmpty()) return "http://localhost" + portToken;
        if (PORT_SCHEME_ONLY.matcher(trimmed).matches()) return trimmed + "localhost" + portToken;
        Matcher withScheme = PORT_SCHEME_URL.matcher(trimmed);
        if (withScheme.matches()) {
            String tail = withScheme.group(2);
            return withScheme.group(1) + portToken + (tail == null ? "" : tail);
        }
        if (!trimmed.contains("://")) {
            Matcher bareHost = PORT_BARE_HOST.matcher(trimmed);
            if (bareHost.matches()) {
                String tail = bareHost.group(2);
                return "http://" + bareHost.group(1) + portToken + (tail == null ? "" : tail);
            }
        }
        return trimmed + portToken;
    }

    static String buildCurlCommand(String rawMethodInput, String url, String requestBody) {
        String rawMethod = rawMethodInput == null ? "" : rawMethodInput.trim().toUpperCase(Locale.ROOT);
        String method = rawMethod.matches("[A-Z][A-Z0-9-]{0,23}") ? rawMethod : "GET";
        StringBuilder sb = new StringBuilder("curl -X ");
        sb.append(method);
        if (requestBody != null && !requestBody.isEmpty()) {
            // 使用 --data-raw 避免以 '@' 开头时触发 curl 读取本机文件。
            String safeBody = requestBody.replace("\0", "").replace("'", "'\\''");
            sb.append(" --data-raw '").append(safeBody).append("'");
        }
        String safeUrl = (url == null ? "" : url).replace("\0", "").replace("'", "'\\''");
        sb.append(" -- '").append(safeUrl).append("'");
        return sb.toString();
    }

    static String firstGlyph(String value) {
        if (value == null || value.isEmpty()) return "W";
        int codePoint = value.codePointAt(0);
        return new String(Character.toChars(codePoint)).toUpperCase(Locale.ROOT);
    }
}
