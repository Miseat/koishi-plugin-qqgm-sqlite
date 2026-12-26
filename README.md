# @nestim/koishi-plugin-qqgm-sqlite

> **这是主插件 [`@nestim/koishi-plugin-qq-group-manager`](https://github.com/Miseat/koishi-plugin-qq-group-manager) 的附属插件。**
> 主插件负责群管、AI 回复和记忆读写；本插件只提供可选的统一 SQLite 存储与 `memdb` 管理命令。
> 不安装本插件时，主插件按原来的 MD / 配置方式工作。

QQGM 的**可选统一数据库**与记忆库管理插件。

本插件由原 `@nestim/koishi-plugin-qqgm-memory` 改名并合并而来，保留 `memdb`
记忆管理命令，同时把以下数据统一到同一个 SQLite 文件：

- 记忆库（群聊 / 私聊 / 全局）
- 黑名单（按群）
- 违禁词、强关键词、白名单词（全局 + 按群覆盖）

不装或主插件 `databaseBackend` 保持 `builtin` 时，主插件完全保持原来的
MD / 配置行为。

监控调用记录**不在**这里，继续由 `qqgm-monitor` 自己管理。

## 相关插件

| 插件 | 作用 |
| --- | --- |
| [`@nestim/koishi-plugin-qq-group-manager`](https://github.com/Miseat/koishi-plugin-qq-group-manager) | **主插件**：群管、消息管控、记忆、AI 回复、识图、定时提醒 |
| **[`@nestim/koishi-plugin-qqgm-sqlite`](https://github.com/Miseat/koishi-plugin-qqgm-sqlite)** | **本插件**：统一数据库（记忆 / 黑名单 / 词库） |
| [`@nestim/koishi-plugin-qqgm-webui`](https://github.com/Miseat/koishi-plugin-qqgm-webui) | 图形化管理台，可直接查看统一库 |
| [`@nestim/koishi-plugin-qqgm-monitor`](https://github.com/Miseat/koishi-plugin-qqgm-monitor) | 监控与计费（数据单独存，不并入统一库） |
| [`@nestim/koishi-plugin-qqgm-chat-style`](https://github.com/Miseat/koishi-plugin-qqgm-chat-style) | 聊天风格 |
| [`@nestim/koishi-plugin-qqgm-meme`](https://github.com/Miseat/koishi-plugin-qqgm-meme) | 表情包 |
| [`@nestim/koishi-plugin-qqgm-private`](https://github.com/Miseat/koishi-plugin-qqgm-private) | 私聊回复与主动私发 |

## 安装

```sh
npm i @nestim/koishi-plugin-qqgm-sqlite
```

主插件要求 `>= 1.7.2`；Agent 决策 / 反思相关表需要主插件 `2.0.0+`（配合 WebUI `1.2.0+` 可在「处置复盘」页查看）。

## 配置

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 启用统一数据库与 `memdb` 命令 |
| `dbFile` | `data/qqgm-memory.sqlite` | 统一数据库文件，相对 Koishi 数据目录 |
| `allowedUserIds` | `[]` | 允许使用 `memdb` 的用户；留空=群主/管理员 |
| `migrate` | `true` | 启动时迁移旧数据，只迁一次 |
| `legacyMemoryDb` | `data/qqgm-memory.sqlite` | 旧记忆 SQLite；与统一库相同则跳过 |
| `legacyBlacklist` | `banMember.md` | 旧黑名单模板，扫描 `banMember_<群号>.md` |

主插件侧：

```yaml
databaseBackend: qqgm-sqlite
```

## 命令

```text
memdb stats            记忆/黑名单/词库总量、分作用域、分类
memdb list             当前群/私聊最近 10 条
memdb search 关键词    当前作用域搜索
memdb add 内容         写一条手动记忆
memdb del <id>         删除
memdb migrate          再执行一次旧数据迁移（已迁过的会跳过）
```

## 数据迁移

首次启动会从以下位置迁入，**不修改、不删除原文件**：

- `Memory.md` → 全局记忆
- `Memory_<群号>_群聊.md` → 群记忆
- `Memory_<QQ>_私聊.md` → 私聊记忆
- `banMember_<群号>.md` → 对应群黑名单
- 旧 `qqgm-memory.sqlite`（路径不同时）→ 记忆表

词库不在插件里迁移；主插件启用统一库后会把当前 `bannedWords` /
`strongKeywords` / `groupRules` 同步进库，WebUI 里仍然编辑原配置。

## Agent 数据表（主插件 2.0.0+）

主插件 v2.0 的 Agent 数据也写进同一个 SQLite：

| 表 | 内容 |
| --- | --- |
| `agent_messages` | 群历史消息，按群稳定单调 `seq`，默认保留 30 天 |
| `agent_topics` | 话题生命周期（`candidate → active → drifting → retired`） |
| `agent_decisions` | AI 管控 / 群管决策与状态（`dry_run` / `pending_approval` / `executed` / `revoked` / `upheld` 等） |
| `agent_outcomes` | 决策的后续结果、撤销与驳回原因 |
| `agent_policy_versions` | 风控策略版本快照，支持差异对比与安全回滚 |
| `reflection_rejections` | 被管理员撤销的反思记忆指纹，阻止同类错误结论再次写回 |

记忆条目按 `source` 区分 `manual` / `auto` / `reflection`：检索时人工录入提权（×1.12）、反思记忆降权（×0.72），保证模型自己的反思永远压不过人工约定。

## 对外接口

主插件和 WebUI 通过运行时探测：

```js
ctx.root.get('qqgmDb')
```

提供：

- `memory`：`render / add / commit / search / searchHybrid / deleteByKeyword / list / listAll / stats / update / remove / softInvalidate / supersedeSimilar / listReflections / rejectReflection / restoreReflection`
- `agent`：`recordDecision / getDecision / addOutcome / listOutcomes / listDecisions / autoUpholdPending / getUserRiskHistory / savePolicyVersion / getActivePolicyVersion / listPolicyVersions / rollbackPolicyVersion / recordMessage / searchMessages / pruneMessages / updateTopicState / listTopics / stats`
- `listBlacklist / addBlacklist / removeBlacklist / isBlacklisted`
- `getWordRules / syncWordRules / replaceWordRules`
- `stats / migrateLegacy / close`

## 开源

MIT。
