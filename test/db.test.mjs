import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { QqgmDatabase } = require('../lib/db.js');

function tempDb(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqgm-sqlite-'));
  const db = new QqgmDatabase(dir, { dbFile: 'data/qqgm-memory.sqlite', ...config });
  return { dir, db, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('记忆库：写入、按作用域读取、全量列表', () => {
  const { db, cleanup } = tempDb();
  try {
    db.memory.add({ kind: 'group', id: '1' }, { content: '群一记忆', label: '手动', category: '偏好' });
    db.memory.add({ kind: 'private', id: '9' }, { content: '私聊记忆', label: '手动' });
    assert.equal(db.memory.listAll().length, 2);
    assert.match(db.memory.render({ kind: 'group', id: '1' }), /群一记忆/);
    assert.doesNotMatch(db.memory.render({ kind: 'group', id: '1' }), /私聊记忆/);
    assert.deepEqual(db.memory.search({ kind: 'group', id: '1' }, '群一'), ['群一记忆']);
  } finally {
    cleanup();
  }
});

test('黑名单：按群增删查，互不影响', () => {
  const { db, cleanup } = tempDb();
  try {
    assert.equal(db.addBlacklist({ kind: 'group', id: '1' }, { qq: '692400912', name: '鱼' }), true);
    assert.equal(db.addBlacklist({ kind: 'group', id: '1' }, { qq: '692400912' }), false);
    assert.equal(db.isBlacklisted({ kind: 'group', id: '1' }, '692400912'), true);
    assert.equal(db.isBlacklisted({ kind: 'group', id: '2' }, '692400912'), false);
    assert.equal(db.listBlacklist({ kind: 'group', id: '1' })[0].name, '鱼');
    assert.equal(db.removeBlacklist({ kind: 'group', id: '1' }, '692400912'), true);
    assert.equal(db.isBlacklisted({ kind: 'group', id: '1' }, '692400912'), false);
  } finally {
    cleanup();
  }
});

test('词库：全局与分群覆盖保持主插件语义', () => {
  const { db, cleanup } = tempDb();
  try {
    db.syncWordRules({
      bannedWords: ['加群|50', '广告'],
      strongKeywords: ['美女|80'],
      groupRules: [
        { guildId: '1', bannedWords: ['群1词'], strongKeywords: [], whitelistKeywords: ['宣传部'] },
        { guildId: '2', bannedWords: [], strongKeywords: ['强2'], whitelistKeywords: [] },
      ],
    });

    const global = db.getWordRules({ kind: 'group', id: '3' });
    assert.deepEqual(global.bannedWords, ['加群|50', '广告']);
    assert.deepEqual(global.strongKeywords, ['美女|80']);
    assert.deepEqual(global.whitelistKeywords, []);
    assert.equal(global.hasGroupRule, false);

    const group1 = db.getWordRules({ kind: 'group', id: '1' });
    assert.deepEqual(group1.bannedWords, ['群1词'], '群规则存在时不再继承全局违禁词');
    assert.deepEqual(group1.strongKeywords, ['美女|80'], '群强关键词为空时回退全局');
    assert.deepEqual(group1.whitelistKeywords, ['宣传部']);
    assert.equal(group1.hasGroupRule, true);

    const group2 = db.getWordRules({ kind: 'group', id: '2' });
    assert.deepEqual(group2.bannedWords, [], '群规则存在但违禁词为空时就是空');
    assert.deepEqual(group2.strongKeywords, ['强2']);
  } finally {
    cleanup();
  }
});

test('迁移：Memory*.md 与 banMember_*.md 只迁一次且不改原文件', () => {
  const { dir, db, cleanup } = tempDb();
  try {
    fs.writeFileSync(path.join(dir, 'Memory.md'), '## 2026/12/1 10:00:00 · 手动\n全局记忆\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'Memory_123_群聊.md'), '## 2026/12/1 10:01:00 · 自动归纳 · 偏好\n群记忆\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'Memory_456_私聊.md'), '## 2026/12/1 10:02:00 · 手动\n私聊记忆\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'banMember_123.md'), '# 黑名单\n\n---\n\n## 692400912 · 鱼\n- 加入时间: 2026/12/1 10:03:00\n', 'utf8');

    const migrated = db.migrateLegacy({ legacyMemoryDb: 'data/other.sqlite', legacyBlacklist: 'banMember.md' });
    assert.ok(migrated.includes('memory-md'));
    assert.ok(migrated.includes('blacklist-md'));
    assert.equal(db.memory.listAll().length, 3);
    assert.equal(db.isBlacklisted({ kind: 'group', id: '123' }, '692400912'), true);
    assert.equal(db.memory.list({ kind: 'group', id: '123' })[0].category, '偏好');

    assert.equal(db.migrateLegacy({ legacyMemoryDb: 'data/other.sqlite', legacyBlacklist: 'banMember.md' }).length, 0);
    assert.ok(fs.existsSync(path.join(dir, 'Memory.md')));
  } finally {
    cleanup();
  }
});

test('Agent 决策、结果追加、自动 upheld 与策略版本回滚', () => {
  const { db, cleanup } = tempDb();
  try {
    const now = Date.now();
    const d1 = db.agent.recordDecision({
      groupId: '10001',
      userId: '20002',
      userName: '测试群友',
      messageId: 'm1',
      source: 'ai',
      action: 'mute',
      severity: 'medium',
      durationMin: 10,
      deleted: true,
      dryRun: false,
      reason: '疑似引流广告',
      snippet: '加我领福利',
      createdAt: now - 30 * 3600_000,
    });
    assert.ok(d1.decision_id.startsWith('D'));
    assert.equal(d1.status, 'executed');

    const d2 = db.agent.recordDecision({
      groupId: '10001',
      userId: '20002',
      userName: '测试群友',
      messageId: 'm2',
      source: 'ai',
      action: 'warn',
      severity: 'low',
      dryRun: false,
      reason: '玩笑误伤',
      createdAt: now - 60_000,
    });
    const revoked = db.agent.addOutcome(d2.decision_id, {
      type: 'revoked',
      operatorId: '999',
      operatorName: '群主',
      reason: '群内老友开玩笑',
    });
    assert.equal(revoked.status, 'revoked');
    assert.equal(revoked.outcomes.length, 1);
    assert.equal(revoked.outcomes[0].type, 'revoked');

    // 超过 24h 的 d1 自动 upheld，d2 保持 revoked
    const autoCount = db.agent.autoUpholdPending(24 * 3600_000, now);
    assert.equal(autoCount, 1);
    assert.equal(db.agent.getDecision(d1.decision_id).status, 'upheld');
    assert.equal(db.agent.getDecision(d2.decision_id).status, 'revoked');

    const stats = db.agent.stats({ groupId: '10001' });
    assert.equal(stats.upheld, 1);
    assert.equal(stats.revoked, 1);
    assert.equal(stats.revokeRate, 0.5);

    const history = db.agent.getUserRiskHistory('10001', '20002', { windowDays: 30, now });
    assert.equal(history.length, 2);

    // 策略版本化与一键回滚
    const v1 = db.agent.savePolicyVersion({
      scopeKind: 'group',
      scopeId: '10001',
      params: { enableAiModeration: true, aiModerationMaxMuteMinutes: 30 },
      reason: '初始策略',
      createdBy: 'admin',
    });
    const v2 = db.agent.savePolicyVersion({
      scopeKind: 'group',
      scopeId: '10001',
      params: { enableAiModeration: true, aiModerationMaxMuteMinutes: 120 },
      reason: '加严禁言上限',
      createdBy: 'admin',
    });
    assert.equal(v1.version, 1);
    assert.equal(v2.version, 2);
    assert.equal(db.agent.getActivePolicyVersion('group', '10001').version, 2);

    const v3 = db.agent.rollbackPolicyVersion({
      scopeKind: 'group',
      scopeId: '10001',
      targetVersion: 1,
      createdBy: 'admin',
      reason: '误伤偏多',
    });
    assert.equal(v3.version, 3);
    assert.equal(v3.params.aiModerationMaxMuteMinutes, 30);
    assert.match(v3.reason, /回滚至 v1/);
    assert.equal(db.agent.listPolicyVersions({ scopeKind: 'group', scopeId: '10001' }).length, 3);
  } finally {
    cleanup();
  }
});

test('历史消息库（稳定 seq + bigram 检索）、话题生命周期状态机与混合记忆检索', () => {
  const { db, cleanup } = tempDb();
  try {
    const now = Date.now();
    const m1 = db.agent.recordMessage({
      groupId: '10001',
      messageId: 'mid-1',
      userId: '2001',
      userName: '小明',
      content: '今晚九点开黑打瓦罗兰特，有人来吗？',
      createdAt: now - 3600_000,
    });
    const m2 = db.agent.recordMessage({
      groupId: '10001',
      messageId: 'mid-2',
      userId: '2002',
      userName: '小红',
      content: '我下班晚点，九点半上号',
      createdAt: now - 1800_000,
    });
    // 重复 messageId 不递增 seq
    const m1Dup = db.agent.recordMessage({
      groupId: '10001',
      messageId: 'mid-1',
      userId: '2001',
      userName: '小明',
      content: '今晚九点开黑打瓦罗兰特，有人来吗？',
      createdAt: now - 3600_000,
    });
    assert.equal(m1.seq, 1);
    assert.equal(m2.seq, 2);
    assert.equal(m1Dup.seq, 1);

    const hits = db.agent.searchMessages({ groupId: '10001', keyword: '瓦罗兰特开黑', limit: 5, now });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].seq, 1);

    // 话题生命周期：candidate -> active -> drifting
    const t1 = db.agent.updateTopicState('10001', { topicKey: 'game', name: '瓦罗兰特开黑', keywords: ['瓦罗兰特', '开黑'], now });
    assert.equal(t1.status, 'candidate');
    const t2 = db.agent.updateTopicState('10001', { topicKey: 'game', name: '瓦罗兰特开黑', keywords: ['上号'], now: now + 1000 });
    assert.equal(t2.status, 'active');
    assert.equal(t2.hit_count, 2);

    // 混合记忆检索与软失效
    const scope = { kind: 'group', id: '10001' };
    db.memory.add(scope, { content: '群友约定每周五晚上九点打瓦罗兰特开黑', category: '习惯', label: '自动归纳 · 习惯' });
    db.memory.add(scope, { content: '群规禁止发送兼职刷单广告链接', category: '群规', label: '手动' });
    const memHits = db.memory.searchHybrid(scope, '周五瓦罗兰特几点', { limit: 5, now });
    assert.ok(memHits.length >= 1);
    assert.match(memHits[0].content, /瓦罗兰特/);

    const ok = db.memory.softInvalidate(memHits[0].id, '过期');
    assert.equal(ok, true);
    const afterInvalid = db.memory.searchHybrid(scope, '周五瓦罗兰特几点', { limit: 5, now });
    assert.equal(afterInvalid.filter((x) => x.id === memHits[0].id).length, 0);

    // Mem0 式旧记忆软失效 + source_seqs 溯源写入
    db.memory.commit(scope, { add: '群友约定每周五晚上九点打英雄联盟开黑', category: '约定', topicId: '约定', sourceSeqs: '10-20' });
    const superseded = db.memory.supersedeSimilar(scope, '群友约定每周六晚上八点打英雄联盟开黑', { category: '约定' });
    assert.equal(superseded, 1);
    db.memory.commit(scope, { add: '群友约定每周六晚上八点打英雄联盟开黑', category: '约定', topicId: '约定', sourceSeqs: '21-35' });
    const latest = db.memory.searchHybrid(scope, '英雄联盟开黑时间', { limit: 5, now });
    assert.equal(latest.length, 1);
    assert.equal(latest[0].source_seqs, '21-35');
    assert.match(latest[0].content, /周六晚上八点/);

    // 防自我污染护栏：source=reflection 优先级低于 manual，且驳回后不再重复写回
    db.memory.add(scope, { content: '群内约定每天十点静音', category: '群规', label: '手动 · 群规', source: 'manual' });
    db.memory.add(scope, { content: '群内约定每天十点静音提醒', category: '对话纠错', label: '对话反思 · 对话纠错', source: 'reflection' });
    const ranked = db.memory.searchHybrid(scope, '每天十点静音', { limit: 5, now });
    assert.equal(ranked[0].source, 'manual');
    const reflRow = ranked.find((x) => x.source === 'reflection');
    assert.ok(reflRow);
    const rev = db.memory.rejectReflection(reflRow.id, { operator: 'webui' });
    assert.equal(rev.ok, true);
    const blocked = db.memory.add(scope, { content: '群内约定每天十点静音提醒', category: '对话纠错', label: '对话反思 · 对话纠错', source: 'reflection' });
    assert.equal(blocked, '');
    assert.ok(db.memory.listReflections({ groupId: '10001' }).some((x) => x.id === reflRow.id && !x.active));
    // 反向恢复：1 -> 0 解除禁重写并重新激活
    const restored = db.memory.restoreReflection(reflRow.id, { operator: 'webui' });
    assert.equal(restored.ok, true);
    assert.ok(db.memory.listReflections({ groupId: '10001' }).some((x) => x.id === reflRow.id && x.active));
  } finally {
    cleanup();
  }
});

test('记忆压缩 commit：兼容 Markdown 块与纯正文删除并记录 lastCommitRemoved', () => {
  const { db, cleanup } = tempDb();
  try {
    const scope = { kind: 'group', id: '20001' };
    db.memory.add(scope, { content: '旧自动记忆A', label: '自动归纳 · 偏好立场', category: '偏好立场' });
    db.memory.add(scope, { content: '旧自动记忆B', label: '自动归纳 · 偏好立场', category: '偏好立场' });
    db.memory.add(scope, { content: '手动保留记忆', label: '用户 100', category: '其他' });

    const rendered = db.memory.render(scope);
    const blocks = rendered.trim().split(/\r?\n\s*---\s*\r?\n/).map((s) => s.trim()).filter(Boolean);
    const autoBlocks = blocks.filter((b) => b.includes('自动归纳'));
    assert.equal(autoBlocks.length, 2);

    const written = db.memory.commit(scope, {
      add: '合并后的偏好立场记忆',
      remove: autoBlocks,
      label: '自动归纳',
      category: '偏好立场',
    });
    assert.equal(typeof written, 'string');
    assert.match(written, /合并后的偏好立场记忆/);
    assert.equal(db.memory.lastCommitRemoved, 2);

    const remaining = db.memory.list(scope);
    assert.equal(remaining.length, 2);
    const afterRender = db.memory.render(scope);
    assert.ok(!afterRender.includes('旧自动记忆A'));
    assert.ok(!afterRender.includes('旧自动记忆B'));
    assert.ok(afterRender.includes('合并后的偏好立场记忆'));
    assert.ok(afterRender.includes('手动保留记忆'));

    // 纯正文 remove 同样兼容删除
    db.memory.commit(scope, {
      add: '再次合并后的记忆',
      remove: ['合并后的偏好立场记忆', '合并后的偏好立场记忆'],
      label: '自动归纳',
      category: '偏好立场',
    });
    assert.equal(db.memory.lastCommitRemoved, 1);
    assert.equal(db.memory.list(scope).length, 2);
    assert.ok(!db.memory.render(scope).includes('合并后的偏好立场记忆'));
    assert.ok(db.memory.render(scope).includes('再次合并后的记忆'));
    assert.ok(db.memory.render(scope).includes('手动保留记忆'));
  } finally {
    cleanup();
  }
});
