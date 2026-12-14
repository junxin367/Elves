//! 聚合渠道轮转选择器，支持故障转移、会话粘性轮询、请求轮询和权重轮询。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::settings::{
    AggregateRelayProfile, AggregateRelayStrategy, BackendSettings, RelayProfile,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SelectionError {
    NoActiveAggregate,
    NoActiveRelay,
    EmptyAggregateMembers {
        aggregate_id: String,
    },
    UnknownMemberRelay {
        aggregate_id: String,
        relay_id: String,
    },
    InvalidMemberRelay {
        aggregate_id: String,
        relay_id: String,
    },
}

impl std::fmt::Display for SelectionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SelectionError::NoActiveAggregate => write!(formatter, "未找到当前聚合路由组"),
            SelectionError::NoActiveRelay => write!(formatter, "未配置可用的上游渠道"),
            SelectionError::EmptyAggregateMembers { aggregate_id } => {
                write!(formatter, "聚合路由组「{aggregate_id}」没有成员渠道")
            }
            SelectionError::UnknownMemberRelay {
                aggregate_id,
                relay_id,
            } => write!(
                formatter,
                "聚合路由组「{aggregate_id}」引用了不存在的渠道「{relay_id}」"
            ),
            SelectionError::InvalidMemberRelay {
                aggregate_id,
                relay_id,
            } => write!(
                formatter,
                "聚合路由组「{aggregate_id}」成员「{relay_id}」未启用或缺少 Base URL"
            ),
        }
    }
}

impl std::error::Error for SelectionError {}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RotationContext {
    pub conversation_id: Option<String>,
}

impl RotationContext {
    pub fn for_conversation(conversation_id: impl Into<String>) -> Self {
        Self {
            conversation_id: Some(conversation_id.into()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RotationEvent {
    Success,
    Failure,
}

#[derive(Debug, Clone)]
pub struct RelayRotationSelector {
    aggregate: AggregateRelayProfile,
    failover_index: usize,
    request_index: usize,
    weighted_member_index: usize,
    weighted_requests_served: u32,
    conversation_assignments: HashMap<String, String>,
}

#[derive(Debug, Default)]
pub struct RelayRotationRegistry {
    selector: Mutex<Option<RelayRotationSelector>>,
}

static GLOBAL_REGISTRY: OnceLock<RelayRotationRegistry> = OnceLock::new();

fn global_registry() -> &'static RelayRotationRegistry {
    GLOBAL_REGISTRY.get_or_init(RelayRotationRegistry::default)
}

impl RelayRotationRegistry {
    /// 解析当前活跃聚合选择器：未启用聚合时清理状态并回退单中继；否则加锁、按 `should_rebuild`
    /// 决定是否重建 `RelayRotationSelector`，再执行 `action`。
    fn with_active_selector<F>(
        &self,
        settings: &BackendSettings,
        should_rebuild: impl FnOnce(&RelayRotationSelector, &AggregateRelayProfile) -> bool,
        action: F,
    ) -> Result<RelayProfile, SelectionError>
    where
        F: FnOnce(&mut RelayRotationSelector) -> Result<RelayProfile, SelectionError>,
    {
        if settings.active_aggregate_relay_profile().is_none() {
            self.clear();
            return settings
                .active_single_relay_profile()
                .filter(|p| p.is_usable_upstream())
                .ok_or(SelectionError::NoActiveRelay);
        }
        let effective = effective_usable_aggregate(settings)?;

        let mut guard = self
            .selector
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let needs_new_selector = guard
            .as_ref()
            .map(|selector| should_rebuild(selector, &effective))
            .unwrap_or(true);
        if needs_new_selector {
            *guard = Some(RelayRotationSelector::from_settings(settings)?);
        }
        action(guard.as_mut().expect("selector initialized"))
    }

    pub fn select_for_request(
        &self,
        settings: &BackendSettings,
        context: RotationContext,
    ) -> Result<RelayProfile, SelectionError> {
        self.with_active_selector(
            settings,
            |selector, effective| {
                selector.aggregate.id != effective.id
                    || selector.aggregate.strategy != effective.strategy
            },
            |selector| selector.select(settings, context),
        )
    }

    pub fn select_for_probe(
        &self,
        settings: &BackendSettings,
    ) -> Result<RelayProfile, SelectionError> {
        self.with_active_selector(
            settings,
            |selector, effective| selector.aggregate != *effective,
            |selector| selector.peek(settings),
        )
    }

    pub fn record_request_event(&self, settings: &BackendSettings, event: RotationEvent) {
        self.record_request_event_for(settings, None, event);
    }

    pub fn record_request_event_for(
        &self,
        settings: &BackendSettings,
        failed_relay_id: Option<&str>,
        event: RotationEvent,
    ) {
        let Ok(effective) = effective_usable_aggregate(settings) else {
            return;
        };
        let mut guard = self
            .selector
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(selector) = guard
            .as_mut()
            .filter(|selector| selector.aggregate.id == effective.id)
        {
            let _ = selector.sync_usable_members(settings);
            selector.record_event_for(failed_relay_id, event);
        }
    }

    pub fn record_request_failure(&self, settings: &BackendSettings) {
        self.record_request_event(settings, RotationEvent::Failure);
    }

    pub fn record_request_failure_for(&self, settings: &BackendSettings, failed_relay_id: &str) {
        self.record_request_event_for(settings, Some(failed_relay_id), RotationEvent::Failure);
    }

    fn clear(&self) {
        let mut guard = self
            .selector
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = None;
    }
}

impl RelayRotationSelector {
    pub fn from_settings(settings: &BackendSettings) -> Result<Self, SelectionError> {
        let aggregate = effective_usable_aggregate(settings)?;
        Ok(Self {
            aggregate,
            failover_index: 0,
            request_index: 0,
            weighted_member_index: 0,
            weighted_requests_served: 0,
            conversation_assignments: HashMap::new(),
        })
    }

    pub fn select(
        &mut self,
        settings: &BackendSettings,
        context: RotationContext,
    ) -> Result<RelayProfile, SelectionError> {
        self.sync_usable_members(settings)?;
        let relay_id = match self.aggregate.strategy {
            AggregateRelayStrategy::Failover => self.member_id_at(self.failover_index),
            AggregateRelayStrategy::ConversationRoundRobin => {
                self.select_for_conversation(context.conversation_id)
            }
            AggregateRelayStrategy::RequestRoundRobin => self.select_next_request(),
            AggregateRelayStrategy::WeightedRoundRobin => self.select_next_weighted(),
        };
        relay_profile_by_id(settings, &relay_id).ok_or_else(|| SelectionError::UnknownMemberRelay {
            aggregate_id: self.aggregate.id.clone(),
            relay_id,
        })
    }

    pub fn peek(&self, settings: &BackendSettings) -> Result<RelayProfile, SelectionError> {
        let effective = effective_usable_aggregate_for(settings, &self.aggregate)?;
        let idx = match self.aggregate.strategy {
            AggregateRelayStrategy::Failover => self.failover_index,
            AggregateRelayStrategy::ConversationRoundRobin
            | AggregateRelayStrategy::RequestRoundRobin => self.request_index,
            AggregateRelayStrategy::WeightedRoundRobin => self.weighted_member_index,
        };
        let relay_id = effective.members[idx % effective.members.len()]
            .relay_id
            .clone();
        relay_profile_by_id(settings, &relay_id).ok_or_else(|| SelectionError::UnknownMemberRelay {
            aggregate_id: self.aggregate.id.clone(),
            relay_id,
        })
    }

    pub fn record_event(&mut self, event: RotationEvent) {
        self.record_event_for(None, event);
    }

    pub fn record_event_for(&mut self, failed_relay_id: Option<&str>, event: RotationEvent) {
        if event == RotationEvent::Failure
            && self.aggregate.strategy == AggregateRelayStrategy::Failover
            && !self.aggregate.members.is_empty()
        {
            if let Some(failed_id) = failed_relay_id {
                let current_id = self.member_id_at(self.failover_index);
                if current_id != failed_id {
                    return;
                }
            }
            self.failover_index = (self.failover_index + 1) % self.aggregate.members.len();
        }
    }

    fn sync_usable_members(&mut self, settings: &BackendSettings) -> Result<(), SelectionError> {
        let effective = effective_usable_aggregate(settings)?;
        if effective != self.aggregate {
            let valid_ids: std::collections::HashSet<&str> = effective
                .members
                .iter()
                .map(|m| m.relay_id.as_str())
                .collect();
            self.conversation_assignments
                .retain(|_, v| valid_ids.contains(v.as_str()));
            self.aggregate = effective;
            let len = self.aggregate.members.len();
            self.failover_index %= len;
            self.request_index %= len;
            self.weighted_member_index %= len;
            self.weighted_requests_served = 0;
        }
        Ok(())
    }

    fn select_for_conversation(&mut self, conversation_id: Option<String>) -> String {
        let Some(conversation_id) = conversation_id else {
            return self.select_next_request();
        };
        if let Some(relay_id) = self.conversation_assignments.get(&conversation_id) {
            if self
                .aggregate
                .members
                .iter()
                .any(|m| &m.relay_id == relay_id)
            {
                return relay_id.clone();
            }
        }

        let relay_id = self.select_next_request();
        self.conversation_assignments
            .insert(conversation_id, relay_id.clone());
        relay_id
    }

    fn select_next_request(&mut self) -> String {
        let relay_id = self.member_id_at(self.request_index);
        self.request_index = (self.request_index + 1) % self.aggregate.members.len();
        relay_id
    }

    fn select_next_weighted(&mut self) -> String {
        let member = &self.aggregate.members[self.weighted_member_index];
        let relay_id = member.relay_id.clone();
        self.weighted_requests_served += 1;
        if self.weighted_requests_served >= member.weight.max(1) {
            self.weighted_requests_served = 0;
            self.weighted_member_index =
                (self.weighted_member_index + 1) % self.aggregate.members.len();
        }
        relay_id
    }

    fn member_id_at(&self, index: usize) -> String {
        self.aggregate.members[index % self.aggregate.members.len()]
            .relay_id
            .clone()
    }
}

pub fn select_relay_for_request(
    settings: &BackendSettings,
    context: RotationContext,
) -> Result<RelayProfile, SelectionError> {
    global_registry().select_for_request(settings, context)
}

pub fn select_relay_for_probe(settings: &BackendSettings) -> Result<RelayProfile, SelectionError> {
    global_registry().select_for_probe(settings)
}

pub fn fallback_relays_after(
    settings: &BackendSettings,
    relay_id: &str,
) -> Result<Vec<RelayProfile>, SelectionError> {
    let Some(active_aggregate) = settings.active_aggregate_relay_profile() else {
        return Ok(Vec::new());
    };
    let usable = active_aggregate
        .members
        .iter()
        .filter_map(|member| {
            relay_profile_by_id(settings, &member.relay_id).filter(|r| r.is_usable_upstream())
        })
        .collect::<Vec<_>>();
    if usable.len() <= 1 {
        return Ok(Vec::new());
    }
    let start_index = usable
        .iter()
        .position(|relay| relay.id == relay_id)
        .map(|index| index + 1)
        .unwrap_or(0);
    Ok((0..usable.len().saturating_sub(1))
        .map(|offset| usable[(start_index + offset) % usable.len()].clone())
        .collect())
}

pub fn record_relay_request_event(settings: &BackendSettings, event: RotationEvent) {
    global_registry().record_request_event(settings, event);
}

pub fn record_relay_request_event_for(
    settings: &BackendSettings,
    failed_relay_id: Option<&str>,
    event: RotationEvent,
) {
    global_registry().record_request_event_for(settings, failed_relay_id, event);
}

pub fn record_relay_request_failure(settings: &BackendSettings) {
    global_registry().record_request_failure(settings);
}

pub fn record_relay_request_failure_for(settings: &BackendSettings, failed_relay_id: &str) {
    global_registry().record_request_failure_for(settings, failed_relay_id);
}

fn active_aggregate(settings: &BackendSettings) -> Result<&AggregateRelayProfile, SelectionError> {
    let active_id = settings
        .active_aggregate_relay_profile()
        .map(|aggregate| aggregate.id)
        .ok_or(SelectionError::NoActiveAggregate)?;

    settings
        .aggregate_relay_profiles
        .iter()
        .find(|aggregate| aggregate.id == active_id)
        .ok_or(SelectionError::NoActiveAggregate)
}

/// 过滤聚合组内所有可用成员：临时禁用单个成员时仅跳过该成员，其余启用成员继续正常轮转/容灾；
/// 仅当聚合组为空或所有成员均不可用时返回错误。
fn effective_usable_aggregate(
    settings: &BackendSettings,
) -> Result<AggregateRelayProfile, SelectionError> {
    let aggregate = active_aggregate(settings)?;
    effective_usable_aggregate_for(settings, aggregate)
}

fn effective_usable_aggregate_for(
    settings: &BackendSettings,
    aggregate: &AggregateRelayProfile,
) -> Result<AggregateRelayProfile, SelectionError> {
    if aggregate.members.is_empty() {
        return Err(SelectionError::EmptyAggregateMembers {
            aggregate_id: aggregate.id.clone(),
        });
    }

    let relay_by_id = settings
        .relay_profiles
        .iter()
        .map(|profile| (profile.id.as_str(), profile))
        .collect::<HashMap<_, _>>();
    let mut usable_members = Vec::new();
    let mut first_error: Option<SelectionError> = None;
    for member in &aggregate.members {
        let Some(relay) = relay_by_id.get(member.relay_id.as_str()) else {
            if first_error.is_none() {
                first_error = Some(SelectionError::UnknownMemberRelay {
                    aggregate_id: aggregate.id.clone(),
                    relay_id: member.relay_id.clone(),
                });
            }
            continue;
        };
        if !relay.is_usable_upstream() {
            if first_error.is_none() {
                first_error = Some(SelectionError::InvalidMemberRelay {
                    aggregate_id: aggregate.id.clone(),
                    relay_id: member.relay_id.clone(),
                });
            }
            continue;
        }
        usable_members.push(member.clone());
    }
    if usable_members.is_empty() {
        return Err(
            first_error.unwrap_or_else(|| SelectionError::EmptyAggregateMembers {
                aggregate_id: aggregate.id.clone(),
            }),
        );
    }
    let mut effective = aggregate.clone();
    effective.members = usable_members;
    Ok(effective)
}

fn relay_profile_by_id(settings: &BackendSettings, relay_id: &str) -> Option<RelayProfile> {
    settings
        .relay_profiles
        .iter()
        .find(|profile| profile.id == relay_id)
        .cloned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::AggregateRelayMember;

    #[test]
    fn maximum_weight_boundary_advances_without_overflow() {
        let mut selector = RelayRotationSelector {
            aggregate: AggregateRelayProfile {
                id: "weighted-boundary".to_string(),
                name: String::new(),
                strategy: AggregateRelayStrategy::WeightedRoundRobin,
                members: vec![
                    AggregateRelayMember {
                        relay_id: "a".to_string(),
                        weight: u32::MAX,
                    },
                    AggregateRelayMember {
                        relay_id: "b".to_string(),
                        weight: 1,
                    },
                ],
            },
            failover_index: 0,
            request_index: 0,
            weighted_member_index: 0,
            weighted_requests_served: u32::MAX - 1,
            conversation_assignments: HashMap::new(),
        };
        assert_eq!(selector.select_next_weighted(), "a");
        assert_eq!(selector.select_next_weighted(), "b");
        assert_eq!(selector.select_next_weighted(), "a");
        assert_eq!(selector.weighted_requests_served, 1);
    }

    #[test]
    fn with_active_selector_table_covers_fallback_rebuild_and_actions() {
        let make_relay = |id: &str, enabled: bool| RelayProfile {
            id: id.to_string(),
            name: id.to_string(),
            base_url: format!("https://{id}.example/v1"),
            api_key: format!("sk-{id}"),
            enabled,
            weight: 1,
            ..RelayProfile::default()
        };
        let make_aggregate = |members: Vec<&str>| AggregateRelayProfile {
            id: "agg-1".to_string(),
            name: "agg".to_string(),
            strategy: AggregateRelayStrategy::RequestRoundRobin,
            members: members
                .into_iter()
                .map(|id| AggregateRelayMember {
                    relay_id: id.to_string(),
                    weight: 1,
                })
                .collect(),
        };

        let registry = RelayRotationRegistry::default();

        // 1. 聚合激活：先选一次把 request_index 推进到 1，随后成员列表变化。
        let initial_settings = BackendSettings {
            relay_profiles: vec![
                make_relay("a", true),
                make_relay("b", true),
                make_relay("c", true),
            ],
            aggregate_relay_profiles: vec![make_aggregate(vec!["a", "b", "c"])],
            active_aggregate_relay_id: "agg-1".to_string(),
            ..BackendSettings::default()
        };
        assert_eq!(
            registry
                .select_for_request(&initial_settings, RotationContext::default())
                .unwrap()
                .id,
            "a"
        );

        let updated_members = BackendSettings {
            relay_profiles: vec![
                make_relay("a", true),
                make_relay("b", true),
                make_relay("c", true),
            ],
            aggregate_relay_profiles: vec![make_aggregate(vec!["a", "b"])],
            active_aggregate_relay_id: "agg-1".to_string(),
            ..BackendSettings::default()
        };

        // 差异 1：仅 id/strategy 变化重建（select_for_request 语义）保留 request_index=1 -> 选中 "b"。
        let kept = registry
            .with_active_selector(
                &updated_members,
                |s, eff| s.aggregate.id != eff.id || s.aggregate.strategy != eff.strategy,
                |s| s.select(&updated_members, RotationContext::default()),
            )
            .unwrap();
        assert_eq!(kept.id, "b");

        // 推进后成员再变回 3 个：差异 2：完整比对 aggregate（select_for_probe 语义）会重建 -> peek 返回 "a"。
        let rebuilt = registry
            .with_active_selector(
                &initial_settings,
                |s, eff| s.aggregate != *eff,
                |s| s.peek(&initial_settings),
            )
            .unwrap();
        assert_eq!(rebuilt.id, "a");

        // 3. 无聚合回退：有可用单中继返回该中继且清空选择器；无可用单中继返回 NoActiveRelay。
        let single_ok = BackendSettings {
            relay_profiles: vec![make_relay("solo", true)],
            active_relay_id: "solo".to_string(),
            ..BackendSettings::default()
        };
        let single_disabled = BackendSettings {
            relay_profiles: vec![make_relay("solo", false)],
            active_relay_id: "solo".to_string(),
            ..BackendSettings::default()
        };
        assert_eq!(
            registry
                .with_active_selector(&single_ok, |_, _| false, |s| s.peek(&single_ok))
                .unwrap()
                .id,
            "solo"
        );
        assert!(registry.selector.lock().unwrap().is_none());
        assert_eq!(
            registry.with_active_selector(
                &single_disabled,
                |_, _| false,
                |s| s.peek(&single_disabled),
            ),
            Err(SelectionError::NoActiveRelay)
        );
    }
}
