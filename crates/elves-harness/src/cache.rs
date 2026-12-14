//! Harness 共享查询缓存。数据按业务范围共享，设备授权在 API 层逐次验证。
//! 完整额度快照、草稿、回执和删除保护不属于可淘汰缓存。
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::Mutex;

// 用户要求多端共享 60 秒正常刷新周期；瞬时查询失败按短退避（15 秒，手动展开 5 秒后允许重试）快速恢复，
// 避免偶发失败后长时间停更。AGY 自动读取复用所属实例的后台 TUI。
pub(crate) const QUOTA_REFRESH: Duration = Duration::from_secs(60);
pub(crate) const QUOTA_FAILURE_RETRY: Duration = Duration::from_secs(15);
pub(crate) const QUOTA_MANUAL_FAILURE_RETRY: Duration = Duration::from_secs(5);
// 账号与版本标签属于低频变化的多端统一持久数据，仅在显式退出/换号/切 API/配置变更时失效；
// 若期间未通过会话、目录探测等自然路径触发更新，则按 24 小时周期在后台静默复核，复核期间继续展示已有数据。
pub(crate) const ACCOUNT_PROFILE_REVALIDATE_MS: u64 = 24 * 60 * 60 * 1000;
pub(crate) const QUOTA_PROFILE_MAX_AGE_MS: u64 = 72 * 60 * 60 * 1000;
pub(crate) const PRICE_MAX_AGE_MS: u64 = 24 * 60 * 60 * 1000;
pub(crate) const PRICE_RETRY: Duration = Duration::from_secs(5 * 60);
pub(crate) const RELATED_TTL: Duration = Duration::from_secs(10);
pub(crate) const RELATED_ENTRIES: usize = 64;

pub(crate) fn native_read_ttl(method: &str) -> Duration {
    match method {
        "experimentalFeature/list" => Duration::from_secs(60),
        "project/list"
        | "model/list"
        | "config/read"
        | "account/read"
        | "configRequirements/read" => Duration::from_secs(30),
        "skills/list" => Duration::from_secs(5),
        _ => Duration::from_millis(200),
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Kind {
    NativeRead,
    ClaudeQuota,
    AntigravityQuota,
    PublicPrices,
    Related,
}

fn counters() -> &'static [[std::sync::atomic::AtomicU64; 3]; 5] {
    static COUNTERS: std::sync::OnceLock<[[std::sync::atomic::AtomicU64; 3]; 5]> =
        std::sync::OnceLock::new();
    COUNTERS.get_or_init(|| {
        std::array::from_fn(|_| std::array::from_fn(|_| std::sync::atomic::AtomicU64::new(0)))
    })
}

pub(crate) fn hit(kind: Kind) {
    counters()[kind as usize][0].fetch_add(1, std::sync::atomic::Ordering::Relaxed);
}
pub(crate) fn load(kind: Kind) {
    counters()[kind as usize][1].fetch_add(1, std::sync::atomic::Ordering::Relaxed);
}
pub(crate) fn failed(kind: Kind) {
    counters()[kind as usize][2].fetch_add(1, std::sync::atomic::Ordering::Relaxed);
}
pub(crate) fn metrics() -> Value {
    let names = [
        "nativeRead",
        "claudeQuota",
        "antigravityQuota",
        "publicPrices",
        "related",
    ];
    Value::Object(
        names
            .into_iter()
            .enumerate()
            .map(|(i, name)| {
                let values: Vec<_> = counters()[i]
                    .iter()
                    .map(|v| v.load(std::sync::atomic::Ordering::Relaxed))
                    .collect();
                (
                    name.into(),
                    serde_json::json!({"hits":values[0],"loads":values[1],"failures":values[2]}),
                )
            })
            .collect(),
    )
}

pub(crate) fn failure(kind: &str, message: impl Into<String>) -> Value {
    serde_json::json!({"kind":kind,"message":message.into()})
}

pub(crate) fn retry_after_ms(checked: Instant, cooldown: Duration) -> Option<u64> {
    cooldown
        .checked_sub(checked.elapsed())
        .map(|remaining| remaining.as_millis().min(u64::MAX as u128) as u64)
        .filter(|&ms| ms > 0)
}

/// 原采集时间仍在 72 小时保留期内（允许 30 秒时钟误差），与网页 claudeUsageMaxAgeMs 的判断一致。
pub(crate) fn within_quota_retention(observed_at: Option<u64>) -> bool {
    let now = elves_core::now_ms();
    observed_at.is_some_and(|at| {
        at > 0 && at <= now + 30_000 && now.saturating_sub(at) < QUOTA_PROFILE_MAX_AGE_MS
    })
}

/// 向按代次（epoch）与短 TTL 保护的进程内缓存写入条目。
/// 仅当 `should_insert` 为真且 `current_epoch` 仍等于 `key.0` 时才加锁写入，避免把探测异常或失效前旧结果写回缓存；
/// 写入前若条目数达到 `prune_threshold`，先裁剪非当前代次或已超出 `ttl` 的陈旧条目。
pub(crate) fn insert_epoch_ttl_cache<K, V>(
    cache: &std::sync::Mutex<HashMap<(u64, K), (Instant, V)>>,
    should_insert: bool,
    current_epoch: &std::sync::atomic::AtomicU64,
    ttl: Duration,
    prune_threshold: usize,
    key: (u64, K),
    value: V,
) -> bool
where
    K: Eq + std::hash::Hash,
{
    let expected_epoch = key.0;
    if !should_insert || current_epoch.load(std::sync::atomic::Ordering::Acquire) != expected_epoch
    {
        return false;
    }
    let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
    if guard.len() >= prune_threshold {
        guard.retain(|(epoch, _), (at, _)| *epoch == expected_epoch && at.elapsed() < ttl);
    }
    guard.insert(key, (Instant::now(), value));
    true
}

pub(crate) fn usage_status_with_retry(
    usage: &Value,
    failure: &Value,
    refreshing: bool,
    retry_after_ms: Option<u64>,
) -> Value {
    let historical = usage["historical"] == true
        || usage["observedAtMs"]
            .as_u64()
            .is_some_and(|at| elves_core::now_ms().saturating_sub(at) >= QUOTA_PROFILE_MAX_AGE_MS)
        || crate::quota_snapshot::historical(usage, elves_core::now_ms())
        || usage["groups"].as_array().is_some_and(|groups| {
            groups
                .iter()
                .any(|group| crate::quota_snapshot::historical(group, elves_core::now_ms()))
        });
    let mut status = serde_json::json!({"state":if !usage.is_object() {"empty"} else if historical {"historical"} else {"fresh"},
        "observedAtMs":usage["observedAtMs"],"refreshing":refreshing,"error":failure});
    if let Some(ms) = retry_after_ms.filter(|&ms| ms > 0) {
        status["retryAfterMs"] = serde_json::json!(ms);
    }
    status
}

// 用户要求优化服务读取：只合并只读请求，写入及派发前校验始终直读。
// 64 项 × 每项最多 256 KiB，将额外响应缓存限制在约 16 MiB 内。
const MAX_ENTRIES: usize = 64;
const MAX_VALUE_BYTES: usize = 256 * 1024;

#[derive(Default)]
struct Entry {
    value: Option<(Instant, Value)>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    #[tokio::test]
    async fn identical_reads_share_work_and_keep_request_scopes_separate() {
        let cache = ReadCache::default();
        let calls = AtomicUsize::new(0);
        let load = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            tokio::task::yield_now().await;
            Ok(json!({"model":"same"}))
        };
        let (first, second) = tokio::join!(
            cache.read(
                "thread-a",
                "engine:read".into(),
                Duration::from_secs(1),
                load()
            ),
            cache.read(
                "thread-a",
                "engine:read".into(),
                Duration::from_secs(1),
                load()
            )
        );
        assert_eq!(first.unwrap(), second.unwrap());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        cache
            .read(
                "thread-b",
                "engine:read".into(),
                Duration::from_secs(1),
                load(),
            )
            .await
            .unwrap();
        cache
            .read(
                "thread-a",
                "new-engine:read".into(),
                Duration::from_secs(1),
                load(),
            )
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn invalidation_detaches_inflight_results_and_preserves_other_scopes() {
        let cache = Arc::new(ReadCache::default());
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let task = {
            let cache = cache.clone();
            let started = started.clone();
            let release = release.clone();
            tokio::spawn(async move {
                cache
                    .read("thread-a", "same".into(), Duration::from_secs(1), async {
                        started.notify_one();
                        release.notified().await;
                        Ok(json!("old"))
                    })
                    .await
            })
        };
        started.notified().await;
        cache
            .read("thread-b", "same".into(), Duration::from_secs(1), async {
                Ok(json!("other"))
            })
            .await
            .unwrap();
        cache.invalidate("thread-a").await;
        let fresh = cache
            .read("thread-a", "same".into(), Duration::from_secs(1), async {
                Ok(json!("new"))
            })
            .await
            .unwrap();
        release.notify_one();
        assert_eq!(task.await.unwrap().unwrap(), json!("old"));
        assert_eq!(fresh, json!("new"));
        assert_eq!(
            cache
                .read("thread-a", "same".into(), Duration::from_secs(1), async {
                    panic!("旧响应不能覆盖失效后的新结果")
                })
                .await
                .unwrap(),
            json!("new")
        );
        assert_eq!(
            cache
                .read("thread-b", "same".into(), Duration::from_secs(1), async {
                    panic!("其他会话的缓存不应被清除")
                })
                .await
                .unwrap(),
            json!("other")
        );
    }

    #[tokio::test]
    async fn errors_and_cancelled_reads_do_not_block_retries_or_exceed_capacity() {
        let cache = Arc::new(ReadCache::default());
        assert!(
            cache
                .read("a", "failed".into(), Duration::from_secs(1), async {
                    anyhow::bail!("test read failure")
                })
                .await
                .is_err()
        );
        assert_eq!(
            cache
                .read("a", "failed".into(), Duration::from_secs(1), async {
                    Ok(json!(1))
                })
                .await
                .unwrap(),
            json!(1)
        );
        let started = Arc::new(Notify::new());
        let task = {
            let cache = cache.clone();
            let started = started.clone();
            tokio::spawn(async move {
                cache
                    .read("a", "cancelled".into(), Duration::from_secs(1), async {
                        started.notify_one();
                        std::future::pending::<anyhow::Result<Value>>().await
                    })
                    .await
            })
        };
        started.notified().await;
        task.abort();
        let _ = task.await;
        assert_eq!(
            cache
                .read("a", "cancelled".into(), Duration::from_secs(1), async {
                    Ok(json!(2))
                })
                .await
                .unwrap(),
            json!(2)
        );
        for index in 0..MAX_ENTRIES + 2 {
            cache
                .read("a", format!("key-{index}"), Duration::from_secs(1), async {
                    Ok(json!(index))
                })
                .await
                .unwrap();
        }
        assert!(cache.entries.lock().await.len() <= MAX_ENTRIES);
        cache.clear().await;
        assert!(cache.entries.lock().await.is_empty());
    }

    #[test]
    fn within_quota_retention_enforces_clock_skew_and_max_age_bounds() {
        let now = elves_core::now_ms();
        let cases = [
            ("none", None, false),
            ("zero", Some(0), false),
            ("now", Some(now), true),
            ("future_within_30s_skew", Some(now + 20_000), true),
            ("future_beyond_30s_skew", Some(now + 60_000), false),
            (
                "past_within_72h",
                Some(now.saturating_sub(QUOTA_PROFILE_MAX_AGE_MS - 10_000)),
                true,
            ),
            (
                "past_beyond_72h",
                Some(now.saturating_sub(QUOTA_PROFILE_MAX_AGE_MS + 10_000)),
                false,
            ),
            ("u64_max", Some(u64::MAX), false),
        ];
        for (label, observed_at, expected) in cases {
            assert_eq!(within_quota_retention(observed_at), expected, "{label}");
        }
    }

    #[test]
    fn insert_epoch_ttl_cache_checks_guard_epoch_and_prune_threshold() {
        use std::sync::atomic::AtomicU64;

        let ttl = Duration::from_secs(4);
        let stale_at = Instant::now()
            .checked_sub(Duration::from_secs(10))
            .unwrap_or_else(Instant::now);
        let fresh_at = Instant::now();

        struct Case {
            name: &'static str,
            should_insert: bool,
            current_epoch: u64,
            expected_epoch: u64,
            prune_threshold: usize,
            seed_stale_old_epoch: usize,
            seed_fresh_same_epoch: usize,
            expect_inserted: bool,
            expect_len: usize,
            expect_old_epoch_present: bool,
        }

        let cases = [
            Case {
                name: "skip_when_should_insert_false",
                should_insert: false,
                current_epoch: 5,
                expected_epoch: 5,
                prune_threshold: 16,
                seed_stale_old_epoch: 1,
                seed_fresh_same_epoch: 0,
                expect_inserted: false,
                expect_len: 1,
                expect_old_epoch_present: true,
            },
            Case {
                name: "skip_when_epoch_changed",
                should_insert: true,
                current_epoch: 6,
                expected_epoch: 5,
                prune_threshold: 16,
                seed_stale_old_epoch: 1,
                seed_fresh_same_epoch: 0,
                expect_inserted: false,
                expect_len: 1,
                expect_old_epoch_present: true,
            },
            Case {
                name: "insert_below_threshold_16_keeps_existing",
                should_insert: true,
                current_epoch: 5,
                expected_epoch: 5,
                prune_threshold: 16,
                seed_stale_old_epoch: 2,
                seed_fresh_same_epoch: 1,
                expect_inserted: true,
                expect_len: 4,
                expect_old_epoch_present: true,
            },
            Case {
                name: "prune_at_threshold_16_drops_old_epoch_and_expired",
                should_insert: true,
                current_epoch: 5,
                expected_epoch: 5,
                prune_threshold: 16,
                seed_stale_old_epoch: 15,
                seed_fresh_same_epoch: 1,
                expect_inserted: true,
                expect_len: 2,
                expect_old_epoch_present: false,
            },
            Case {
                name: "prune_at_threshold_32_drops_old_epoch_and_expired",
                should_insert: true,
                current_epoch: 9,
                expected_epoch: 9,
                prune_threshold: 32,
                seed_stale_old_epoch: 30,
                seed_fresh_same_epoch: 2,
                expect_inserted: true,
                expect_len: 3,
                expect_old_epoch_present: false,
            },
        ];

        for case in cases {
            let cache = std::sync::Mutex::new(HashMap::<(u64, String), (Instant, u32)>::new());
            {
                let mut guard = cache.lock().unwrap();
                for i in 0..case.seed_stale_old_epoch {
                    let entry_epoch = if i % 2 == 0 {
                        case.expected_epoch.saturating_sub(1)
                    } else {
                        case.expected_epoch
                    };
                    let ts = if entry_epoch == case.expected_epoch {
                        stale_at
                    } else {
                        fresh_at
                    };
                    guard.insert((entry_epoch, format!("stale-{i}")), (ts, i as u32));
                }
                for i in 0..case.seed_fresh_same_epoch {
                    guard.insert((case.expected_epoch, format!("fresh-{i}")), (fresh_at, 100));
                }
            }
            let epoch_atomic = AtomicU64::new(case.current_epoch);
            let inserted = insert_epoch_ttl_cache(
                &cache,
                case.should_insert,
                &epoch_atomic,
                ttl,
                case.prune_threshold,
                (case.expected_epoch, "new-entry".to_owned()),
                777,
            );
            assert_eq!(inserted, case.expect_inserted, "{}", case.name);
            let guard = cache.lock().unwrap();
            assert_eq!(guard.len(), case.expect_len, "{}", case.name);
            assert_eq!(
                guard.contains_key(&(case.expected_epoch, "new-entry".to_owned())),
                case.expect_inserted,
                "{}",
                case.name
            );
            assert_eq!(
                guard.contains_key(&(case.expected_epoch.saturating_sub(1), "stale-0".to_owned())),
                case.expect_old_epoch_present,
                "{}",
                case.name
            );
        }
    }
}

#[derive(Default)]
pub(crate) struct ReadCache {
    entries: Mutex<HashMap<(String, String), Arc<Mutex<Entry>>>>,
}

impl ReadCache {
    pub async fn read(
        &self,
        scope: &str,
        key: String,
        max_age: Duration,
        load: impl Future<Output = anyhow::Result<Value>>,
    ) -> anyhow::Result<Value> {
        let entry = {
            let mut entries = self.entries.lock().await;
            let key = (scope.to_owned(), key);
            if let Some(entry) = entries.get(&key) {
                entry.clone()
            } else {
                if entries.len() >= MAX_ENTRIES {
                    // 正在读取的调用仍持有自己的 Arc，淘汰不会取消或混淆请求。
                    entries.retain(|_, entry| Arc::strong_count(entry) > 1);
                }
                if entries.len() >= MAX_ENTRIES {
                    drop(entries);
                    crate::cache::load(Kind::NativeRead);
                    return load.await.inspect_err(|_| failed(Kind::NativeRead));
                }
                let entry = Arc::new(Mutex::new(Entry::default()));
                entries.insert(key, entry.clone());
                entry
            }
        };
        // 同键只读请求共用一次读取；调用取消会自动释放锁，不留下永久等待者。
        let mut cached = entry.lock().await;
        if let Some((time, value)) = &cached.value
            && time.elapsed() < max_age
        {
            hit(Kind::NativeRead);
            return Ok(value.clone());
        }
        crate::cache::load(Kind::NativeRead);
        let value = load.await.inspect_err(|_| failed(Kind::NativeRead))?;
        cached.value = serde_json::to_vec(&value)
            .ok()
            .filter(|bytes| bytes.len() <= MAX_VALUE_BYTES)
            .map(|_| (Instant::now(), value.clone()));
        Ok(value)
    }

    pub async fn invalidate(&self, scope: &str) {
        // 移除键而非复用旧条目，变更前已发出的迟到响应不能回填新缓存。
        self.entries
            .lock()
            .await
            .retain(|(owner, _), _| owner != scope);
    }

    pub async fn clear(&self) {
        self.entries.lock().await.clear();
    }
}
