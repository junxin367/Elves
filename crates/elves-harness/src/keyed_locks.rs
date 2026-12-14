//! 按键分片的异步互斥锁表辅助：保证同一键在对应锁表内复用同一 `Arc<tokio::sync::Mutex<()>>`。

use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::Mutex;

pub(crate) async fn keyed_lock(
    locks: &Mutex<HashMap<String, Arc<Mutex<()>>>>,
    key: &str,
) -> Arc<Mutex<()>> {
    locks
        .lock()
        .await
        .entry(key.to_owned())
        .or_default()
        .clone()
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tokio::sync::Mutex;

    use super::keyed_lock;

    #[tokio::test]
    async fn same_key_returns_same_mutex_and_blocks_concurrent_try_lock() {
        let locks = Mutex::new(HashMap::new());
        let first = keyed_lock(&locks, "thread-1").await;
        let second = keyed_lock(&locks, "thread-1").await;
        assert!(Arc::ptr_eq(&first, &second));

        let guard = first.lock().await;
        assert!(second.try_lock().is_err());
        drop(guard);
        assert!(second.try_lock().is_ok());
    }

    #[tokio::test]
    async fn distinct_keys_return_independent_mutexes() {
        let locks = Mutex::new(HashMap::new());
        let first = keyed_lock(&locks, "thread-a").await;
        let second = keyed_lock(&locks, "thread-b").await;
        assert!(!Arc::ptr_eq(&first, &second));

        let _guard_a = first.lock().await;
        let _guard_b = second.try_lock().expect("不同键对应的互斥锁不应互相阻塞");
    }

    #[tokio::test]
    async fn concurrent_access_shares_same_lock_and_serializes_critical_section() {
        let locks = Arc::new(Mutex::new(HashMap::new()));
        let in_critical = Arc::new(AtomicUsize::new(0));
        let completed = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();

        for _ in 0..16 {
            let locks = Arc::clone(&locks);
            let in_critical = Arc::clone(&in_critical);
            let completed = Arc::clone(&completed);
            tasks.push(tokio::spawn(async move {
                let lock = keyed_lock(&locks, "shared-key").await;
                let guard = lock.lock().await;
                let active = in_critical.fetch_add(1, Ordering::SeqCst) + 1;
                assert_eq!(active, 1, "同一键的临界区不得出现并发重叠");
                tokio::task::yield_now().await;
                in_critical.fetch_sub(1, Ordering::SeqCst);
                completed.fetch_add(1, Ordering::SeqCst);
                drop(guard);
                lock
            }));
        }

        let mut returned = Vec::new();
        for task in tasks {
            returned.push(task.await.expect("并发任务不应 panic"));
        }

        assert_eq!(completed.load(Ordering::SeqCst), 16);
        let canonical = &returned[0];
        for lock in &returned[1..] {
            assert!(Arc::ptr_eq(canonical, lock));
        }

        let other = keyed_lock(&locks, "other-key").await;
        assert!(!Arc::ptr_eq(canonical, &other));
    }
}
