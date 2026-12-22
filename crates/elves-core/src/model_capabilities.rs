#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelFamily {
    Gpt,
    Claude,
    Other,
}

impl ModelFamily {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Gpt => "gpt",
            Self::Claude => "claude",
            Self::Other => "other",
        }
    }
}

pub fn model_family(model: &str) -> ModelFamily {
    let normalized = normalized_model_slug(model);
    let slug = normalized.as_str();
    if slug == "gpt"
        || slug.starts_with("gpt-")
        || slug
            .strip_prefix('o')
            .and_then(|rest| rest.chars().next())
            .is_some_and(|ch| ch.is_ascii_digit())
    {
        return ModelFamily::Gpt;
    }
    if slug.starts_with("claude-") {
        return ModelFamily::Claude;
    }
    ModelFamily::Other
}

pub fn known_model_context_window(model: &str) -> Option<u64> {
    let normalized = normalized_model_slug(model);
    let slug = normalized.as_str();
    let exact = match slug {
        "codex-auto-review" => 272_000,
        "gemini-helium" | "gemini-4-helium" => 1_048_576,
        "gpt-4.1" | "gpt-4.1-mini" | "gpt-4.1-nano" => 1_047_576,
        "gpt-4o" | "gpt-4o-mini" => 128_000,
        "gpt-5" | "gpt-5-mini" | "gpt-5-nano" | "gpt-5.2" | "gpt-5.3-codex" | "gpt-5.4-mini"
        | "gpt-5.5" => 272_000,
        "gpt-5.4" => 1_000_000,
        "gpt-5.6" => 372_000,
        "o3" | "o3-mini" | "o4" | "o4-mini" => 200_000,
        "claude-opus-4-8" | "claude-opus-4-7" | "claude-opus-4-6" | "claude-sonnet-4-6"
        | "claude-fable-5" => 1_000_000,
        "claude-opus-4-5" | "claude-opus-4-1" | "claude-opus-4" | "claude-sonnet-4-5"
        | "claude-sonnet-4" | "claude-3-7-sonnet" | "claude-3-5-sonnet" | "claude-3-opus"
        | "claude-3-haiku" => 200_000,
        "deepseek-v4-flash" | "deepseek-v4-pro" => 1_000_000,
        "deepseek-chat" | "deepseek-reasoner" | "deepseek-coder" | "deepseek-r1"
        | "deepseek-v3" => 128_000,
        "qwen3-coder-plus"
        | "qwen3-coder-plus-2025-09-23"
        | "qwen3-coder-plus-2025-07-22"
        | "qwen3-coder-flash"
        | "qwen3-coder-flash-2025-07-28"
        | "qwen3.7-max"
        | "qwen3.6-plus"
        | "qwen3.5-plus"
        | "qwen-plus"
        | "qwen-flash" => 1_000_000,
        "qwen3-max" | "qwen3-max-2026-01-23" | "qwen3.6-max-preview" => 262_144,
        _ => 0,
    };
    if exact > 0 {
        return Some(exact);
    }

    if is_gemini_helium_model(slug) {
        return Some(1_048_576);
    }
    if slug.starts_with("gpt-4.1") {
        return Some(1_047_576);
    }
    if slug.starts_with("gpt-4o") {
        return Some(128_000);
    }
    if slug.starts_with("gpt-5.6") {
        return Some(372_000);
    }
    if slug.starts_with("gpt-5.5")
        || slug.starts_with("gpt-5.4-mini")
        || slug.starts_with("gpt-5.3-codex")
        || slug.starts_with("gpt-5.2")
        || slug.starts_with("gpt-5-mini")
        || slug.starts_with("gpt-5-nano")
        || slug == "gpt-5"
    {
        return Some(272_000);
    }
    if slug.starts_with("gpt-5.4") {
        return Some(1_000_000);
    }
    if slug
        .strip_prefix('o')
        .and_then(|rest| rest.chars().next())
        .is_some_and(|ch| matches!(ch, '3' | '4'))
    {
        return Some(200_000);
    }
    if slug.starts_with("claude-fable-5")
        || slug.starts_with("claude-opus-4-6")
        || slug.starts_with("claude-opus-4-7")
        || slug.starts_with("claude-opus-4-8")
        || slug.starts_with("claude-sonnet-4-6")
    {
        return Some(1_000_000);
    }
    if slug.starts_with("claude-opus-4-5")
        || slug.starts_with("claude-opus-4-1")
        || slug == "claude-opus-4"
        || slug.starts_with("claude-sonnet-4-5")
        || slug == "claude-sonnet-4"
        || slug.starts_with("claude-3-7-sonnet")
        || slug.starts_with("claude-3-5-sonnet")
        || slug.starts_with("claude-3-opus")
        || slug.starts_with("claude-3-haiku")
    {
        return Some(200_000);
    }
    if slug.starts_with("deepseek-v4-flash") || slug.starts_with("deepseek-v4-pro") {
        return Some(1_000_000);
    }
    if slug.starts_with("deepseek-chat")
        || slug.starts_with("deepseek-reasoner")
        || slug.starts_with("deepseek-coder")
        || slug.starts_with("deepseek-r1")
        || slug.starts_with("deepseek-v3")
    {
        return Some(128_000);
    }
    if slug.starts_with("qwen3-coder-plus")
        || slug.starts_with("qwen3-coder-flash")
        || slug.starts_with("qwen3.7-max")
        || slug.starts_with("qwen3.6-plus")
        || slug.starts_with("qwen3.5-plus")
        || slug.starts_with("qwen-plus")
        || slug.starts_with("qwen-flash")
    {
        return Some(1_000_000);
    }
    if slug.starts_with("qwen3-max") || slug.starts_with("qwen3.6-max") {
        return Some(262_144);
    }
    None
}

/// 为已保存但缺少容量的模型映射提供定向数据回填。
///
/// 这里只包含已经明确确认的 Plan 模型事实，不能扩展成所有已知模型的通用兜底。
pub fn required_model_context_window(model: &str) -> Option<u64> {
    let normalized = normalized_model_slug(model);
    let slug = normalized.as_str();
    if slug == "claude-fable-5"
        || slug.starts_with("claude-fable-5-")
        || slug.starts_with("claude-fable-5.")
    {
        return known_model_context_window(model);
    }
    None
}

/// 官方采用无数字主版本号 `gemini-<元素代号>` 命名的已确认 Gemini 型号代号单一真源（如 `gemini-helium`）。
pub const UNVERSIONED_GEMINI_CODENAMES: &[&str] = &["helium"];

pub fn is_unversioned_gemini_codename(segment: &str) -> bool {
    let lower = segment.trim().to_ascii_lowercase();
    UNVERSIONED_GEMINI_CODENAMES.contains(&lower.as_str())
}

/// 判定是否为 Gemini Helium 家族模型（兼容 `gemini-helium`、`google/gemini-helium`、带思考深度/服务标签或 `gemini-4-helium` 别名）。
pub fn is_gemini_helium_model(model: &str) -> bool {
    let slug = normalized_model_slug(model).replace([' ', '_'], "-");
    let head = slug.split(['(', '[', ':']).next().unwrap_or(slug.as_str());
    head == "gemini-helium"
        || head.starts_with("gemini-helium-")
        || head == "gemini-4-helium"
        || head.starts_with("gemini-4-helium-")
}

/// Gemini 家族思考深度能力单一真源：
/// - `gemini-helium`：官方开放 `minimal` / `low` / `medium` / `high` / `xhigh` 五档；
/// - `gemini-4-*`：Neon / Hydrogen 开放 `low`..`xhigh`，Carbon / Argon 等开放 `low`..`high`（4 代无 `minimal`）；
/// - `gemini-3-*`：3.1+ Pro 为 `low`..`high`，3.0 Pro 为 `low`/`high`，其余（如 Flash）为 `minimal`..`high`。
pub fn gemini_reasoning_efforts(model: &str) -> Option<&'static [&'static str]> {
    if is_gemini_helium_model(model) {
        return Some(&["minimal", "low", "medium", "high", "xhigh"]);
    }
    let lower = model.trim().to_ascii_lowercase();
    let version = gemini_family_version(&lower).filter(|v| *v >= (3, 0))?;
    if version >= (4, 0) {
        return if lower.contains("neon") || lower.contains("hydrogen") {
            Some(&["low", "medium", "high", "xhigh"])
        } else {
            Some(&["low", "medium", "high"])
        };
    }
    if lower.contains("pro") {
        return if version >= (3, 1) {
            Some(&["low", "medium", "high"])
        } else {
            Some(&["low", "high"])
        };
    }
    Some(&["minimal", "low", "medium", "high"])
}

/// Antigravity 实例下 Gemini 模型隐式上下文缓存的默认存活窗口（ms）：
/// `gemini-helium` 实测为高吞吐短缓存窗口（约 3~5 分钟内失效），采用保守 5 分钟；其余 AGY Gemini 模型沿用 15 分钟稳态窗口。
pub fn antigravity_gemini_cache_ttl_ms(model: &str) -> u64 {
    const MINUTE_MS: u64 = 60_000;
    if is_gemini_helium_model(model) {
        5 * MINUTE_MS
    } else {
        15 * MINUTE_MS
    }
}

fn gemini_family_version(lower_model: &str) -> Option<(u32, u32)> {
    let (_, rest) = lower_model.split_once("gemini")?;
    let rest = rest.trim_start_matches(['-', '.', '_']);
    let mut parts = rest.split(['-', '.', '_']).filter(|part| !part.is_empty());
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts
        .next()
        .filter(|part| part.len() <= 2)
        .and_then(|part| part.parse::<u32>().ok())
        .unwrap_or(0);
    Some((major, minor))
}

fn normalized_model_slug(model: &str) -> String {
    let normalized = model.trim().to_ascii_lowercase();
    normalized
        .rsplit('/')
        .next()
        .filter(|slug| !slug.is_empty())
        .unwrap_or(normalized.as_str())
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_model_families_from_last_path_segment() {
        assert_eq!(model_family("openai/gpt-5.6-sol"), ModelFamily::Gpt);
        assert_eq!(
            model_family("anthropic/claude-opus-4-8"),
            ModelFamily::Claude
        );
        assert_eq!(model_family("zai-org/glm-5.1"), ModelFamily::Other);
    }

    #[test]
    fn resolves_known_context_windows_for_family_models() {
        assert_eq!(known_model_context_window("gpt-5.4"), Some(1_000_000));
        assert_eq!(
            known_model_context_window("openai/gpt-5.6-custom"),
            Some(372_000)
        );
        assert_eq!(
            known_model_context_window("claude-opus-4-8"),
            Some(1_000_000)
        );
        assert_eq!(
            known_model_context_window("anthropic/claude-fable-5"),
            Some(1_000_000)
        );
        assert_eq!(
            known_model_context_window("claude-fable-5-2026-06-09"),
            Some(1_000_000)
        );
        assert_eq!(
            known_model_context_window("deepseek-v4-flash"),
            Some(1_000_000)
        );
        assert_eq!(known_model_context_window("glm-5.1"), None);
        assert_eq!(known_model_context_window("gpt-5.7"), None);
        assert_eq!(known_model_context_window("claude-opus-5"), None);
        assert_eq!(known_model_context_window("deepseek-v5"), None);
        assert_eq!(
            known_model_context_window("google/gemini-helium-xhigh"),
            Some(1_048_576)
        );
        assert_eq!(
            gemini_reasoning_efforts("gemini-helium"),
            Some(&["minimal", "low", "medium", "high", "xhigh"][..])
        );
        assert_eq!(
            antigravity_gemini_cache_ttl_ms("gemini-helium-xhigh"),
            5 * 60_000
        );
        assert_eq!(
            antigravity_gemini_cache_ttl_ms("gemini-4-neon-xhigh"),
            15 * 60_000
        );
        assert_eq!(
            required_model_context_window("anthropic/claude-fable-5"),
            Some(1_000_000)
        );
        assert_eq!(required_model_context_window("gpt-5.6"), None);
    }
}
