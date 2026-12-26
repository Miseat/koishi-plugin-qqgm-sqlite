# 更新日志

## 1.2.1

正式版（收口 `1.2.1-1`，closes #2）。

### 修复

- **修复整理/压缩记忆时 SQLite 旧记录只增不删（closes #2）**：
  - `lib/db.js` 新增 `extractMemoryBody()`，在 `MemoryStore.commit()` 删除旧条目时自动剥离 `## 时间 · 标签\n` Markdown 标题头（同时兼容完整 Markdown 块与纯正文两种入参）；
  - 改为去重后按 `hash` 或 `content` 精确匹配删除，并用 `BEGIN / COMMIT / ROLLBACK` 事务包裹 `DELETE + INSERT` 保证原子性；
  - 记录 `this.lastCommitRemoved` 供主插件准确统计真实删除条数（返回值格式保持 100% 兼容）。

### 兼容性

- 100% 向后兼容 `1.2.0`，无表结构变更；回滚可执行 `git checkout v1.2.0` 或重装 `@nestim/koishi-plugin-qqgm-sqlite@1.2.0`。

### 测试

- 新增 `render() -> split -> commit(remove)` 删除闭环与纯正文 `remove` 测试，全量 7/7 通过。

## 1.2.1-1（实验预发布）

> 实验分支 `exp/v1.2.1`（refs #2），可按 tag `v1.2.1-1` 回滚，未发布正式版。

### 修复

- **修复整理/压缩记忆时 SQLite 旧记录只增不删（refs #2）**：
  - `lib/db.js` 新增 `extractMemoryBody()`，在 `MemoryStore.commit()` 删除旧条目时自动剥离 `## 时间 · 标签\n` Markdown 标题头（同时兼容完整 Markdown 块与纯正文两种入参）；
  - 改为按 `hash` 或 `content` 精确匹配删除，去重后使用 `BEGIN/COMMIT/ROLLBACK` 事务包裹 `DELETE + INSERT` 保证原子性；
  - 记录 `this.lastCommitRemoved` 供主插件准确统计真实删除数，返回值格式保持 100% 兼容。

### 测试

- 新增 `render() -> split -> commit(remove)` 删除闭环与纯正文 `remove` 测试，全量 7/7 通过。

## 1.2.0

正式版：统一库从「记忆 / 黑名单 / 词库」扩展为 Agent 数据底座（收口 1.2.0-1 ~ 1.2.0-4 全部实验迭代，详见下方各预发布条目）。

### 新增

- **Agent 决策与结果持久化**：新增 `agent_decisions`、`agent_outcomes`、`agent_policy_versions` 表与 `AgentDecisionStore`（`db.agent`），支撑处置复盘、可回滚决策、宽限期自动 `upheld` 与策略版本化；
- **群消息与话题**：新增 `agent_messages`（按群稳定单调 `seq`，默认 30 天自动清理）与 `agent_topics`（`candidate → active → drifting → retired` 生命周期状态机）；
- **混合记忆检索**：`memories` 补列 `topic_id` / `source_seqs` / `confidence` / `pinned` / `status` / `source`，新增中文 bigram 混合检索 `searchHybrid`、软失效 `softInvalidate` 与 Mem0 式旧记忆自动软失效 `supersedeSimilar`；
- **反思记忆防自我污染与双向恢复**：`source` 区分 `manual` / `auto` / `reflection`，检索时反思降权（×0.72）、人工提权（×1.12）；新增 `reflection_rejections` 指纹表与 `listReflections` / `rejectReflection` / `restoreReflection`，支持一键撤销并禁止同类结论重写、随时恢复。

### 兼容性

- 老库启动自动建表并安全 `ALTER TABLE` 补列，无需手工迁移；
- 配套主插件 `2.0.0`（Agent 决策 / 反思能力）与 WebUI `1.2.0`（处置复盘、反思记忆卡片）；主插件 `1.7.2+` 仍可只使用记忆 / 黑名单 / 词库。

### 测试

- 全量测试通过。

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
