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
