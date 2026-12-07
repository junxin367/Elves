"""在所选 WSL 用户内原子更新 Claude 设置，不返回配置内容或凭据。"""
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile

MAX_BYTES = 2 * 1024 * 1024
MAX_REQUEST_BYTES = 256 * 1024
MODES = {"", "default", "manual", "acceptEdits", "plan", "bypassPermissions", "dontAsk", "auto"}
# 用户要求为所属 CLI 已确认的额外布尔项提供设置；与 instance_settings 的能力探测和固定定义同步。
EXTRA_BOOLEAN_SETTINGS = {
    "syncClaudeAiSkills", "syncClaudeAiPlugins", "disableBundledSkills",
    "skipDangerousModePermissionPrompt", "switchModelsOnFlag",
}


class ConfigError(Exception):
    def __init__(self, code, message):
        self.code = code
        self.message = message


def read_file(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return "", None
    if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES or info.st_uid != os.getuid():
        raise ConfigError(403, "Claude 配置必须为当前 WSL 用户拥有的不超过 2 MiB 的普通文件")
    raw = path.read_bytes()
    if len(raw) > MAX_BYTES:
        raise ConfigError(413, "Claude 配置超过 2 MiB")
    try:
        return raw.decode("utf-8"), info
    except UnicodeDecodeError:
        raise ConfigError(422, "Claude 配置需要使用 UTF-8 编码") from None


def revision(text, info):
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    return hashlib.sha256(f"{str(info is not None).lower()}:{digest}".encode("utf-8")).hexdigest()


def update(path, changes, expected):
    if not path.is_absolute() or path.name != "settings.json":
        raise ConfigError(400, "Claude 配置路径无效")
    if not isinstance(changes, dict) or not 1 <= len(changes) <= 3:
        raise ConfigError(400, "只允许修改已支持的 Claude 设置")
    if set(changes) == {"awaySummaryEnabled"}:
        if type(changes["awaySummaryEnabled"]) is not bool:
            raise ConfigError(400, "回顾开关必须为布尔值")
    elif set(changes) == {"permissionMode"}:
        if not isinstance(changes["permissionMode"], str) or changes["permissionMode"] not in MODES:
            raise ConfigError(400, "Claude 权限模式无效")
    elif set(changes) == {"autoCompactPercent"}:
        # 用户要求三端统一用百分比设置自动压缩阈值（50～98%），Claude 直接写入原生 env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE。
        value = changes["autoCompactPercent"]
        if value is not None and (type(value) is not int or not 50 <= value <= 98):
            raise ConfigError(400, "Claude 自动压缩阈值必须为 50～98 的整数，或留空使用原生默认")
    elif set(changes) == {"contextWindow"}:
        # 用户确认 Claude 上下文大小写入原生 env.CLAUDE_CODE_AUTO_COMPACT_WINDOW（≥ 100,000 Token，留空恢复原生默认）。
        value = changes["contextWindow"]
        if value is not None and (type(value) is not int or not 100_000 <= value <= 10_000_000):
            raise ConfigError(400, "Claude 上下文大小必须为 100000～10000000 的整数，或留空使用原生默认")
    elif set(changes) == {"promptCacheTtl"}:
        # 用户要求在缓存与压缩中开放 Claude 缓存时间，读写 env.CLAUDE_CODE_PROMPT_CACHE_TTL（5m / 1h / 留空恢复默认）。
        value = changes["promptCacheTtl"]
        if value is not None and value not in {"5m", "1h"}:
            raise ConfigError(400, "Claude 缓存时间仅支持 5m、1h 或留空使用原生默认")
    elif set(changes) == {"disableAutoUpdate"}:
        # 用户要求（2026-12-06）：在「设置 → 会话实例」支持按实例禁用自动升级，
        # Claude 写入原生 env.DISABLE_AUTOUPDATER = "1"（关闭开关时移除该键恢复原生默认）。
        if type(changes["disableAutoUpdate"]) is not bool:
            raise ConfigError(400, "禁用自动升级开关必须为布尔值")
    elif set(changes) == {"apiSettings"}:
        # 用户要求仅本机端可在会话实例 API 设置页更新 Claude 网关、鉴权方式、4 档原生角色槽位及自定义 modelPicker，
        # 同时保留原文件其他设置和权限。
        api = changes["apiSettings"]
        allowed_keys = {
            "url", "key", "authMode", "roles",
            "pickerOptions", "availableModels", "fallbackModel",
        }
        if not isinstance(api, dict) or not {"url", "key"} <= set(api) <= allowed_keys:
            raise ConfigError(400, "Claude API 设置参数无效")
        url = api["url"]
        key = api["key"]
        auth_mode = api.get("authMode", "auth_token")
        if auth_mode not in {"auth_token", "api_key"}:
            raise ConfigError(400, "Claude 鉴权方式无效")
        if (
            not isinstance(url, str)
            or not (1 <= len(url.strip()) <= 2048)
            or not url.strip().lower().startswith(("http://", "https://"))
            or any(ord(char) < 32 for char in url)
        ):
            raise ConfigError(400, "API 请求地址必须为有效的 http 或 https URL")
        if (
            not isinstance(key, str)
            or not (1 <= len(key.strip()) <= 4096)
            or any(ord(char) < 32 for char in key)
        ):
            raise ConfigError(400, "API Key 不能为空且不能包含控制字符")
        if "roles" in api:
            roles = api["roles"]
            if not isinstance(roles, dict) or not set(roles) <= {"sonnet", "opus", "fable", "haiku"}:
                raise ConfigError(400, "Claude 角色模型映射参数无效")
            for entry in roles.values():
                if not isinstance(entry, dict) or not set(entry) <= {"model", "name"}:
                    raise ConfigError(400, "Claude 角色模型映射项无效")
                model_val = entry.get("model", "")
                name_val = entry.get("name", "")
                if (
                    not isinstance(model_val, str)
                    or not (1 <= len(model_val.strip()) <= 210)
                    or any(ord(char) < 32 for char in model_val)
                ):
                    raise ConfigError(400, "Claude 角色模型 ID 无效")
                if (
                    not isinstance(name_val, str)
                    or len(name_val.strip()) > 120
                    or any(ord(char) < 32 for char in name_val)
                ):
                    raise ConfigError(400, "Claude 角色模型显示名无效")
        if "pickerOptions" in api:
            options = api["pickerOptions"]
            if not isinstance(options, list) or not (1 <= len(options) <= 128):
                raise ConfigError(400, "Claude modelPicker 列表无效")
            for opt in options:
                if not isinstance(opt, dict) or not {"model"} <= set(opt) <= {"model", "label"}:
                    raise ConfigError(400, "Claude modelPicker 条目无效")
                model_val = opt["model"]
                label_val = opt.get("label", "")
                if (
                    not isinstance(model_val, str)
                    or not (1 <= len(model_val.strip()) <= 210)
                    or any(ord(char) < 32 for char in model_val)
                ):
                    raise ConfigError(400, "Claude modelPicker 模型 ID 无效")
                if (
                    not isinstance(label_val, str)
                    or len(label_val.strip()) > 120
                    or any(ord(char) < 32 for char in label_val)
                ):
                    raise ConfigError(400, "Claude modelPicker 菜单显示名无效")
        if "availableModels" in api:
            avail = api["availableModels"]
            if (
                not isinstance(avail, list)
                or not (1 <= len(avail) <= 128)
                or any(
                    not isinstance(m, str)
                    or not (1 <= len(m.strip()) <= 200)
                    or any(ord(char) < 32 for char in m)
                    for m in avail
                )
            ):
                raise ConfigError(400, "Claude availableModels 列表无效")
        if "fallbackModel" in api:
            fb = api["fallbackModel"]
            if (
                not isinstance(fb, str)
                or len(fb.strip()) > 200
                or any(ord(char) < 32 for char in fb)
            ):
                raise ConfigError(400, "Claude 兜底模型 ID 无效")
    elif set(changes) <= {"awaySummaryEnabled", "promptSuggestionEnabled", "disableAllHooks", "model"} | EXTRA_BOOLEAN_SETTINGS:
        # 用户要求常规设置按所属实例保存；原生配置仅开放已核对的键，不能接收任意 JSON 配置写入。
        for key, value in changes.items():
            if key == "awaySummaryEnabled":
                valid = type(value) is bool
            elif key in {"promptSuggestionEnabled", "disableAllHooks"} | EXTRA_BOOLEAN_SETTINGS:
                valid = value is None or type(value) is bool
            else:
                valid = value is None or (isinstance(value, str) and 0 < len(value) <= 200
                                          and not any(ord(char) < 32 for char in value))
            if not valid:
                raise ConfigError(400, "Claude 实例设置值无效")
    else:
        raise ConfigError(400, "不支持的 Claude 设置")
    text, info = read_file(path)
    if revision(text, info) != expected:
        raise ConfigError(409, "实例配置已变化，请重新读取后再保存")
    if info and not stat.S_IMODE(info.st_mode) & 0o222:
        raise ConfigError(403, "实例配置文件为只读，未修改原文件")
    try:
        document = json.loads(text.lstrip("\ufeff")) if text.strip() else {}
    except ValueError:
        raise ConfigError(422, "Claude 配置格式无效，未覆盖原文件") from None
    if not isinstance(document, dict):
        raise ConfigError(422, "Claude 配置必须为 JSON 对象")
    if set(changes) == {"awaySummaryEnabled"}:
        if "awaySummaryEnabled" in document and type(document["awaySummaryEnabled"]) is not bool:
            raise ConfigError(422, "Claude 离开期间回顾配置必须为布尔值")
        document["awaySummaryEnabled"] = changes["awaySummaryEnabled"]
    elif "permissionMode" in changes:
        permissions = document.setdefault("permissions", {})
        if not isinstance(permissions, dict):
            raise ConfigError(422, "Claude permissions 配置格式无效")
        if changes["permissionMode"]:
            permissions["defaultMode"] = changes["permissionMode"]
        else:
            permissions.pop("defaultMode", None)
    elif "autoCompactPercent" in changes:
        value = changes["autoCompactPercent"]
        if value is None:
            if "env" in document:
                env = document["env"]
                if not isinstance(env, dict):
                    raise ConfigError(422, "Claude env 配置格式无效，未覆盖原文件")
                env.pop("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", None)
                if not env:
                    document.pop("env", None)
        else:
            env = document.setdefault("env", {})
            if not isinstance(env, dict):
                raise ConfigError(422, "Claude env 配置格式无效，未覆盖原文件")
            env["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"] = str(value)
    elif "contextWindow" in changes:
        value = changes["contextWindow"]
        if value is None:
            if "env" in document:
                env = document["env"]
                if not isinstance(env, dict):
                    raise ConfigError(422, "Claude env 配置格式无效，未覆盖原文件")
                env.pop("CLAUDE_CODE_AUTO_COMPACT_WINDOW", None)
                if not env:
                    document.pop("env", None)
        else:
            env = document.setdefault("env", {})
            if not isinstance(env, dict):
                raise ConfigError(422, "Claude env 配置格式无效，未覆盖原文件")
            env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"] = str(value)
    elif "promptCacheTtl" in changes:
        value = changes["promptCacheTtl"]
        # 清理顶层同名 promptCacheTtl，防止清空 env 后旧顶层键继续生效。
        document.pop("promptCacheTtl", None)
        if value is None:
            if "env" in document:
                env = document["env"]
                if not isinstance(env, dict):
                    raise ConfigError(422, "Claude env 配置格式无效，未覆盖原文件")
                env.pop("CLAUDE_CODE_PROMPT_CACHE_TTL", None)
                if not env:
                    document.pop("env", None)
        else:
            env = document.setdefault("env", {})
            if not isinstance(env, dict):
                raise ConfigError(422, "Claude env 配置格式无效，未覆盖原文件")
            env["CLAUDE_CODE_PROMPT_CACHE_TTL"] = value
    elif "disableAutoUpdate" in changes:
        disabled = changes["disableAutoUpdate"]
        if not disabled:
            if "env" in document:
                env = document["env"]
                if not isinstance(env, dict):
                    raise ConfigError(422, "Claude env 配置格式无效，未覆盖原文件")
                env.pop("DISABLE_AUTOUPDATER", None)
                if not env:
                    document.pop("env", None)
        else:
            env = document.setdefault("env", {})
            if not isinstance(env, dict):
                raise ConfigError(422, "Claude env 配置格式无效，未覆盖原文件")
            env["DISABLE_AUTOUPDATER"] = "1"
    elif "apiSettings" in changes:
        api = changes["apiSettings"]
        env = document.setdefault("env", {})
        if not isinstance(env, dict):
            raise ConfigError(422, "Claude env 配置格式无效，未覆盖原文件")
        env["ANTHROPIC_BASE_URL"] = api["url"].strip()
        auth_mode = api.get("authMode", "auth_token")
        if auth_mode == "api_key":
            env["ANTHROPIC_API_KEY"] = api["key"].strip()
            env.pop("ANTHROPIC_AUTH_TOKEN", None)
        else:
            env["ANTHROPIC_AUTH_TOKEN"] = api["key"].strip()
            # 清理冲突的 ANTHROPIC_API_KEY，避免旧 Key 覆盖或导致双重鉴权头。
            env.pop("ANTHROPIC_API_KEY", None)
        # 清理已弃用的旧小型快速模型键，统一由 ANTHROPIC_DEFAULT_HAIKU_MODEL 承接后台与子 agent。
        env.pop("ANTHROPIC_SMALL_FAST_MODEL", None)
        role_env_map = {
            "sonnet": ("ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME"),
            "opus": ("ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"),
            "fable": ("ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME"),
            "haiku": ("ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME"),
        }
        roles = api.get("roles")
        if isinstance(roles, dict):
            for role_id, (model_key, name_key) in role_env_map.items():
                entry = roles.get(role_id)
                if not isinstance(entry, dict):
                    continue
                model_val = entry.get("model", "").strip()
                name_val = entry.get("name", "").strip()
                if model_val:
                    env[model_key] = model_val
                if name_val:
                    env[name_key] = name_val
                else:
                    env.pop(name_key, None)
        avail = api.get("availableModels")
        fallback = api.get("fallbackModel", "").strip()
        if isinstance(avail, list):
            avail_clean = [m.strip() for m in avail if m.strip()]
            avail_lower = {m.lower() for m in avail_clean}
            def _strip_1m(val):
                s = val.strip()
                return s[:-4].strip() if len(s) >= 4 and s[-4:].lower() == "[1m]" else s
            # 用户要求（2026-12-06）：「显示模型」列表中同一模型只出现一次。与 Rust 端 update_claude_api_config_text 保持一致：
            # 默认模型不在新白名单内时换成兜底模型；仍在白名单内但与 modelPicker 里同一模型的 `[1m]` 写法不一致时，
            # 对齐到 picker 精确 id，否则 CLI 会把裸 id 当作额外的 Custom 模型多出一条。
            picker_exact = {}
            for opt in api.get("pickerOptions") or []:
                raw = opt["model"].strip()
                picker_exact[_strip_1m(raw).lower()] = raw

            def _reconcile_default(existing):
                if _strip_1m(existing).lower() not in avail_lower:
                    return fallback or None
                exact = picker_exact.get(_strip_1m(existing).lower())
                return exact if exact and exact != existing.strip() else None

            for legacy_key in ("ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_MODEL"):
                existing = env.get(legacy_key)
                if isinstance(existing, str):
                    replacement = _reconcile_default(existing)
                    if replacement is not None:
                        env[legacy_key] = replacement
            existing_top = document.get("model")
            if isinstance(existing_top, str):
                replacement = _reconcile_default(existing_top)
                if replacement is not None:
                    document["model"] = replacement
            document["availableModels"] = avail_clean
        picker_options = api.get("pickerOptions")
        if isinstance(picker_options, list):
            cleaned_options = []
            for opt in picker_options:
                item = {"model": opt["model"].strip()}
                label = opt.get("label", "").strip()
                if label:
                    item["label"] = label
                cleaned_options.append(item)
            document["modelPicker"] = {
                "replaceBuiltInOptions": True,
                "options": cleaned_options,
            }
    else:
        for key, value in changes.items():
            if value is None:
                document.pop(key, None)
            else:
                document[key] = value
    ending = "\r\n" if "\r\n" in text else "\n"
    output = json.dumps(document, ensure_ascii=False, indent=2).replace("\n", ending) + ending
    if text.startswith("\ufeff"):
        output = "\ufeff" + output
    raw = output.encode("utf-8")
    if len(raw) > MAX_BYTES:
        raise ConfigError(413, "Claude 配置超过 2 MiB")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = None
    try:
        fd, temporary = tempfile.mkstemp(prefix=".codex-elves-settings-", dir=path.parent)
        with os.fdopen(fd, "wb") as stream:
            # 用户要求原生配置保持原权限和其他设置；Windows UNC 权限只表示只读，
            # 不能复制 Linux 0600 等模式。必须在所属 WSL 用户内设置权限并原子替换。
            if info and os.fstat(stream.fileno()).st_gid != info.st_gid:
                os.fchown(stream.fileno(), -1, info.st_gid)
            os.fchmod(stream.fileno(), stat.S_IMODE(info.st_mode) if info else 0o600)
            if info:
                for name in os.listxattr(path, follow_symlinks=False):
                    os.setxattr(stream.fileno(), name, os.getxattr(path, name, follow_symlinks=False))
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        current, current_info = read_file(path)
        metadata = lambda value: None if value is None else (
            value.st_ino, value.st_mtime_ns, value.st_mode, value.st_uid, value.st_gid)
        if revision(current, current_info) != expected or metadata(current_info) != metadata(info):
            raise ConfigError(409, "实例配置已变化，请重新读取后再保存")
        os.replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            Path(temporary).unlink(missing_ok=True)
    return {"ok": True}


def main():
    try:
        raw_line = sys.stdin.buffer.readline(MAX_REQUEST_BYTES + 1)
        if len(raw_line) > MAX_REQUEST_BYTES:
            raise ConfigError(413, "Claude 配置更新请求体超过限制")
        request = json.loads(raw_line.decode("utf-8"))
        result = update(Path(request["path"]), request["changes"], request["expectedRevision"])
    except ConfigError as failure:
        result = {"ok": False, "code": failure.code, "message": failure.message}
    except PermissionError:
        result = {"ok": False, "code": 403, "message": "无法保存 Claude 配置，请检查所选 WSL 用户的目录权限"}
    except (OSError, ValueError, KeyError, TypeError):
        # 配置与异常可能含凭据；只返回固定错误说明，不打印路径、原文或底层异常。
        result = {"ok": False, "code": 503, "message": "无法安全保存 Claude 配置，请重新读取核对"}
    print(json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
