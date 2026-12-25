# Elves 产品规范索引

设计、实现、审查或验收界面前，先读 [DESIGN.md](../../DESIGN.md) 的通用规则，再读 [Elves 主规范](core/product-behavior.md) 中的全局约定。按下面的任务选择业务章节，涉及特定客户端或实例时再查对应差异。

例如，修改 Android 上 Claude 会话的排队编辑，先查[排队消息取回与编辑](sessions/messaging.md#排队消息取回与编辑)，再核对 [Claude 的接回规则](providers/claude.md#claude-会话退出与启动接回)和[手机会话操作](clients/mobile-web-pwa-android.md#会话与设置)。涉及草稿恢复时再查[编辑位置](sessions/composer.md#会话切换后的编辑位置)。

## 全局、控件与设置

| 任务 | 规则归属 | 常用章节 |
| --- | --- | --- |
| 产品定位、跨端入口、连接状态 | [产品行为与交互](core/product-behavior.md) | [主导航与退出](core/product-behavior.md#统一左侧主导航)、[项目视图](core/product-behavior.md#远程项目视图) |
| 菜单、表单、弹窗、滚动条 | [公共控件](core/components.md) | [统一菜单](core/components.md#统一菜单组件)、[搜索框](core/components.md#菜单搜索框)、[方向](core/components.md#弹出菜单的水平展开方向)、[定位例外](core/components.md#已有特殊定位规则) |
| 设置分组、外观、共享范围、代理管理器 | [设置与同步](core/settings.md) | [发送快捷键](core/settings.md#会话发送与快捷键)、[主题](core/settings.md#外观与主题)、[文案](core/settings.md#设置文案与状态口径)、[代理管理器](core/settings.md#代理管理器与本地代理) |
| 实例接入、API、模型、扩展、权限 | [会话实例](core/instances.md) | [接入方式](core/instances.md#会话实例页面布局与接入方式)、[模型与压缩](core/instances.md#实例模型与压缩)、[钩子、Skills 与 MCP](core/instances.md#钩子skills-与-mcp) |

## 会话与工作区

| 任务 | 规则归属 | 常用章节 |
| --- | --- | --- |
| 侧栏、命名、置顶、占用、分支、删除 | [会话生命周期](sessions/lifecycle.md) | [会话命名](sessions/lifecycle.md#会话命名)、[分支](sessions/lifecycle.md#分支到新聊天)、[侧边标签](sessions/lifecycle.md#子会话的侧边标签)、[永久删除](sessions/lifecycle.md#各实例统一永久删除) |
| 正文滚动、流式输出、未读、任务 | [会话正文](sessions/conversation.md) | [滚动跟随](sessions/conversation.md#流式展示与滚动跟随)、[未读](sessions/conversation.md#会话正文阅读与未读)、[任务清单](sessions/conversation.md#会话任务清单恢复)、[后台任务](sessions/conversation.md#后台任务展示) |
| 草稿、焦点、附件、引用、命令 | [编辑区](sessions/composer.md) | [图片输入](sessions/composer.md#图片输入格式)、[多源引用](sessions/composer.md#多源内容引用)、[斜杠命令](sessions/composer.md#会话编辑区斜杠命令)、[提示词优化](sessions/composer.md#提示词优化) |
| 发送、引导、定时、编辑、问答与审批 | [消息与回执](sessions/messaging.md) | [回执归属](sessions/messaging.md#会话操作回执的归属)、[排队编辑](sessions/messaging.md#排队消息取回与编辑)、[定时发送](sessions/messaging.md#会话定时发送)、[错误与重试](sessions/messaging.md#错误提示原位重试与暂停队列)、[问答与审核](sessions/messaging.md#问答与审核弹窗停靠与输入区联动) |
| Token、耗时、费用、额度、压缩展示 | [用量与统计](sessions/usage.md) | [格式化](sessions/usage.md#统一-token-与时间格式化)、[费用](sessions/usage.md#费用估算与耗时指标)、[额度](sessions/usage.md#claude-额度底栏显示)、[压缩详情](sessions/usage.md#上下文压缩详情) |
| 正文文件操作、预览、刷新 | [文件与变更](sessions/files.md) | [文件引用菜单](sessions/files.md#正文文件引用右键菜单)、[媒体](sessions/files.md#文件页内的图片与媒体)、[变更更新](sessions/files.md#变更页面实时更新) |
| 右侧面板、子智能体、关联会话 | [工作区工具与关联会话](sessions/workspace-tools-and-side-sessions.md) | [入口与层级](sessions/workspace-tools-and-side-sessions.md#菜单入口与页面层级)、[侧边会话](sessions/workspace-tools-and-side-sessions.md#侧边会话)、[子智能体](sessions/workspace-tools-and-side-sessions.md#子智能体) |
| 历史加载、缓存与失效 | [会话历史、展示缓存与恢复](sessions/display-cache-and-recovery.md) | [分页](sessions/display-cache-and-recovery.md#历史加载与分页)、[阅读位置](sessions/display-cache-and-recovery.md#会话与阅读位置) |

## 实例、客户端与实现

| 涉及对象 | 补充阅读 |
| --- | --- |
| 单个或多个实例 | [Codex](providers/codex.md) 的侧边创建、历史编辑；[Claude](providers/claude.md) 的账号、占用、退出与恢复；[Antigravity](providers/antigravity.md) 的 ACP 能力、送达、更新与限制。涉及多个实例时逐一核对。 |
| Windows 客户端 | [本机工作区](clients/windows-workspace.md)：启动与授权、原生窗口、托盘、[Open in](clients/windows-workspace.md#open-in-的应用识别与前台显示)、安装与更新 |
| 手机网页、PWA、Android | [手机与 Android](clients/mobile-web-pwa-android.md)：移动端导航、滚动与编辑区、[内置浏览器](clients/mobile-web-pwa-android.md#android-内置浏览器与网络诊断)、连接恢复 |
| 远程接入与操作步骤 | [远程会话接入与操作指南](sessions/remote-access-guide.md)：[启用与连接](sessions/remote-access-guide.md#启用与连接)、[认证与控制权限](sessions/remote-access-guide.md#认证与控制权限)、断线排查 |
| 前端实现与验收 | [工作区前端架构与公共组件](frontend/workspace-architecture-and-components.md)：分层、[菜单与弹层接口](frontend/workspace-architecture-and-components.md#菜单与弹层规格)、资源登记及检查入口 |

## 维护规则

- 每条已确认的规则只在一个章节维护。跨端共性写在业务专题，实例或客户端特有的条件和例外写在对应专题，并链接到共性规则；不要把整段规则复制回主规范或操作指南。
- 修改产品约定时同步核对实现处的需求注释。引用具体规则用 `相对路径.md#章节锚点`，不用行号。移动或改名后，检查索引、正文互链、代码注释和测试说明，确保目标文件与标题存在。
- 新专题以 100～250 行为参考。超过 300 行或 60 KB 时按职责评估拆分；短专题不为凑行数合并无关内容。长段落按条件、操作与结果分段，保留例外和验证边界。
- 操作指南、实现说明和[历史验收记录](../validation/)不能覆盖现行产品规则。记录与规范不一致时，保留当时的验证事实，不把当前源码或未验收的行为描述为已上线。
