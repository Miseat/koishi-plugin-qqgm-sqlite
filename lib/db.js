/**
 * qqgm-sqlite：qqgm 插件的可选统一数据库。
 *
 * 只做存储，不依赖主插件；主插件通过 ctx.root.get('qqgmDb') 运行时探测。
 * 监控数据不在这里，仍由 qqgm-monitor 自己管理。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  category TEXT,
  label TEXT,
  content TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_scope_hash
  ON memories(scope_kind, scope_id, hash) WHERE active=1;
CREATE INDEX IF NOT EXISTS idx_mem_scope ON memories(scope_kind, scope_id, active);
CREATE INDEX IF NOT EXISTS idx_mem_time ON memories(created_at);

CREATE TABLE IF NOT EXISTS blacklist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind TEXT NOT NULL DEFAULT 'group',
  scope_id TEXT NOT NULL,
  qq TEXT NOT NULL,
  name TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ban_unique
  ON blacklist(scope_kind, scope_id, qq) WHERE active=1;
CREATE INDEX IF NOT EXISTS idx_ban_scope ON blacklist(scope_kind, scope_id, active);

CREATE TABLE IF NOT EXISTS word_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind TEXT NOT NULL DEFAULT 'global',
  scope_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  keyword TEXT NOT NULL,
  score INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_word_unique
  ON word_rules(scope_kind, scope_id, kind, keyword) WHERE active=1;
CREATE INDEX IF NOT EXISTS idx_word_scope ON word_rules(scope_kind, scope_id, kind, active);

CREATE TABLE IF NOT EXISTS word_scope_state (
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  configured INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(scope_kind, scope_id)
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_decisions (
  decision_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT,
  message_id TEXT,
  source TEXT NOT NULL DEFAULT 'ai',
  action TEXT NOT NULL,
  severity TEXT DEFAULT 'medium',
  duration_min INTEGER DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  dry_run INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  snippet TEXT,
  evidence_json TEXT,
  params_json TEXT,
  policy_version INTEGER DEFAULT 0,
  ticket_id TEXT,
  status TEXT NOT NULL DEFAULT 'executed',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_group_time ON agent_decisions(group_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_user ON agent_decisions(group_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_status ON agent_decisions(status, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_id TEXT NOT NULL,
  type TEXT NOT NULL,
  operator_id TEXT,
  operator_name TEXT,
  reason TEXT,
  meta_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outcomes_decision ON agent_outcomes(decision_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_outcomes_type ON agent_outcomes(type, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_policy_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind TEXT NOT NULL DEFAULT 'group',
  scope_id TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL,
  params_json TEXT NOT NULL,
  reason TEXT,
  created_by TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_policy_scope_ver ON agent_policy_versions(scope_kind, scope_id, version);
CREATE INDEX IF NOT EXISTS idx_policy_active ON agent_policy_versions(scope_kind, scope_id, active);

CREATE TABLE IF NOT EXISTS agent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  message_id TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL DEFAULT '',
  user_name TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  topic_id TEXT DEFAULT '',
  in_context INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_group_seq ON agent_messages(group_id, seq);
CREATE INDEX IF NOT EXISTS idx_msg_group_time ON agent_messages(group_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_msg_group_user ON agent_messages(group_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_msg_group_mid ON agent_messages(group_id, message_id);

CREATE TABLE IF NOT EXISTS agent_topics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  name TEXT NOT NULL,
  keywords_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'candidate',
  hit_count INTEGER NOT NULL DEFAULT 1,
  drift_count INTEGER NOT NULL DEFAULT 0,
  last_active_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_topic_group_key ON agent_topics(group_id, topic_key);
CREATE INDEX IF NOT EXISTS idx_topic_group_status ON agent_topics(group_id, status, last_active_at DESC);

CREATE TABLE IF NOT EXISTS reflection_rejections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind TEXT NOT NULL DEFAULT 'group',
  scope_id TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  rejected_by TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_refl_reject_scope_hash ON reflection_rejections(scope_kind, scope_id, hash);
`;

function extractBigrams(text) {
  const s = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!s) return new Set();
  const out = new Set();
  // 英文/数字词项
  for (const m of s.match(/[a-z0-9_]{2,}/g) || []) out.add(m);
  // 中文连续段提取 bigram（单字保留仅用于极短词）
  for (const seg of s.match(/[\u4e00-\u9fa5]+/g) || []) {
    if (seg.length === 1) {
      out.add(seg);
    } else {
      for (let i = 0; i < seg.length - 1; i += 1) {
        out.add(seg.slice(i, i + 2));
      }
    }
  }
  return out;
}

function hybridLexicalScore(query, target) {
  const q = String(query || '').toLowerCase().trim();
  const t = String(target || '').toLowerCase().trim();
  if (!q || !t) return 0;
  let direct = 0;
  if (t.includes(q)) {
    direct = Math.min(1, 0.72 + Math.min(0.28, q.length / 20));
  }
  const qSet = extractBigrams(q);
  const tSet = extractBigrams(t);
  if (!qSet.size || !tSet.size) return direct;
  let hit = 0;
  for (const tok of qSet) {
    if (tSet.has(tok)) hit += 1;
  }
  const recall = hit / qSet.size;
  const jaccard = hit / (qSet.size + tSet.size - hit || 1);
  const ngram = 0.75 * recall + 0.25 * jaccard;
  return Math.max(direct, ngram);
}

function normalizeId(value) {
  return String(value == null ? '' : value).trim().replace(/[^\d]/g, '') || String(value == null ? '' : value).trim();
}

function hashOf(content) {
  return crypto.createHash('sha1').update(String(content).trim()).digest('hex');
}

function stampOf(ms) {
  return new Date(Number(ms) || Date.now()).toLocaleString('zh-CN', { hour12: false });
}

function extractMemoryBody(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const match = /^##\s+.+?\r?\n([\s\S]*)$/.exec(text);
  return match ? match[1].trim() : text;
}

function parseWordEntry(entry) {
  if (entry && typeof entry === 'object') {
    const keyword = String(entry.keyword ?? entry.word ?? entry.text ?? '').trim();
    if (!keyword) return null;
    const parsed = Number(entry.score ?? entry.weight ?? NaN);
    const score = Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : null;
    return { keyword, score };
  }
  const raw = String(entry == null ? '' : entry).trim();
  if (!raw) return null;
  let keyword = raw;
  let score = null;
  const match = raw.match(/^(.+?)\s*[|｜,，:：]\s*(\d+)\s*$/);
  if (match) {
    keyword = match[1].trim();
    score = Math.max(0, Math.min(100, parseInt(match[2], 10)));
  }
  return keyword ? { keyword, score: Number.isFinite(score) ? score : null } : null;
}

function entryText(row) {
  return row.score == null ? row.keyword : `${row.keyword}|${row.score}`;
}

function parseMemoryMarkdown(markdown) {
  return String(markdown || '')
    .split(/\r?\n---\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const match = /^##\s+(.+?)\s+·\s+(.+?)\n([\s\S]*)$/.exec(block);
      if (!match) return null;
      const [, stamp, label, content] = match;
      const parts = label.trim().split(/\s*·\s*/);
      const category = parts.length > 1 ? parts.pop() : null;
      return {
        label: parts.join(' · '),
        category,
        content: content.trim(),
        created_at: Date.parse(stamp) || Date.now(),
      };
    })
    .filter(Boolean);
}

function parseBlacklistMarkdown(content) {
  const out = [];
  const seen = new Set();
  let cur = null;
  const flush = () => {
    if (cur && cur.qq && !seen.has(cur.qq)) {
      seen.add(cur.qq);
      out.push(cur);
    }
    cur = null;
  };
  for (const line of String(content || '').split(/\r?\n/)) {
    const head = line.match(/^##\s*(\d{5,12})\s*(?:·\s*(.*))?\s*$/);
    if (head) {
      flush();
      cur = { qq: head[1], name: (head[2] || '').trim(), at: '' };
      continue;
    }
    if (!cur) continue;
    const time = line.match(/^-\s*加入时间\s*[:：]\s*(.*)$/);
    if (time) cur.at = time[1].trim();
  }
  flush();
  return out;
}

class MemoryStore {
  constructor(db) {
    this.db = db;
  }

  inferSource(label = '', explicit = '') {
    const src = String(explicit || '').trim().toLowerCase();
    if (src === 'manual' || src === 'auto' || src === 'reflection') return src;
    const lbl = String(label || '');
    if (/手动|人工|管理员/.test(lbl)) return 'manual';
    if (/反思|纠错|误判/.test(lbl)) return 'reflection';
    return 'auto';
  }

  isReflectionRejected(scope, text) {
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const clean = String(text || '').trim();
    if (!clean) return false;
    const h = hashOf(clean);
    const exact = this.db.prepare(
      'SELECT id FROM reflection_rejections WHERE scope_kind=? AND scope_id=? AND hash=?',
    ).get(kind, id, h);
    if (exact) return true;
    const recent = this.db.prepare(
      'SELECT note FROM reflection_rejections WHERE scope_kind=? AND scope_id=? ORDER BY created_at DESC LIMIT 80',
    ).all(kind, id);
    for (const row of recent) {
      if (hybridLexicalScore(clean, row.note || '') >= 0.72) return true;
    }
    return false;
  }

  add(scope, { content, label, category, topicId = '', sourceSeqs = '', confidence = 0.8, pinned = 0, source = '' } = {}) {
    const text = String(content || '').trim();
    if (!text) return '';
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const resolvedSource = this.inferSource(label, source);
    // 防自我污染：被人工驳回过的反思经验不再重复写入
    if (resolvedSource === 'reflection' && this.isReflectionRejected({ kind, id }, text)) {
      return '';
    }
    const now = Date.now();
    const hash = hashOf(text);
    const exists = this.db.prepare(
      'SELECT id FROM memories WHERE scope_kind=? AND scope_id=? AND hash=? AND active=1',
    ).get(kind, id, hash);
    if (exists) {
      this.db.prepare(
        'UPDATE memories SET updated_at=?, topic_id=CASE WHEN ?!=\'\' THEN ? ELSE topic_id END, source_seqs=CASE WHEN ?!=\'\' THEN ? ELSE source_seqs END WHERE id=?',
      ).run(now, String(topicId || ''), String(topicId || ''), String(sourceSeqs || ''), String(sourceSeqs || ''), exists.id);
    } else {
      this.db.prepare(`
        INSERT INTO memories(scope_kind, scope_id, category, label, content, hash, created_at, updated_at, active, topic_id, source_seqs, confidence, pinned, status, source)
        VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?,'active',?)
      `).run(
        kind,
        id,
        category || null,
        label || null,
        text,
        hash,
        now,
        now,
        String(topicId || ''),
        String(sourceSeqs || ''),
        Math.max(0.1, Math.min(1, Number(confidence ?? (resolvedSource === 'reflection' ? 0.65 : 0.8)))),
        pinned ? 1 : 0,
        resolvedSource,
      );
    }
    return `## ${stampOf(now)} · ${label || '自动归纳'}\n${text}`;
  }

  /** Mem0 式记忆更新：写入新自动记忆前，把同作用域同分类里高重叠的旧自动记忆软失效，避免新旧冲突。 */
  supersedeSimilar(scope, content, { category = '', threshold = 0.56 } = {}) {
    const text = String(content || '').trim();
    if (!text) return 0;
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const rows = category
      ? this.db.prepare(
          "SELECT id, content, label FROM memories WHERE scope_kind=? AND scope_id=? AND category=? AND active=1 AND (status IS NULL OR status!='invalidated') AND label LIKE '%自动归纳%'",
        ).all(kind, id, String(category))
      : this.db.prepare(
          "SELECT id, content, label FROM memories WHERE scope_kind=? AND scope_id=? AND active=1 AND (status IS NULL OR status!='invalidated') AND label LIKE '%自动归纳%'",
        ).all(kind, id);
    let invalidated = 0;
    const now = Date.now();
    for (const row of rows) {
      if (String(row.content || '').trim() === text) continue;
      const sim = hybridLexicalScore(text, row.content || '');
      if (sim >= threshold) {
        this.db.prepare("UPDATE memories SET active=0, status='invalidated', updated_at=? WHERE id=?").run(now, row.id);
        invalidated += 1;
      }
    }
    return invalidated;
  }

  commit(scope, { add, remove, label = '自动归纳', category, topicId = '', sourceSeqs = '' } = {}) {
    const text = String(add || '').trim();
    if (!text) return '';
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const bodies = new Set();
    for (const old of remove || []) {
      const body = extractMemoryBody(old);
      if (body) bodies.add(body);
    }
    const delStmt = this.db.prepare(
      'DELETE FROM memories WHERE scope_kind=? AND scope_id=? AND (hash=? OR content=?)',
    );
    let removedCount = 0;
    let written = '';
    this.db.exec('BEGIN');
    try {
      for (const body of bodies) {
        const res = delStmt.run(kind, id, hashOf(body), body);
        removedCount += Number(res.changes || 0);
      }
      const fullLabel = category ? `${label} · ${category}` : label;
      written = this.add(scope, { content: text, label: fullLabel, category, topicId: topicId || category || '', sourceSeqs });
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    this.lastCommitRemoved = removedCount;
    return written;
  }

  render(scope) {
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const rows = this.db.prepare(`
      SELECT label, content, created_at FROM memories
      WHERE scope_kind=? AND scope_id=? AND active=1 ORDER BY created_at, id
    `).all(kind, id);
    return rows.map((row) => `## ${stampOf(row.created_at)} · ${row.label || '记忆'}\n${row.content}`).join('\n\n---\n\n')
      + (rows.length ? '\n' : '');
  }

  search(scope, keyword, limit = 8) {
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const kw = String(keyword || '').trim();
    const n = Math.max(1, Math.min(100, Number(limit) || 8));
    if (!kw) {
      return this.db.prepare(`
        SELECT content FROM memories WHERE scope_kind=? AND scope_id=? AND active=1
        ORDER BY created_at DESC, id DESC LIMIT ?
      `).all(kind, id, n).map((row) => row.content).reverse();
    }
    return this.db.prepare(`
      SELECT content FROM memories WHERE scope_kind=? AND scope_id=? AND active=1
        AND (content LIKE ? OR label LIKE ?)
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(kind, id, `%${kw}%`, `%${kw}%`, n).map((row) => row.content).reverse();
  }

  deleteByKeyword(scope, keyword) {
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const kw = String(keyword || '').trim();
    if (!kw) return 0;
    const result = this.db.prepare(
      'DELETE FROM memories WHERE scope_kind=? AND scope_id=? AND content LIKE ?',
    ).run(kind, id, `%${kw}%`);
    return Number(result.changes || 0);
  }

  softInvalidate(id, reason = '') {
    const numId = Number(id || 0);
    if (!numId) return false;
    const res = this.db.prepare(
      "UPDATE memories SET active=0, status='invalidated', updated_at=? WHERE id=?",
    ).run(Date.now(), numId);
    return Number(res.changes || 0) > 0;
  }

  /** 一键撤销一条反思记忆，并记录内容指纹防止同类错误总结再次写回 */
  rejectReflection(id, { operator = 'admin' } = {}) {
    const numId = Number(id || 0);
    if (!numId) return { ok: false, error: '无效记忆 ID' };
    const row = this.db.prepare('SELECT * FROM memories WHERE id=?').get(numId);
    if (!row) return { ok: false, error: '未找到该条记忆' };
    const now = Date.now();
    this.db.prepare("UPDATE memories SET active=0, status='rejected', updated_at=? WHERE id=?").run(now, numId);
    const h = row.hash || hashOf(row.content || '');
    this.db.prepare(`
      INSERT OR IGNORE INTO reflection_rejections(scope_kind, scope_id, hash, note, rejected_by, created_at)
      VALUES(?,?,?,?,?,?)
    `).run(row.scope_kind || 'group', row.scope_id || '', h, String(row.content || '').slice(0, 200), String(operator || 'admin'), now);
    return { ok: true, id: numId, scope_kind: row.scope_kind, scope_id: row.scope_id };
  }

  /** 恢复一条已撤销的反思记忆，并解除 reflection_rejections 防重写禁令 */
  restoreReflection(id, { operator = 'admin' } = {}) {
    const numId = Number(id || 0);
    if (!numId) return { ok: false, error: '无效记忆 ID' };
    const row = this.db.prepare('SELECT * FROM memories WHERE id=?').get(numId);
    if (!row) return { ok: false, error: '未找到该条记忆' };
    const now = Date.now();
    this.db.prepare("UPDATE memories SET active=1, status='active', updated_at=? WHERE id=?").run(now, numId);
    const h = row.hash || hashOf(row.content || '');
    this.db.prepare(
      'DELETE FROM reflection_rejections WHERE scope_kind=? AND scope_id=? AND hash=?',
    ).run(row.scope_kind || 'group', row.scope_id || '', h);
    return { ok: true, id: numId, scope_kind: row.scope_kind, scope_id: row.scope_id, operator: String(operator || 'admin') };
  }

  /** 列出反思写回记忆（供 WebUI 处置复盘页展示与一键撤销） */
  listReflections({ groupId = '', includeInactive = true, limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const gid = normalizeId(groupId);
    let sql = "SELECT * FROM memories WHERE (source='reflection' OR label LIKE '%反思%' OR label LIKE '%纠错%')";
    const params = [];
    if (gid) {
      sql += " AND scope_kind='group' AND scope_id=?";
      params.push(gid);
    }
    if (!includeInactive) {
      sql += " AND active=1 AND (status IS NULL OR status='active')";
    }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?';
    params.push(lim);
    return this.db.prepare(sql).all(...params).map((r) => ({
      id: r.id,
      scope_kind: r.scope_kind,
      scope_id: r.scope_id,
      category: r.category || '',
      label: r.label || '',
      content: r.content || '',
      source: this.inferSource(r.label, r.source),
      status: r.active ? (r.status || 'active') : (r.status || 'rejected'),
      active: !!r.active,
      confidence: Number(r.confidence ?? 0.65),
      created_at: Number(r.created_at || 0),
      updated_at: Number(r.updated_at || 0),
    }));
  }

  searchHybrid(scope, query, { topic = '', limit = 8, includeGlobal = true, now = Date.now() } = {}) {
    const kind = String(scope?.kind || 'group');
    const id = String(scope?.id || '');
    const q = String(query || '').trim();
    const tFilter = String(topic || '').trim().toLowerCase();
    const lim = Math.max(1, Math.min(30, Number(limit) || 8));

    const rows = includeGlobal && kind !== 'global'
      ? this.db.prepare(`
          SELECT * FROM memories
          WHERE active=1 AND (status IS NULL OR status!='invalidated')
            AND ((scope_kind=? AND scope_id=?) OR (scope_kind='global' AND scope_id=''))
          ORDER BY created_at DESC, id DESC LIMIT 400
        `).all(kind, id)
      : this.db.prepare(`
          SELECT * FROM memories
          WHERE active=1 AND (status IS NULL OR status!='invalidated')
            AND scope_kind=? AND scope_id=?
          ORDER BY created_at DESC, id DESC LIMIT 400
        `).all(kind, id);

    const scored = [];
    for (const row of rows) {
      const fullText = `${row.label || ''} ${row.category || ''} ${row.content || ''}`;
      const lex = q ? hybridLexicalScore(q, fullText) : 0.3;
      const rowTopic = String(row.topic_id || row.category || '').toLowerCase();
      const topicScore = tFilter
        ? (rowTopic && (rowTopic.includes(tFilter) || tFilter.includes(rowTopic)) ? 1 : (fullText.toLowerCase().includes(tFilter) ? 0.5 : 0))
        : (row.category ? 0.25 : 0.1);
      const ageDays = Math.max(0, (now - Number(row.updated_at || row.created_at || now)) / 86400_000);
      const timeDecay = Math.pow(0.5, ageDays / 45);
      const conf = Math.max(0.1, Math.min(1, Number(row.confidence ?? 0.8))) + (row.pinned ? 0.2 : 0);
      const src = this.inferSource(row.label, row.source);
      // 防自我污染：反思记忆优先级永远低于人工录入与常规记忆
      const sourceMultiplier = src === 'manual' ? 1.12 : (src === 'reflection' ? 0.72 : 1.0);
      const total = (0.50 * lex + 0.25 * topicScore + 0.15 * timeDecay + 0.10 * Math.min(1, conf)) * sourceMultiplier;
      if (q && lex < 0.08 && topicScore < 0.5) continue;
      scored.push({
        id: row.id,
        scope_kind: row.scope_kind,
        scope_id: row.scope_id,
        category: row.category || '',
        label: row.label || '',
        content: row.content || '',
        topic_id: row.topic_id || '',
        source_seqs: row.source_seqs || '',
        source: src,
        confidence: Number(row.confidence ?? 0.8),
        pinned: !!row.pinned,
        created_at: Number(row.created_at || 0),
        score: Number(total.toFixed(4)),
      });
    }
    scored.sort((a, b) => b.score - a.score || b.created_at - a.created_at);
    return scored.slice(0, lim);
  }

  list(scope, { query = '', category = '', limit = 200 } = {}) {
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    let sql = 'SELECT * FROM memories WHERE scope_kind=? AND scope_id=? AND active=1';
    const params = [kind, id];
    if (category) { sql += ' AND category=?'; params.push(category); }
    if (query) { sql += ' AND (content LIKE ? OR label LIKE ?)'; params.push(`%${query}%`, `%${query}%`); }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?';
    params.push(Math.max(1, Math.min(500, Number(limit) || 200)));
    return this.db.prepare(sql).all(...params);
  }

  listAll() {
    return this.db.prepare(
      'SELECT * FROM memories WHERE active=1 ORDER BY created_at DESC, id DESC',
    ).all();
  }

  stats() {
    const total = this.db.prepare('SELECT COUNT(*) n FROM memories WHERE active=1').get().n;
    const scopes = this.db.prepare(`
      SELECT scope_kind kind, scope_id id, COUNT(*) n FROM memories
      WHERE active=1 GROUP BY scope_kind, scope_id ORDER BY n DESC
    `).all();
    const categories = this.db.prepare(`
      SELECT COALESCE(category, '未分类') category, COUNT(*) n FROM memories
      WHERE active=1 GROUP BY COALESCE(category, '未分类') ORDER BY n DESC
    `).all();
    return { total, scopes, categories };
  }

  /** 记忆适配器本身不拥有数据库连接，由 QqgmDatabase 统一关闭。 */
  close() {}

  insertRaw({ scope_kind, scope_id, category, label, content, created_at, updated_at }) {
    const text = String(content || '').trim();
    if (!text) return false;
    const kind = String(scope_kind || 'global');
    const id = String(scope_id || '');
    const at = Number(created_at) || Date.now();
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO memories(scope_kind, scope_id, category, label, content, hash, created_at, updated_at, active)
      VALUES(?,?,?,?,?,?,?,?,1)
    `).run(kind, id, category || null, label || null, text, hashOf(text), at, Number(updated_at) || at);
    return Number(result.changes || 0) > 0;
  }

  replaceFromMarkdown(scope, markdown) {
    const kind = String(scope?.kind || 'global');
    const id = String(scope?.id || '');
    const blocks = parseMemoryMarkdown(markdown);
    this.db.prepare('DELETE FROM memories WHERE scope_kind=? AND scope_id=?').run(kind, id);
    for (const item of blocks) {
      this.db.prepare(`
        INSERT INTO memories(scope_kind, scope_id, category, label, content, hash, created_at, updated_at, active)
        VALUES(?,?,?,?,?,?,?,?,1)
      `).run(kind, id, item.category || null, item.label || null, item.content, hashOf(item.content), item.created_at, Date.now());
    }
  }

  update(id, { content, category } = {}) {
    const text = String(content || '').trim();
    if (!text) return false;
    const result = this.db.prepare(
      'UPDATE memories SET content=?, category=?, hash=?, updated_at=? WHERE id=? AND active=1',
    ).run(text, category || null, hashOf(text), Date.now(), Number(id));
    return Number(result.changes || 0) > 0;
  }

  remove(id) {
    const result = this.db.prepare('UPDATE memories SET active=0, updated_at=? WHERE id=? AND active=1')
      .run(Date.now(), Number(id));
    return Number(result.changes || 0) > 0;
  }
}

function safeJsonParse(raw, fallback = null) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function makeDecisionId(now = Date.now()) {
  const d = new Date(now);
  const stamp = [
    String(d.getFullYear()).slice(-2),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('');
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `D${stamp}-${rand}`;
}

class AgentDecisionStore {
  constructor(db) {
    this.db = db;
  }

  recordDecision(entry = {}) {
    const now = Number(entry.createdAt || entry.created_at) || Date.now();
    const decisionId = String(entry.decisionId || entry.decision_id || '').trim() || makeDecisionId(now);
    const groupId = normalizeId(entry.groupId || entry.group_id);
    const userId = String(entry.userId || entry.user_id || '').trim();
    const action = String(entry.action || 'none').trim();
    const dryRun = entry.dryRun || entry.dry_run ? 1 : 0;
    const status = String(entry.status || (dryRun ? 'dry_run' : 'executed')).trim();
    const evidenceJson = entry.evidence != null ? JSON.stringify(entry.evidence) : (entry.evidence_json || null);
    const paramsJson = entry.params != null ? JSON.stringify(entry.params) : (entry.params_json || null);

    this.db.prepare(`
      INSERT INTO agent_decisions(
        decision_id, group_id, user_id, user_name, message_id, source, action, severity,
        duration_min, deleted, dry_run, reason, snippet, evidence_json, params_json,
        policy_version, ticket_id, status, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(decision_id) DO UPDATE SET
        status=excluded.status,
        ticket_id=COALESCE(NULLIF(excluded.ticket_id, ''), agent_decisions.ticket_id),
        updated_at=excluded.updated_at
    `).run(
      decisionId,
      groupId,
      userId,
      String(entry.userName || entry.user_name || ''),
      String(entry.messageId || entry.message_id || ''),
      String(entry.source || 'ai'),
      action,
      String(entry.severity || 'medium'),
      Math.max(0, Math.round(Number(entry.durationMin ?? entry.duration_min ?? 0) || 0)),
      entry.deleted ? 1 : 0,
      dryRun,
      String(entry.reason || ''),
      String(entry.snippet || '').slice(0, 240),
      evidenceJson,
      paramsJson,
      Number(entry.policyVersion ?? entry.policy_version ?? 0) || 0,
      String(entry.ticketId || entry.ticket_id || ''),
      status,
      now,
      now,
    );
    return this.getDecision(decisionId);
  }

  formatDecision(row, outcomes = null) {
    if (!row) return null;
    const formatted = {
      decision_id: row.decision_id,
      group_id: row.group_id,
      user_id: row.user_id,
      user_name: row.user_name || '',
      message_id: row.message_id || '',
      source: row.source || 'ai',
      action: row.action,
      severity: row.severity || 'medium',
      duration_min: Number(row.duration_min || 0),
      deleted: !!row.deleted,
      dry_run: !!row.dry_run,
      reason: row.reason || '',
      snippet: row.snippet || '',
      evidence: safeJsonParse(row.evidence_json, null),
      params: safeJsonParse(row.params_json, null),
      policy_version: Number(row.policy_version || 0),
      ticket_id: row.ticket_id || '',
      status: row.status,
      created_at: Number(row.created_at || 0),
      updated_at: Number(row.updated_at || 0),
    };
    if (outcomes) formatted.outcomes = outcomes;
    return formatted;
  }

  getDecision(decisionId) {
    const id = String(decisionId || '').trim().replace(/^#/, '');
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM agent_decisions WHERE decision_id=?').get(id)
      || this.db.prepare('SELECT * FROM agent_decisions WHERE UPPER(decision_id)=UPPER(?)').get(id)
      || this.db.prepare('SELECT * FROM agent_decisions WHERE ticket_id=? ORDER BY created_at DESC LIMIT 1').get(id);
    if (!row) return null;
    const outcomes = this.listOutcomes(row.decision_id);
    return this.formatDecision(row, outcomes);
  }

  listOutcomes(decisionId) {
    const id = String(decisionId || '').trim();
    if (!id) return [];
    return this.db.prepare(`
      SELECT id, decision_id, type, operator_id, operator_name, reason, meta_json, created_at
      FROM agent_outcomes
      WHERE decision_id=?
      ORDER BY created_at DESC, id DESC
    `).all(id).map((r) => ({
      id: r.id,
      decision_id: r.decision_id,
      type: r.type,
      operator_id: r.operator_id || '',
      operator_name: r.operator_name || '',
      reason: r.reason || '',
      meta: safeJsonParse(r.meta_json, null),
      created_at: Number(r.created_at || 0),
    }));
  }

  addOutcome(decisionId, { type, operatorId, operatorName, reason, meta, updateStatus } = {}) {
    const existing = this.getDecision(decisionId);
    if (!existing) return null;
    const now = Date.now();
    const outcomeType = String(type || 'upheld').trim();
    this.db.prepare(`
      INSERT INTO agent_outcomes(decision_id, type, operator_id, operator_name, reason, meta_json, created_at)
      VALUES(?,?,?,?,?,?,?)
    `).run(
      existing.decision_id,
      outcomeType,
      String(operatorId || ''),
      String(operatorName || ''),
      String(reason || ''),
      meta != null ? JSON.stringify(meta) : null,
      now,
    );
    const nextStatus = updateStatus !== undefined
      ? updateStatus
      : (['upheld', 'revoked', 'rejected', 'expired'].includes(outcomeType) ? outcomeType : existing.status);
    if (nextStatus && nextStatus !== existing.status) {
      this.db.prepare('UPDATE agent_decisions SET status=?, updated_at=? WHERE decision_id=?')
        .run(String(nextStatus), now, existing.decision_id);
    } else {
      this.db.prepare('UPDATE agent_decisions SET updated_at=? WHERE decision_id=?')
        .run(now, existing.decision_id);
    }
    return this.getDecision(existing.decision_id);
  }

  listDecisions({ groupId, userId, status, source, limit = 50, offset = 0 } = {}) {
    const clauses = [];
    const args = [];
    if (groupId) { clauses.push('group_id=?'); args.push(normalizeId(groupId)); }
    if (userId) { clauses.push('user_id=?'); args.push(String(userId).trim()); }
    if (status) { clauses.push('status=?'); args.push(String(status).trim()); }
    if (source) { clauses.push('source=?'); args.push(String(source).trim()); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const off = Math.max(0, Number(offset) || 0);
    const rows = this.db.prepare(`
      SELECT * FROM agent_decisions ${where}
      ORDER BY created_at DESC LIMIT ? OFFSET ?
    `).all(...args, lim, off);
    return rows.map((row) => this.formatDecision(row, this.listOutcomes(row.decision_id)));
  }

  /** 将超过宽限期且未被撤销/申诉的已执行决策自动标记为 upheld，形成正样本。 */
  autoUpholdPending(graceMs = 24 * 3600_000, now = Date.now()) {
    const cutoff = Number(now) - Math.max(60_000, Number(graceMs) || 24 * 3600_000);
    const rows = this.db.prepare(`
      SELECT decision_id FROM agent_decisions
      WHERE status='executed' AND dry_run=0 AND created_at <= ?
      LIMIT 200
    `).all(cutoff);
    let updated = 0;
    for (const row of rows) {
      this.addOutcome(row.decision_id, {
        type: 'upheld',
        operatorId: 'system',
        operatorName: 'auto-uphold',
        reason: '超过宽限期无异议，自动确认有效',
        updateStatus: 'upheld',
      });
      updated += 1;
    }
    return updated;
  }

  getUserRiskHistory(groupId, userId, { windowDays = 30, now = Date.now() } = {}) {
    const gid = normalizeId(groupId);
    const uid = String(userId || '').trim();
    if (!gid || !uid) return [];
    const since = Number(now) - Math.max(1, Number(windowDays) || 30) * 86400_000;
    return this.db.prepare(`
      SELECT decision_id, action, severity, status, reason, duration_min, created_at
      FROM agent_decisions
      WHERE group_id=? AND user_id=? AND dry_run=0 AND created_at >= ?
      ORDER BY created_at DESC
      LIMIT 100
    `).all(gid, uid, since);
  }

  // ---------------------------------------------------------------- 策略版本

  savePolicyVersion({ scopeKind = 'group', scopeId = '', params = {}, reason = '', createdBy = 'webui' } = {}) {
    const kind = String(scopeKind || 'group');
    const id = kind === 'global' ? '' : normalizeId(scopeId);
    const latest = this.db.prepare(`
      SELECT MAX(version) AS v FROM agent_policy_versions WHERE scope_kind=? AND scope_id=?
    `).get(kind, id);
    const nextVersion = Number(latest?.v || 0) + 1;
    const now = Date.now();
    this.db.prepare(`
      UPDATE agent_policy_versions SET active=0 WHERE scope_kind=? AND scope_id=? AND active=1
    `).run(kind, id);
    this.db.prepare(`
      INSERT INTO agent_policy_versions(scope_kind, scope_id, version, params_json, reason, created_by, active, created_at)
      VALUES(?,?,?,?,?,?,1,?)
    `).run(kind, id, nextVersion, JSON.stringify(params || {}), String(reason || ''), String(createdBy || ''), now);
    return this.getActivePolicyVersion(kind, id);
  }

  formatPolicy(row) {
    if (!row) return null;
    return {
      id: row.id,
      scope_kind: row.scope_kind,
      scope_id: row.scope_id,
      version: Number(row.version || 0),
      params: safeJsonParse(row.params_json, {}),
      reason: row.reason || '',
      created_by: row.created_by || '',
      active: !!row.active,
      created_at: Number(row.created_at || 0),
    };
  }

  getActivePolicyVersion(scopeKind = 'group', scopeId = '') {
    const kind = String(scopeKind || 'group');
    const id = kind === 'global' ? '' : normalizeId(scopeId);
    const row = this.db.prepare(`
      SELECT * FROM agent_policy_versions WHERE scope_kind=? AND scope_id=? AND active=1 LIMIT 1
    `).get(kind, id);
    return this.formatPolicy(row);
  }

  listPolicyVersions({ scopeKind = 'group', scopeId = '', limit = 20 } = {}) {
    const kind = String(scopeKind || 'group');
    const id = kind === 'global' ? '' : normalizeId(scopeId);
    const lim = Math.max(1, Math.min(100, Number(limit) || 20));
    return this.db.prepare(`
      SELECT * FROM agent_policy_versions
      WHERE scope_kind=? AND scope_id=?
      ORDER BY version DESC LIMIT ?
    `).all(kind, id, lim).map((r) => this.formatPolicy(r));
  }

  rollbackPolicyVersion({ scopeKind = 'group', scopeId = '', targetVersion, createdBy = 'webui', reason = '' } = {}) {
    const kind = String(scopeKind || 'group');
    const id = kind === 'global' ? '' : normalizeId(scopeId);
    const ver = Number(targetVersion || 0);
    if (!ver) return null;
    const target = this.db.prepare(`
      SELECT * FROM agent_policy_versions WHERE scope_kind=? AND scope_id=? AND version=?
    `).get(kind, id, ver);
    if (!target) return null;
    const params = safeJsonParse(target.params_json, {});
    const note = reason ? `回滚至 v${ver}：${reason}` : `回滚至 v${ver}`;
    return this.savePolicyVersion({ scopeKind: kind, scopeId: id, params, reason: note, createdBy });
  }

  stats({ groupId, days = 30 } = {}) {
    const clauses = [];
    const args = [];
    if (groupId) { clauses.push('group_id=?'); args.push(normalizeId(groupId)); }
    if (days > 0) {
      clauses.push('created_at >= ?');
      args.push(Date.now() - Number(days) * 86400_000);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT status, COUNT(*) AS n FROM agent_decisions ${where} GROUP BY status
    `).all(...args);
    const counts = {
      total: 0,
      executed: 0,
      upheld: 0,
      revoked: 0,
      rejected: 0,
      pending_approval: 0,
      dry_run: 0,
      expired: 0,
      failed: 0,
    };
    for (const r of rows) {
      const n = Number(r.n || 0);
      counts.total += n;
      if (r.status in counts) counts[r.status] += n;
    }
    const effectiveTotal = counts.executed + counts.upheld + counts.revoked;
    const revokeRate = effectiveTotal > 0 ? Number((counts.revoked / effectiveTotal).toFixed(4)) : 0;
    const policies = this.db.prepare('SELECT COUNT(*) AS n FROM agent_policy_versions').get().n;
    const messages = this.db.prepare('SELECT COUNT(*) AS n FROM agent_messages').get().n;
    const topics = this.db.prepare("SELECT COUNT(*) AS n FROM agent_topics WHERE status IN ('active','drifting')").get().n;
    return {
      ...counts,
      effectiveTotal,
      revokeRate,
      policyVersions: Number(policies || 0),
      messages: Number(messages || 0),
      activeTopics: Number(topics || 0),
    };
  }

  // ---------------------------------------------------------------- 历史消息库

  recordMessage({
    groupId,
    messageId = '',
    userId = '',
    userName = '',
    content = '',
    topicId = '',
    inContext = 1,
    createdAt = Date.now(),
  } = {}) {
    const gid = normalizeId(groupId);
    const text = String(content || '').trim();
    if (!gid || !text) return null;
    const mid = String(messageId || '').trim();
    if (mid) {
      const dup = this.db.prepare(
        'SELECT * FROM agent_messages WHERE group_id=? AND message_id=? LIMIT 1',
      ).get(gid, mid);
      if (dup) return dup;
    }
    const last = this.db.prepare('SELECT MAX(seq) AS s FROM agent_messages WHERE group_id=?').get(gid);
    const seq = Number(last?.s || 0) + 1;
    const ts = Number(createdAt) || Date.now();
    this.db.prepare(`
      INSERT INTO agent_messages(group_id, seq, message_id, user_id, user_name, content, topic_id, in_context, created_at)
      VALUES(?,?,?,?,?,?,?,?,?)
    `).run(
      gid,
      seq,
      mid,
      String(userId || '').trim(),
      String(userName || '').slice(0, 64),
      text.slice(0, 1200),
      String(topicId || '').slice(0, 64),
      inContext ? 1 : 0,
      ts,
    );
    return this.db.prepare('SELECT * FROM agent_messages WHERE group_id=? AND seq=?').get(gid, seq);
  }

  searchMessages({ groupId, userId = '', keyword = '', limit = 12, sinceMs = 0, now = Date.now() } = {}) {
    const gid = normalizeId(groupId);
    if (!gid) return [];
    const uid = String(userId || '').trim();
    const kw = String(keyword || '').trim();
    const lim = Math.max(1, Math.min(50, Number(limit) || 12));
    const clauses = ['group_id=?'];
    const args = [gid];
    if (uid) {
      clauses.push('user_id=?');
      args.push(uid);
    }
    if (sinceMs > 0) {
      clauses.push('created_at >= ?');
      args.push(Number(sinceMs));
    }
    const rows = this.db.prepare(`
      SELECT * FROM agent_messages
      WHERE ${clauses.join(' AND ')}
      ORDER BY seq DESC
      LIMIT 400
    `).all(...args);

    if (!kw) {
      return rows.slice(0, lim).reverse().map((r) => ({ ...r, score: 1 }));
    }

    const scored = [];
    for (const r of rows) {
      const lex = hybridLexicalScore(kw, `${r.user_name || ''} ${r.content || ''}`);
      if (lex < 0.12) continue;
      const ageDays = Math.max(0, (now - Number(r.created_at || now)) / 86400_000);
      const decay = Math.pow(0.5, ageDays / 14);
      const score = Number((0.8 * lex + 0.2 * decay).toFixed(4));
      scored.push({ ...r, score });
    }
    scored.sort((a, b) => b.score - a.score || b.seq - a.seq);
    return scored.slice(0, lim);
  }

  pruneMessages(retentionDays = 30, now = Date.now()) {
    const days = Math.max(1, Number(retentionDays) || 30);
    const cutoff = Number(now) - days * 86400_000;
    const res = this.db.prepare('DELETE FROM agent_messages WHERE created_at < ?').run(cutoff);
    return Number(res.changes || 0);
  }

  // ---------------------------------------------------------------- 话题生命周期状态机

  updateTopicState(groupId, { topicKey = '', name = '', keywords = [], now = Date.now() } = {}) {
    const gid = normalizeId(groupId);
    if (!gid) return null;
    const ts = Number(now) || Date.now();
    const cleanName = String(name || '').trim().slice(0, 48);
    const key = String(topicKey || cleanName).trim().toLowerCase().slice(0, 64);
    const kwList = Array.isArray(keywords)
      ? Array.from(new Set(keywords.map((k) => String(k || '').trim()).filter((k) => k.length >= 2))).slice(0, 12)
      : [];

    // 1. 若传入了有效话题，更新或创建
    let current = null;
    if (key && cleanName && (kwList.length > 0 || cleanName.length >= 2)) {
      const existing = this.db.prepare(
        'SELECT * FROM agent_topics WHERE group_id=? AND topic_key=?',
      ).get(gid, key);
      if (existing) {
        const nextHits = Number(existing.hit_count || 0) + 1;
        let nextStatus = existing.status;
        if (existing.status === 'candidate' && nextHits >= 2) nextStatus = 'active';
        else if (existing.status === 'drifting' || existing.status === 'retired') nextStatus = 'active';
        const mergedKw = Array.from(new Set([...safeJsonParse(existing.keywords_json, []), ...kwList])).slice(0, 12);
        this.db.prepare(`
          UPDATE agent_topics
          SET name=?, keywords_json=?, status=?, hit_count=?, drift_count=0, last_active_at=?
          WHERE id=?
        `).run(cleanName, JSON.stringify(mergedKw), nextStatus, nextHits, ts, existing.id);
        current = this.db.prepare('SELECT * FROM agent_topics WHERE id=?').get(existing.id);
      } else {
        this.db.prepare(`
          INSERT INTO agent_topics(group_id, topic_key, name, keywords_json, status, hit_count, drift_count, last_active_at, created_at)
          VALUES(?,?,?,?,'candidate',1,0,?,?)
        `).run(gid, key, cleanName, JSON.stringify(kwList), ts, ts);
        current = this.db.prepare('SELECT * FROM agent_topics WHERE group_id=? AND topic_key=?').get(gid, key);
      }
    }

    // 2. 其他未命中的 active/drifting 话题累加 drift_count 并执行状态转移
    const others = this.db.prepare(`
      SELECT * FROM agent_topics WHERE group_id=? AND status IN ('active', 'drifting')
    `).all(gid);
    for (const row of others) {
      if (current && row.id === current.id) continue;
      const nextDrift = Number(row.drift_count || 0) + 1;
      const idleMs = ts - Number(row.last_active_at || ts);
      let nextStatus = row.status;
      if (row.status === 'active' && (nextDrift >= 6 && idleMs >= 15 * 60_000 || nextDrift >= 12)) {
        nextStatus = 'drifting';
      } else if (row.status === 'drifting' && (idleMs >= 2 * 3600_000 || nextDrift >= 18)) {
        nextStatus = 'retired';
      }
      this.db.prepare('UPDATE agent_topics SET drift_count=?, status=? WHERE id=?').run(nextDrift, nextStatus, row.id);
    }

    // 3. 限制最多 3 个 active 话题：超出时把最久未活跃的降级为 drifting
    const actives = this.db.prepare(`
      SELECT id FROM agent_topics WHERE group_id=? AND status='active' ORDER BY last_active_at DESC
    `).all(gid);
    if (actives.length > 3) {
      for (const extra of actives.slice(3)) {
        this.db.prepare("UPDATE agent_topics SET status='drifting' WHERE id=?").run(extra.id);
      }
    }

    return current ? this.formatTopic(current) : null;
  }

  formatTopic(row) {
    if (!row) return null;
    return {
      id: row.id,
      group_id: row.group_id,
      topic_key: row.topic_key,
      name: row.name,
      keywords: safeJsonParse(row.keywords_json, []),
      status: row.status,
      hit_count: Number(row.hit_count || 0),
      drift_count: Number(row.drift_count || 0),
      last_active_at: Number(row.last_active_at || 0),
      created_at: Number(row.created_at || 0),
    };
  }

  listTopics(groupId, { status = '', limit = 10 } = {}) {
    const gid = normalizeId(groupId);
    if (!gid) return [];
    const lim = Math.max(1, Math.min(50, Number(limit) || 10));
    const rows = status
      ? this.db.prepare(`
          SELECT * FROM agent_topics WHERE group_id=? AND status=?
          ORDER BY last_active_at DESC LIMIT ?
        `).all(gid, String(status), lim)
      : this.db.prepare(`
          SELECT * FROM agent_topics WHERE group_id=?
          ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'drifting' THEN 1 WHEN 'candidate' THEN 2 ELSE 3 END, last_active_at DESC
          LIMIT ?
        `).all(gid, lim);
    return rows.map((r) => this.formatTopic(r));
  }
}

class QqgmDatabase {
  constructor(baseDir, options = {}) {
    this.baseDir = baseDir || process.cwd();
    this.file = path.resolve(this.baseDir, options.dbFile || 'data/qqgm-memory.sqlite');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec('PRAGMA busy_timeout=3000');
    this.db.exec(SCHEMA);
    this.ensureMemoryColumns();
    this.memory = new MemoryStore(this.db);
    this.agent = new AgentDecisionStore(this.db);
    this.history = this.agent;
  }

  ensureMemoryColumns() {
    try {
      const cols = new Set(
        this.db.prepare('PRAGMA table_info(memories)').all().map((c) => String(c.name)),
      );
      const additions = [
        ['topic_id', "TEXT DEFAULT ''"],
        ['source_seqs', "TEXT DEFAULT ''"],
        ['confidence', 'REAL DEFAULT 0.8'],
        ['pinned', 'INTEGER DEFAULT 0'],
        ['status', "TEXT DEFAULT 'active'"],
        ['source', "TEXT DEFAULT 'auto'"],
      ];
      for (const [name, def] of additions) {
        if (!cols.has(name)) {
          this.db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${def}`);
        }
      }
    } catch { /* ignore */ }
  }

  scope(scope) {
    return { kind: String(scope?.kind || 'group'), id: normalizeId(scope?.id) };
  }

  // ---------------------------------------------------------------- 黑名单

  listBlacklist(scope) {
    const { kind, id } = this.scope(scope);
    return this.db.prepare(`
      SELECT qq, name, created_at FROM blacklist
      WHERE scope_kind=? AND scope_id=? AND active=1 ORDER BY created_at, id
    `).all(kind, id).map((row) => ({ qq: row.qq, name: row.name || '', at: stampOf(row.created_at) }));
  }

  isBlacklisted(scope, qq) {
    const { kind, id } = this.scope(scope);
    const target = String(qq || '').trim();
    if (!target) return false;
    return !!this.db.prepare(
      'SELECT 1 FROM blacklist WHERE scope_kind=? AND scope_id=? AND qq=? AND active=1',
    ).get(kind, id, target);
  }

  addBlacklist(scope, { qq, name, reason, createdBy } = {}) {
    const { kind, id } = this.scope(scope);
    const target = String(qq || '').trim();
    if (!target) return false;
    const exists = this.db.prepare(
      'SELECT id FROM blacklist WHERE scope_kind=? AND scope_id=? AND qq=? AND active=1',
    ).get(kind, id, target);
    if (exists) return false;
    this.db.prepare(`
      INSERT INTO blacklist(scope_kind, scope_id, qq, name, reason, created_at, created_by, active)
      VALUES(?,?,?,?,?,?,?,1)
    `).run(kind, id, target, String(name || ''), String(reason || ''), Date.now(), String(createdBy || ''));
    return true;
  }

  removeBlacklist(scope, qq) {
    const { kind, id } = this.scope(scope);
    const result = this.db.prepare(
      'UPDATE blacklist SET active=0 WHERE scope_kind=? AND scope_id=? AND qq=? AND active=1',
    ).run(kind, id, String(qq || '').trim());
    return Number(result.changes || 0) > 0;
  }

  insertBlacklistRaw({ scope_kind, scope_id, qq, name, reason, created_at, created_by }) {
    const target = String(qq || '').trim();
    if (!target) return false;
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO blacklist(scope_kind, scope_id, qq, name, reason, created_at, created_by, active)
      VALUES(?,?,?,?,?,?,?,1)
    `).run(
      String(scope_kind || 'group'),
      normalizeId(scope_id),
      target,
      String(name || ''),
      String(reason || ''),
      Number(created_at) || Date.now(),
      String(created_by || ''),
    );
    return Number(result.changes || 0) > 0;
  }

  stats() {
    return {
      memory: this.memory.stats(),
      blacklist: this.db.prepare('SELECT COUNT(*) n FROM blacklist WHERE active=1').get().n,
      wordRules: this.db.prepare('SELECT COUNT(*) n FROM word_rules WHERE active=1').get().n,
      wordScopes: this.db.prepare('SELECT COUNT(*) n FROM word_scope_state').get().n,
      agent: this.agent.stats(),
    };
  }

  // ---------------------------------------------------------------- 词库

  replaceWordRules(scope, kind, list) {
    const target = this.scope(scope);
    const now = Date.now();
    this.db.prepare(`
      UPDATE word_rules SET active=0, updated_at=?
      WHERE scope_kind=? AND scope_id=? AND kind=? AND active=1
    `).run(now, target.kind, target.id, kind);
    for (const item of list || []) {
      const parsed = parseWordEntry(item);
      if (!parsed) continue;
      this.db.prepare(`
        INSERT INTO word_rules(scope_kind, scope_id, kind, keyword, score, created_at, updated_at, active)
        VALUES(?,?,?,?,?,?,?,1)
        ON CONFLICT(scope_kind, scope_id, kind, keyword) WHERE active=1
        DO UPDATE SET score=excluded.score, updated_at=excluded.updated_at, active=1
      `).run(target.kind, target.id, kind, parsed.keyword, parsed.score, now, now);
    }
  }

  setScopeConfigured(scope, configured = true) {
    const target = this.scope(scope);
    this.db.prepare(`
      INSERT INTO word_scope_state(scope_kind, scope_id, configured) VALUES(?,?,?)
      ON CONFLICT(scope_kind, scope_id) DO UPDATE SET configured=excluded.configured
    `).run(target.kind, target.id, configured ? 1 : 0);
  }

  isScopeConfigured(scope) {
    const target = this.scope(scope);
    const row = this.db.prepare(
      'SELECT configured FROM word_scope_state WHERE scope_kind=? AND scope_id=?',
    ).get(target.kind, target.id);
    return !!row?.configured;
  }

  listWordRows(scope, kind) {
    const target = this.scope(scope);
    return this.db.prepare(`
      SELECT keyword, score FROM word_rules
      WHERE scope_kind=? AND scope_id=? AND kind=? AND active=1 ORDER BY id
    `).all(target.kind, target.id, kind);
  }

  getWordRules(scope) {
    const target = this.scope(scope);
    const configured = this.isScopeConfigured(scope);
    const globalBanned = this.listWordRows({ kind: 'global', id: '' }, 'banned');
    const globalStrong = this.listWordRows({ kind: 'global', id: '' }, 'strong');
    const groupBanned = configured ? this.listWordRows(scope, 'banned') : [];
    const groupStrong = this.listWordRows(scope, 'strong');
    const groupWhitelist = this.listWordRows(scope, 'whitelist');
    const banned = configured ? groupBanned : globalBanned;
    const strong = groupStrong.length ? groupStrong : globalStrong;
    return {
      bannedWords: banned.map(entryText),
      strongKeywords: strong.map(entryText),
      whitelistKeywords: groupWhitelist.map((row) => row.keyword),
      hasGroupRule: configured,
    };
  }

  /** 把主插件配置同步进词库；配置仍是 WebUI 里的编辑入口。 */
  syncWordRules(config = {}) {
    this.replaceWordRules({ kind: 'global', id: '' }, 'banned', config.bannedWords || []);
    this.replaceWordRules({ kind: 'global', id: '' }, 'strong', config.strongKeywords || []);
    const groups = Array.isArray(config.groupRules) ? config.groupRules : [];
    const ids = new Set();
    for (const rule of groups) {
      const id = normalizeId(rule.guildId);
      if (!id) continue;
      ids.add(id);
      this.replaceWordRules({ kind: 'group', id }, 'banned', rule.bannedWords || []);
      this.replaceWordRules({ kind: 'group', id }, 'strong', rule.strongKeywords || []);
      this.replaceWordRules({ kind: 'group', id }, 'whitelist', rule.whitelistKeywords || []);
      this.setScopeConfigured({ kind: 'group', id }, true);
    }
    const existing = this.db.prepare(
      "SELECT scope_id FROM word_scope_state WHERE scope_kind='group'",
    ).all();
    for (const row of existing) {
      if (ids.has(row.scope_id)) continue;
      this.db.prepare('DELETE FROM word_rules WHERE scope_kind=? AND scope_id=?').run('group', row.scope_id);
      this.db.prepare('DELETE FROM word_scope_state WHERE scope_kind=? AND scope_id=?').run('group', row.scope_id);
    }
  }

  // ---------------------------------------------------------------- 迁移

  metaGet(key) {
    return this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null;
  }

  metaSet(key, value) {
    this.db.prepare(`
      INSERT INTO meta(key, value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(key, String(value));
  }

  migrateLegacy(options = {}) {
    const logger = options.logger || console;
    const migrated = [];
    if (this.migrateMemorySqlite(options.legacyMemoryDb, logger)) migrated.push('memory-sqlite');
    if (this.migrateMemoryMarkdown(logger)) migrated.push('memory-md');
    if (this.migrateBlacklistFiles(options.legacyBlacklist, logger)) migrated.push('blacklist-md');
    return migrated;
  }

  migrateMemorySqlite(legacyFile, logger) {
    if (!legacyFile) return false;
    const file = path.resolve(this.baseDir, legacyFile);
    if (file === this.file || !fs.existsSync(file)) return false;
    const key = `migrated:memory-sqlite:${file}`;
    if (this.metaGet(key)) return false;
    let source = null;
    try {
      source = new DatabaseSync(file);
      const rows = source.prepare('SELECT * FROM memories WHERE active=1').all();
      for (const row of rows) {
        this.memory.insertRaw({
          scope_kind: row.scope_kind,
          scope_id: row.scope_id,
          category: row.category,
          label: row.label,
          content: row.content,
          created_at: row.created_at,
          updated_at: row.updated_at,
        });
      }
      this.metaSet(key, String(rows.length));
      logger.info?.(`[qqgm-sqlite] 已从旧记忆库迁入 ${rows.length} 条`);
      return rows.length > 0;
    } catch (error) {
      logger.warn?.(`[qqgm-sqlite] 旧记忆库迁移失败：${String(error)}`);
      return false;
    } finally {
      try { source?.close(); } catch { /* ignore */ }
    }
  }

  migrateMemoryMarkdown(logger) {
    if (this.metaGet('migrated:memory-md')) return false;
    let total = 0;
    let files = [];
    try {
      files = fs.readdirSync(this.baseDir).filter((name) => /^Memory(?:_\d+_(?:群聊|私聊))?\.md$/.test(name));
    } catch { /* ignore */ }
    for (const name of files) {
      const match = /^Memory(?:_(\d+)_(群聊|私聊))?\.md$/.exec(name);
      if (!match) continue;
      const scope = match[1]
        ? { kind: match[2] === '群聊' ? 'group' : 'private', id: match[1] }
        : { kind: 'global', id: '' };
      try {
        const content = fs.readFileSync(path.join(this.baseDir, name), 'utf8');
        const blocks = parseMemoryMarkdown(content);
        for (const item of blocks) {
          if (this.memory.insertRaw({
            scope_kind: scope.kind,
            scope_id: scope.id,
            category: item.category,
            label: item.label,
            content: item.content,
            created_at: item.created_at,
          })) total += 1;
        }
      } catch (error) {
        logger.warn?.(`[qqgm-sqlite] ${name} 迁移失败：${String(error)}`);
      }
    }
    this.metaSet('migrated:memory-md', String(total));
    if (total) logger.info?.(`[qqgm-sqlite] 已从 Memory*.md 迁入 ${total} 条`);
    return total > 0;
  }

  migrateBlacklistFiles(template, logger) {
    if (this.metaGet('migrated:blacklist-md')) return false;
    const tpl = String(template || 'banMember.md').trim();
    const dot = tpl.lastIndexOf('.');
    const base = dot > 0 ? tpl.slice(0, dot) : tpl;
    const ext = dot > 0 ? tpl.slice(dot) : '';
    let total = 0;
    let files = [];
    try {
      const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_(\\d+)${ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
      files = fs.readdirSync(this.baseDir).filter((name) => re.test(name));
    } catch { /* ignore */ }
    for (const name of files) {
      const match = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_(\\d+)${ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).exec(name);
      if (!match) continue;
      try {
        const content = fs.readFileSync(path.join(this.baseDir, name), 'utf8');
        for (const item of parseBlacklistMarkdown(content)) {
          if (this.insertBlacklistRaw({
            scope_kind: 'group',
            scope_id: match[1],
            qq: item.qq,
            name: item.name,
            created_at: Date.parse(item.at) || Date.now(),
            created_by: 'legacy-md',
          })) total += 1;
        }
      } catch (error) {
        logger.warn?.(`[qqgm-sqlite] ${name} 迁移失败：${String(error)}`);
      }
    }
    this.metaSet('migrated:blacklist-md', String(total));
    if (total) logger.info?.(`[qqgm-sqlite] 已从黑名单文件迁入 ${total} 条`);
    return total > 0;
  }

  close() {
    try { this.db.close(); } catch { /* ignore */ }
  }
}

module.exports = {
  QqgmDatabase,
  MemoryStore,
  AgentDecisionStore,
  parseWordEntry,
  parseMemoryMarkdown,
  parseBlacklistMarkdown,
};
