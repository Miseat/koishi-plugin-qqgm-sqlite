# 更新日志

## 1.2.0-4（实验预发布）

### 新增

- **反思记忆防自我污染护栏与双向恢复（Issue #9）**：
  - `memories` 表安全补列 `source`（`manual` / `auto` / `reflection`），新增 `reflection_rejections` 防重写指纹表；
  - `searchHybrid` 对 `source='reflection'` 降权（×0.72）、对 `manual` 提权（×1.12），保证反思优先级永远低于人工录入；
  - 新增 `listReflections`、`rejectReflection`（软失效并记录指纹防重复写回）与 `restoreReflection`（恢复生效并解除禁重写）。

## 1.2.0-3（实验预发布）

### 新增

- 新增 `agent_decisions`、`agent_outcomes`、`agent_policy_versions` 表与 `AgentDecisionStore`（`db.agent`），支撑主插件 v2.0 处置复盘、回滚、自动 upheld 与策略版本化；
- 新增 `agent_messages`（按群稳定单调 `seq` + 30 天自动清理）与 `agent_topics`（`candidate → active → drifting → retired` 生命周期状态机）；
- `memories` 表安全补列（`topic_id`、`source_seqs`、`confidence`、`pinned`、`status`），新增中文 bigram 混合检索 `searchHybrid`、软失效 `softInvalidate` 与 Mem0 式旧记忆自动软失效 `supersedeSimilar`。

### 兼容性

- 老库启动自动建表与安全 `ALTER TABLE` 补列，无需手工迁移；实验分支 `exp/v2.0`，可按 tag `v1.2.0-3` 回滚。

## 1.1.0

由 `@nestim/koishi-plugin-qqgm-memory` 改名并合并统一数据库。

- 保留原 `memdb` 记忆库管理命令：stats / list / search / add / del / migrate。
- 新增黑名单表、违禁词/强关键词/白名单词表，按群作用域存储。
- 主插件 `databaseBackend: qqgm-sqlite` 时，记忆/黑名单/词库统一走本插件。
- 启动时迁移 `Memory*.md`、`banMember_*.md`、旧记忆 SQLite，不修改原文件。
- 默认沿用 `data/qqgm-memory.sqlite`，兼容现有 WebUI 记忆页。
- 监控数据不接入，继续由 qqgm-monitor 独立管理。

## 0.1.0

首个统一数据库版本（已被 1.1.0 合并）。

- 提供可选统一 SQLite 数据库：记忆库、黑名单、违禁词/强关键词/白名单词。
- 词库按全局 + 分群覆盖保存，保持主插件现有优先级。

## 1.0.1

- 迁移时解析 `自动归纳 · 分类`，把分类写入 `category`；旧数据重跑 `migrate` 可回填。

## 1.0.0

- 记忆库 SQLite 管理：stats / list / search / add / del / migrate
- 与主插件 1.6.0 `memoryBackend=sqlite` 共用同一数据库
- 从 `Memory_*.md` 导入，保留 MD 作为回滚备份
