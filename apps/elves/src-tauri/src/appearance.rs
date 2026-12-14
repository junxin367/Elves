use serde::{Deserialize, Serialize};

/// 按给定混合比例 `amount` 对 RGB 背景色与前景色逐通道做线性插值。
///
/// - `amount = 0.0` 返回 `background`，`amount = 1.0` 返回 `foreground`；
/// - 中间值按各通道四舍五入后转为 `u8`；
/// - `amount < 0.0`、`amount > 1.0` 时按 Rust 浮点转整数语义饱和截断到 `[0, 255]`，`f64::NAN` 结果为 `0`。
pub fn blend(background: [u8; 3], foreground: [u8; 3], amount: f64) -> [u8; 3] {
    std::array::from_fn(|i| {
        (f64::from(background[i]) * (1.0 - amount) + f64::from(foreground[i]) * amount).round()
            as u8
    })
}

/// 顶栏右侧拖动空白区的语义状态色调（与用户确认的方案 2「无底框圆点 + 文字」一致）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BarStatusTone {
    Warning,
    Error,
    Success,
}

pub fn status_palette(tone: BarStatusTone, dark: bool) -> ([u8; 3], [u8; 3]) {
    match (tone, dark) {
        // 与审查通过的对比稿（方案 2）及 appearance.rs 浅/深顶栏底色保持一致，满足 WCAG >= 4.5:1 对比度。
        (BarStatusTone::Warning, false) => ([217, 119, 6], [146, 64, 14]),
        (BarStatusTone::Error, false) => ([220, 38, 38], [153, 27, 27]),
        (BarStatusTone::Success, false) => ([22, 163, 74], [22, 101, 52]),
        (BarStatusTone::Warning, true) => ([251, 191, 36], [253, 230, 138]),
        (BarStatusTone::Error, true) => ([248, 113, 113], [254, 202, 202]),
        (BarStatusTone::Success, true) => ([74, 222, 128], [187, 247, 208]),
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TitlebarTheme {
    pub background: [u8; 3],
    pub foreground: [u8; 3],
    pub border: [u8; 3],
    pub dark: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct ThemeSnapshot {
    pub version: u64,
    pub theme: TitlebarTheme,
}

pub struct AppBarAppearance {
    pub theme: TitlebarTheme,
    version: u64,
}

impl AppBarAppearance {
    pub fn new(dark: bool) -> Self {
        Self {
            version: 0,
            theme: if dark {
                TitlebarTheme {
                    background: [32, 32, 32],
                    foreground: [240, 240, 240],
                    border: [48, 48, 48],
                    dark: true,
                }
            } else {
                TitlebarTheme {
                    background: [243, 243, 243],
                    foreground: [23, 23, 23],
                    border: [222, 222, 222],
                    dark: false,
                }
            },
        }
    }

    pub fn apply(&mut self, snapshot: ThemeSnapshot) -> bool {
        // 同一页面的渐变色帧可能异步到达；原生顶栏只接替更晚的帧，不另起动画或倒退颜色。
        if snapshot.version <= self.version {
            return false;
        }
        self.version = snapshot.version;
        self.theme = snapshot.theme;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appearance_bridge_accepts_only_rgb_bytes_and_a_theme_mode() {
        let value = serde_json::json!({
            "background": [24, 24, 24], "foreground": [237, 237, 237],
            "border": [54, 54, 54], "dark": true
        });
        assert!(serde_json::from_value::<TitlebarTheme>(value.clone()).is_ok());
        for (key, invalid) in [
            ("background", serde_json::json!("url(file:///C:/private)")),
            ("foreground", serde_json::json!([256, 0, 0])),
            ("border", serde_json::json!([-1, 0, 0])),
            ("background", serde_json::json!([0, 0])),
            ("dark", serde_json::json!("dark")),
            ("serverUrl", serde_json::json!("https://other.example/")),
        ] {
            let mut payload = value.clone();
            payload[key] = invalid;
            assert!(
                serde_json::from_value::<TitlebarTheme>(payload).is_err(),
                "{key}"
            );
        }
    }

    #[test]
    fn native_app_bar_keeps_latest_color_frame_without_starting_another_transition() {
        let mut appearance = AppBarAppearance::new(false);
        let dark = AppBarAppearance::new(true).theme;
        assert!(appearance.apply(ThemeSnapshot {
            version: 3,
            theme: dark.clone(),
        }));
        assert!(!appearance.apply(ThemeSnapshot {
            version: 2,
            theme: AppBarAppearance::new(false).theme,
        }));
        assert_eq!(appearance.theme, dark);
        let middle = TitlebarTheme {
            background: [96, 120, 144],
            foreground: [220, 230, 240],
            border: [110, 130, 150],
            dark: false,
        };
        assert!(appearance.apply(ThemeSnapshot {
            version: 4,
            theme: middle.clone(),
        }));
        assert_eq!(appearance.theme, middle);
    }

    #[test]
    fn status_palette_returns_expected_rgb_for_all_tones_and_themes() {
        let cases = [
            (
                BarStatusTone::Warning,
                false,
                ([217, 119, 6], [146, 64, 14]),
            ),
            (BarStatusTone::Error, false, ([220, 38, 38], [153, 27, 27])),
            (
                BarStatusTone::Success,
                false,
                ([22, 163, 74], [22, 101, 52]),
            ),
            (
                BarStatusTone::Warning,
                true,
                ([251, 191, 36], [253, 230, 138]),
            ),
            (
                BarStatusTone::Error,
                true,
                ([248, 113, 113], [254, 202, 202]),
            ),
            (
                BarStatusTone::Success,
                true,
                ([74, 222, 128], [187, 247, 208]),
            ),
        ];
        for (tone, dark, expected) in cases {
            assert_eq!(status_palette(tone, dark), expected, "{tone:?}/{dark}");
        }
    }
}
