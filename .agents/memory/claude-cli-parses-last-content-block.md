---
name: claude-cli-parses-last-content-block
description: Claude CLI（stream-json）只解析一条用户消息里的最后一个内容块，且必须是文字；决定 /技能、@文件、@agent-名、ultrathink 会不会触发，也决定引用、图片、交接历史该怎么排
metadata:
  type: reference
---

2026-12-24 用真实 Claude CLI 2.1.337 加本地模拟接口测清，可用 `docs/待跟进/attachments/OPT-039/claude_blocks.py` 重跑（约 12 秒，不花额度）。

- 只解析 `message.content` 的**最后一块**，而且要是 `text`。`shouldQuery:false` 写入历史也一样。
- 最后一块里：开头的 `/技能` 会执行；前面是开头、空白或 `。、？！` 的 `@真实路径`（到空白为止，去掉末尾标点和中文；`@"带 空格"` 到右引号） 附带内容（约 380 KB 的文件只给提示，目录只 `ls`）、`@agent-Explore` 让 CLI 告诉模型“用户想调用该子代理”、`ultrathink` 要求想得更深。反引号能挡住 `@`。`ultracode`、`!命令`、引用里的 `/命令`、不存在的 `@param` 都没反应。
- 前面的块原样送到模型，什么都不触发。`[引用, "/技能 提问"]` 时技能照常执行、模型也看得到引用，但转录的命令行里没有引用（引用在 isMeta 伴随行），`$ARGUMENTS` 也收不到；`context: fork` 的技能同样能收到前一块。
- 执行中的引导（`priority:next`）整条都不解析：引用、用户自己写的 `@文件`、图片路径都只是文字，CLI 用换行把各块拼起来给模型。
- Elves 发给 CLI 的帧只在 `claude_sdk/peer.rs` 的 `send` 里构造；图片由读取器存成文件，以 `\n@路径` 接在文字末尾，**不是** `input_content` 里的图片块。OPT-039 的做法（已提交 `09f1fb18f`，随 v0.2.0 发布，真实 CLI 验证本机和 WSL 共 16 个场景通过）：顶部引用单独一块（`message_blocks`），分不开的三种（行内短引用、技能带引用、只有引用）只给会生效的写法套反引号（`claude/quoted_mentions.rs`）。
- Codex 相反：`$技能名` 扫描全部文字（官方源码 `codex-rs/skills/src/mentions.rs`，反引号、标点都挡不住），没有干净的规避办法；T3 Code 也没处理。

**坑：** 判断“会不会展开”时，内容块的顺序本身就是变量，而且必须用 Elves 真正发出的帧来测。我错过两次：测历史时把图片放最后，误判“不会展开”；又拿 `input_content` 的结构当成实际帧，误报“带图片时技能和 @文件 失效”，都写进过文档，后来才更正。

相关：[[opt037-cross-instance-review-20261223]]、[[claude-sdk-transport-live-testing]]
