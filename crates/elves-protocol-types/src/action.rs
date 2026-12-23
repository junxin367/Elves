//! Harness 后端动作强类型枚举（对外协议字符串零变更）。
//!
//! 将 `call_backend` 与三后端 `command()` 分发从裸字符串收敛为两层强类型枚举：
//! - `ReadAction`（22 个只读动作）；
//! - `CommandAction`（34 个写动作，其中 8 个队列编辑动作归入 `QueueAction`）；
//! - `HarnessAction::Other(String)` 保留未知动作原样，确保既有错误码与审计日志不变。
//! 三个后端的 `command_action` 对 `CommandAction` 做无 `_ =>` 通配臂的穷尽匹配，
//! 新增写动作时编译器会在三处同步提示显式处理或拒绝。

/// `call_backend` 入口统一解析后的动作表示；保留 `Other(String)` 维持未知动作现有行为与日志原样。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HarnessAction {
    Read(ReadAction),
    Command(CommandAction),
    Other(String),
}

/// `call_backend` 路由的 22 个只读动作。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadAction {
    Sidebar,
    Thread,
    History,
    WorkspaceContext,
    Models,
    Skills,
    Queue,
    QueueEdit,
    SendState,
    RelatedThreads,
    BackgroundTasks,
    BackgroundTaskRecords,
    BackgroundTaskDetail,
    SessionMetrics,
    ClaudeUsage,
    AntigravityUsage,
    ProjectTrust,
    NewSessionDefaults,
    Fast,
    Notifications,
    SidePresence,
    Events,
}

/// 三后端 `command()` 的穷尽写动作集（27 个独立写动作 + 8 个队列编辑动作 = 35 个）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandAction {
    Send,
    RetryTurn,
    Stop,
    Compact,
    EditMessage,
    SetGoal,
    UpdateGoal,
    SteerQueued,
    Queue(QueueAction),
    Approve,
    Answer,
    Create,
    ForkThread,
    DeleteThread,
    WarmSession,
    CreateSideThread,
    CloseSideThread,
    PersistSideThread,
    MarkRead,
    MarkUnread,
    PinThread,
    Rename,
    PinProject,
    Sort,
    SetPermissions,
    SetFast,
    StopBackgroundTask,
    ReleaseExternalHolders,
}

/// 8 个待发送队列编辑动作子枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueAction {
    Remove,
    Pause,
    Resume,
    Reorder,
    BeginEdit,
    Edit,
    CancelEdit,
    DismissEdit,
}

impl QueueAction {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Remove => "removeQueued",
            Self::Pause => "pauseQueued",
            Self::Resume => "resumeQueued",
            Self::Reorder => "reorderQueued",
            Self::BeginEdit => "beginQueuedEdit",
            Self::Edit => "editQueued",
            Self::CancelEdit => "cancelQueuedEdit",
            Self::DismissEdit => "dismissQueuedEdit",
        }
    }
}

impl ReadAction {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Sidebar => "sidebar",
            Self::Thread => "thread",
            Self::History => "history",
            Self::WorkspaceContext => "workspaceContext",
            Self::Models => "models",
            Self::Skills => "skills",
            Self::Queue => "queue",
            Self::QueueEdit => "queueEdit",
            Self::SendState => "sendState",
            Self::RelatedThreads => "relatedThreads",
            Self::BackgroundTasks => "backgroundTasks",
            Self::BackgroundTaskRecords => "backgroundTaskRecords",
            Self::BackgroundTaskDetail => "backgroundTaskDetail",
            Self::SessionMetrics => "sessionMetrics",
            Self::ClaudeUsage => "claudeUsage",
            Self::AntigravityUsage => "antigravityUsage",
            Self::ProjectTrust => "projectTrust",
            Self::NewSessionDefaults => "newSessionDefaults",
            Self::Fast => "fast",
            Self::Notifications => "notifications",
            Self::SidePresence => "sidePresence",
            Self::Events => "events",
        }
    }

    /// 子代理只读查看页在进入后端前允许放行的只读动作（含统计与额度）。
    pub const fn allowed_for_subagent_preflight(self) -> bool {
        matches!(
            self,
            Self::Thread
                | Self::History
                | Self::WorkspaceContext
                | Self::Models
                | Self::Skills
                | Self::Queue
                | Self::RelatedThreads
                | Self::SessionMetrics
                | Self::ClaudeUsage
                | Self::AntigravityUsage
        )
    }

    /// 子代理只读查看页路由到具体后端时允许的只读动作。
    pub const fn allowed_for_subagent_backend(self) -> bool {
        matches!(
            self,
            Self::Thread
                | Self::History
                | Self::WorkspaceContext
                | Self::Models
                | Self::Skills
                | Self::Queue
                | Self::RelatedThreads
        )
    }
}

impl CommandAction {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Send => "send",
            Self::RetryTurn => "retryTurn",
            Self::Stop => "stop",
            Self::Compact => "compact",
            Self::EditMessage => "editMessage",
            Self::SetGoal => "setGoal",
            Self::UpdateGoal => "updateGoal",
            Self::SteerQueued => "steerQueued",
            Self::Queue(q) => q.as_str(),
            Self::Approve => "approve",
            Self::Answer => "answer",
            Self::Create => "create",
            Self::ForkThread => "forkThread",
            Self::DeleteThread => "deleteThread",
            Self::WarmSession => "warmSession",
            Self::CreateSideThread => "createSideThread",
            Self::CloseSideThread => "closeSideThread",
            Self::PersistSideThread => "persistSideThread",
            Self::MarkRead => "markRead",
            Self::MarkUnread => "markUnread",
            Self::PinThread => "pinThread",
            Self::Rename => "rename",
            Self::PinProject => "pinProject",
            Self::Sort => "sort",
            Self::SetPermissions => "setPermissions",
            Self::SetFast => "setFast",
            Self::StopBackgroundTask => "stopBackgroundTask",
            Self::ReleaseExternalHolders => "releaseExternalHolders",
        }
    }

    /// 判断是否为会话元数据变更（已读/标未读/置顶/重命名），用于免取会话发送锁的前置短路。
    pub const fn is_metadata(self) -> bool {
        matches!(
            self,
            Self::MarkRead | Self::MarkUnread | Self::PinThread | Self::Rename
        )
    }
}

impl HarnessAction {
    pub fn parse(action: &str) -> Self {
        match action {
            // ReadAction (22)
            "sidebar" => Self::Read(ReadAction::Sidebar),
            "thread" => Self::Read(ReadAction::Thread),
            "history" => Self::Read(ReadAction::History),
            "workspaceContext" => Self::Read(ReadAction::WorkspaceContext),
            "models" => Self::Read(ReadAction::Models),
            "skills" => Self::Read(ReadAction::Skills),
            "queue" => Self::Read(ReadAction::Queue),
            "queueEdit" => Self::Read(ReadAction::QueueEdit),
            "sendState" => Self::Read(ReadAction::SendState),
            "relatedThreads" => Self::Read(ReadAction::RelatedThreads),
            "backgroundTasks" => Self::Read(ReadAction::BackgroundTasks),
            "backgroundTaskRecords" => Self::Read(ReadAction::BackgroundTaskRecords),
            "backgroundTaskDetail" => Self::Read(ReadAction::BackgroundTaskDetail),
            "sessionMetrics" => Self::Read(ReadAction::SessionMetrics),
            "claudeUsage" => Self::Read(ReadAction::ClaudeUsage),
            "antigravityUsage" => Self::Read(ReadAction::AntigravityUsage),
            "projectTrust" => Self::Read(ReadAction::ProjectTrust),
            "newSessionDefaults" => Self::Read(ReadAction::NewSessionDefaults),
            "fast" => Self::Read(ReadAction::Fast),
            "notifications" => Self::Read(ReadAction::Notifications),
            "sidePresence" => Self::Read(ReadAction::SidePresence),
            "events" => Self::Read(ReadAction::Events),
            // CommandAction (35)
            "send" => Self::Command(CommandAction::Send),
            "retryTurn" => Self::Command(CommandAction::RetryTurn),
            "stop" => Self::Command(CommandAction::Stop),
            "compact" => Self::Command(CommandAction::Compact),
            "editMessage" => Self::Command(CommandAction::EditMessage),
            "setGoal" => Self::Command(CommandAction::SetGoal),
            "updateGoal" => Self::Command(CommandAction::UpdateGoal),
            "steerQueued" => Self::Command(CommandAction::SteerQueued),
            "removeQueued" => Self::Command(CommandAction::Queue(QueueAction::Remove)),
            "pauseQueued" => Self::Command(CommandAction::Queue(QueueAction::Pause)),
            "resumeQueued" => Self::Command(CommandAction::Queue(QueueAction::Resume)),
            "reorderQueued" => Self::Command(CommandAction::Queue(QueueAction::Reorder)),
            "beginQueuedEdit" => Self::Command(CommandAction::Queue(QueueAction::BeginEdit)),
            "editQueued" => Self::Command(CommandAction::Queue(QueueAction::Edit)),
            "cancelQueuedEdit" => Self::Command(CommandAction::Queue(QueueAction::CancelEdit)),
            "dismissQueuedEdit" => Self::Command(CommandAction::Queue(QueueAction::DismissEdit)),
            "approve" => Self::Command(CommandAction::Approve),
            "answer" => Self::Command(CommandAction::Answer),
            "create" => Self::Command(CommandAction::Create),
            "forkThread" => Self::Command(CommandAction::ForkThread),
            "deleteThread" => Self::Command(CommandAction::DeleteThread),
            "warmSession" => Self::Command(CommandAction::WarmSession),
            "createSideThread" => Self::Command(CommandAction::CreateSideThread),
            "closeSideThread" => Self::Command(CommandAction::CloseSideThread),
            "persistSideThread" => Self::Command(CommandAction::PersistSideThread),
            "markRead" => Self::Command(CommandAction::MarkRead),
            "markUnread" => Self::Command(CommandAction::MarkUnread),
            "pinThread" => Self::Command(CommandAction::PinThread),
            "rename" => Self::Command(CommandAction::Rename),
            "pinProject" => Self::Command(CommandAction::PinProject),
            "sort" => Self::Command(CommandAction::Sort),
            "setPermissions" => Self::Command(CommandAction::SetPermissions),
            "setFast" => Self::Command(CommandAction::SetFast),
            "stopBackgroundTask" => Self::Command(CommandAction::StopBackgroundTask),
            "releaseExternalHolders" => Self::Command(CommandAction::ReleaseExternalHolders),
            other => Self::Other(other.to_owned()),
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            Self::Read(r) => r.as_str(),
            Self::Command(c) => c.as_str(),
            Self::Other(raw) => raw.as_str(),
        }
    }

    pub fn as_command(&self) -> Option<CommandAction> {
        match self {
            Self::Command(c) => Some(*c),
            Self::Read(_) | Self::Other(_) => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_57_known_actions_round_trip_identically() {
        let all = [
            // 22 ReadAction
            HarnessAction::Read(ReadAction::Sidebar),
            HarnessAction::Read(ReadAction::Thread),
            HarnessAction::Read(ReadAction::History),
            HarnessAction::Read(ReadAction::WorkspaceContext),
            HarnessAction::Read(ReadAction::Models),
            HarnessAction::Read(ReadAction::Skills),
            HarnessAction::Read(ReadAction::Queue),
            HarnessAction::Read(ReadAction::QueueEdit),
            HarnessAction::Read(ReadAction::SendState),
            HarnessAction::Read(ReadAction::RelatedThreads),
            HarnessAction::Read(ReadAction::BackgroundTasks),
            HarnessAction::Read(ReadAction::BackgroundTaskRecords),
            HarnessAction::Read(ReadAction::BackgroundTaskDetail),
            HarnessAction::Read(ReadAction::SessionMetrics),
            HarnessAction::Read(ReadAction::ClaudeUsage),
            HarnessAction::Read(ReadAction::AntigravityUsage),
            HarnessAction::Read(ReadAction::ProjectTrust),
            HarnessAction::Read(ReadAction::NewSessionDefaults),
            HarnessAction::Read(ReadAction::Fast),
            HarnessAction::Read(ReadAction::Notifications),
            HarnessAction::Read(ReadAction::SidePresence),
            HarnessAction::Read(ReadAction::Events),
            // 35 CommandAction
            HarnessAction::Command(CommandAction::Send),
            HarnessAction::Command(CommandAction::RetryTurn),
            HarnessAction::Command(CommandAction::Stop),
            HarnessAction::Command(CommandAction::Compact),
            HarnessAction::Command(CommandAction::EditMessage),
            HarnessAction::Command(CommandAction::SetGoal),
            HarnessAction::Command(CommandAction::UpdateGoal),
            HarnessAction::Command(CommandAction::SteerQueued),
            HarnessAction::Command(CommandAction::Queue(QueueAction::Remove)),
            HarnessAction::Command(CommandAction::Queue(QueueAction::Pause)),
            HarnessAction::Command(CommandAction::Queue(QueueAction::Resume)),
            HarnessAction::Command(CommandAction::Queue(QueueAction::Reorder)),
            HarnessAction::Command(CommandAction::Queue(QueueAction::BeginEdit)),
            HarnessAction::Command(CommandAction::Queue(QueueAction::Edit)),
            HarnessAction::Command(CommandAction::Queue(QueueAction::CancelEdit)),
            HarnessAction::Command(CommandAction::Queue(QueueAction::DismissEdit)),
            HarnessAction::Command(CommandAction::Approve),
            HarnessAction::Command(CommandAction::Answer),
            HarnessAction::Command(CommandAction::Create),
            HarnessAction::Command(CommandAction::ForkThread),
            HarnessAction::Command(CommandAction::DeleteThread),
            HarnessAction::Command(CommandAction::WarmSession),
            HarnessAction::Command(CommandAction::CreateSideThread),
            HarnessAction::Command(CommandAction::CloseSideThread),
            HarnessAction::Command(CommandAction::PersistSideThread),
            HarnessAction::Command(CommandAction::MarkRead),
            HarnessAction::Command(CommandAction::MarkUnread),
            HarnessAction::Command(CommandAction::PinThread),
            HarnessAction::Command(CommandAction::Rename),
            HarnessAction::Command(CommandAction::PinProject),
            HarnessAction::Command(CommandAction::Sort),
            HarnessAction::Command(CommandAction::SetPermissions),
            HarnessAction::Command(CommandAction::SetFast),
            HarnessAction::Command(CommandAction::StopBackgroundTask),
            HarnessAction::Command(CommandAction::ReleaseExternalHolders),
        ];
        assert_eq!(all.len(), 57);
        assert!(CommandAction::MarkUnread.is_metadata());
        let mut seen = std::collections::HashSet::new();
        for variant in &all {
            let name = variant.as_str();
            assert!(seen.insert(name), "duplicate action name: {name}");
            assert_eq!(HarnessAction::parse(name), *variant);
        }
        let unknown = HarnessAction::parse("customUnknownAction");
        assert_eq!(unknown, HarnessAction::Other("customUnknownAction".into()));
        assert_eq!(unknown.as_str(), "customUnknownAction");
        assert!(unknown.as_command().is_none());
    }
}
