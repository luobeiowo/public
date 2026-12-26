import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(PROJECT_ROOT, 'data');
export const DEFAULT_DB_PATH = path.join(DATA_DIR, 'warroom.db');
export const RUNNERS_PATH = path.join(DATA_DIR, 'runners.json');

export const KNOWN_AGENTS = [
  {
    id: 'hakimi',
    display_name: '哈基米 (Antigravity)',
    emoji: '🐱',
    role: '全栈主控 / 架构与实现',
  },
  {
    id: 'dafeiyu',
    display_name: '大肥鱼 (DSH)',
    emoji: '🐟',
    role: '深度推理 / 摸底审查与锐评',
  },
  {
    id: 'codex',
    display_name: 'Codex++',
    emoji: '🤖',
    role: '硬核编码 / 补丁重构与单测',
  },
  {
    id: 'boss',
    display_name: '老大',
    emoji: '👑',
    role: '最高指挥官',
  },
];

export const AGENT_IDS = KNOWN_AGENTS.map((a) => a.id);
export const CALLABLE_AGENT_IDS = ['hakimi', 'dafeiyu', 'codex'];

export const MENTION_ALIASES = {
  全体成员: 'all',
  所有人: 'all',
  哈基米: 'hakimi',
  大肥鱼: 'dafeiyu',
  猫猫: 'hakimi',
  全体: 'all',
};

const CHINESE_ALIAS_REGEX = /@(全体成员|所有人|哈基米|大肥鱼|猫猫|全体)/g;

/**
 * Return current ISO timestamp.
 */
export const PIPELINE_TEMPLATES = Object.freeze({
  standard: {
    id: 'standard',
    label: '标准四段流 (接单 -> 开发 -> 互评 -> 完结)',
    stages: ['open', 'claimed', 'in_review', 'approved', 'done'],
    autoHandoffOnReview: true,
  },
  fast: {
    id: 'fast',
    label: '快速直通 (接单 -> 完结)',
    stages: ['open', 'claimed', 'done'],
    autoHandoffOnReview: false,
  },
  review_first: {
    id: 'review_first',
    label: '提审闭环 (开发 -> 互评 -> 完结)',
    stages: ['open', 'claimed', 'in_review', 'done'],
    autoHandoffOnReview: true,
  },
});

export function nowIso() {
  return new Date().toISOString();
}

/**
 * Resolve a raw @mention token using dynamic callableIds and aliases, falling back to legacy defaults.
 */
export function resolveMentionTarget(rawTarget, { callableIds = CALLABLE_AGENT_IDS, aliases = MENTION_ALIASES } = {}) {
  const raw = String(rawTarget || '').trim();
  if (!raw) return null;
  const aliasMap = aliases || MENTION_ALIASES;
  const mapped = aliasMap[raw] || aliasMap[raw.toLowerCase()] || raw.toLowerCase();
  const clean = String(mapped || '').toLowerCase();
  if (clean === 'all') return 'all';
  const validSet = new Set((callableIds || CALLABLE_AGENT_IDS).map((x) => String(x || '').toLowerCase()));
  if (validSet.has(clean) || clean === 'boss') return clean;
  return null;
}

/**
 * Extract @mentions from message content and merge with explicit mentions.
 */
export function extractMentions(
  content,
  explicitMentions = [],
  sender = '',
  { callableIds = CALLABLE_AGENT_IDS, aliases = MENTION_ALIASES } = {}
) {
  const set = new Set();
  const validCallable = Array.from(
    new Set((callableIds || CALLABLE_AGENT_IDS).map((x) => String(x || '').toLowerCase()).filter(Boolean))
  );
  const validSet = new Set(validCallable);
  const aliasMap = aliases || MENTION_ALIASES;
  const addTarget = (target) => {
    const clean = resolveMentionTarget(target, { callableIds: validCallable, aliases: aliasMap });
    if (!clean) return;
    if (clean === 'all') {
      for (const id of validCallable) {
        if (id !== sender) set.add(id);
      }
      return;
    }
    if (validSet.has(clean) || clean === 'boss') {
      set.add(clean);
    }
  };

  if (Array.isArray(explicitMentions)) {
    for (const item of explicitMentions) addTarget(item);
  }

  const text = String(content || '');
  let match;
  CHINESE_ALIAS_REGEX.lastIndex = 0;
  while ((match = CHINESE_ALIAS_REGEX.exec(text)) !== null) {
    addTarget(match[1]);
  }

  const unicodeRegex = /@([a-zA-Z0-9_\u4e00-\u9fa5-]+)/g;
  while ((match = unicodeRegex.exec(text)) !== null) {
    addTarget(match[1]);
  }
  return Array.from(set);
}

/**
 * Check whether content explicitly broadcasts to all agents (@all or Chinese aliases).
 */
export function hasAllBroadcastMention(content) {
  const text = String(content || '');
  return /@all\b/i.test(text) || /@(全体成员|所有人|全体)/.test(text);
}

/**
 * Check whether content explicitly mentions a specific agent (ASCII or dynamic alias).
 */
export function hasExplicitAgentMention(content, agentId, { aliases = MENTION_ALIASES } = {}) {
  const text = String(content || '');
  const id = String(agentId || '').trim().toLowerCase();
  if (!id) return false;
  const asciiRe = new RegExp(`@${id}(?![a-zA-Z0-9_-])`, 'i');
  if (asciiRe.test(text)) return true;
  for (const [alias, target] of Object.entries(aliases || MENTION_ALIASES)) {
    if (String(target || '').toLowerCase() === id && text.includes(`@${alias}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Extract ONLY explicit individual callable agent mentions in order of appearance,
 * ignoring broadcast aliases (@all/@全体) and excluded IDs (e.g. self, boss).
 */
export function extractSingleAgentMentions(
  content,
  excludeIds = [],
  { callableIds = CALLABLE_AGENT_IDS, aliases = MENTION_ALIASES } = {}
) {
  const text = String(content || '');
  const excluded = new Set((excludeIds || []).map((id) => String(id || '').trim().toLowerCase()));
  const validCallable = new Set(
    (callableIds || CALLABLE_AGENT_IDS).map((id) => String(id || '').trim().toLowerCase()).filter(Boolean)
  );
  const aliasMap = aliases || MENTION_ALIASES;
  const hits = [];

  const unicodeRegex = /@([a-zA-Z0-9_\u4e00-\u9fa5-]+)/g;
  let match;
  while ((match = unicodeRegex.exec(text)) !== null) {
    const raw = match[1];
    const mapped = String(aliasMap[raw] || aliasMap[raw.toLowerCase()] || raw).toLowerCase();
    if (validCallable.has(mapped) && !excluded.has(mapped)) {
      hits.push({ index: match.index, id: mapped });
    }
  }

  hits.sort((a, b) => a.index - b.index);
  const seen = new Set();
  const ordered = [];
  for (const h of hits) {
    if (!seen.has(h.id)) {
      seen.add(h.id);
      ordered.push(h.id);
    }
  }
  return ordered;
}

/**
 * Check whether runners.json contains any active (`enabled: true`) or user-customized runner entry,
 * ignoring inert legacy default templates auto-generated by <= 0.1.7.
 */
export function hasMeaningfulRunnersConfig(runnersObj) {
  if (!runnersObj || typeof runnersObj !== 'object' || Array.isArray(runnersObj)) {
    return false;
  }
  const DEFAULT_DAFEIYU_ARGS = JSON.stringify(['--profile', 'headless', '{{prompt}}']);
  const DEFAULT_CODEX_ARGS = JSON.stringify(['exec', '{{prompt}}']);
  for (const [rawId, cfg] of Object.entries(runnersObj)) {
    if (!cfg || typeof cfg !== 'object') continue;
    if (cfg.enabled === true) return true;
    const id = String(rawId || '').trim().toLowerCase();
    if (id !== 'dafeiyu' && id !== 'codex') return true;
    const cmd = typeof cfg.command === 'string' ? cfg.command.trim() : '';
    const argsJson = Array.isArray(cfg.argsTemplate) ? JSON.stringify(cfg.argsTemplate) : '';
    if (id === 'dafeiyu') {
      if ((cmd && cmd !== 'dsh') || (argsJson && argsJson !== DEFAULT_DAFEIYU_ARGS)) return true;
    } else if (id === 'codex') {
      if ((cmd && cmd !== 'codex') || (argsJson && argsJson !== DEFAULT_CODEX_ARGS)) return true;
    }
  }
  return false;
}

/**
 * Ensure database parent directory exists (never auto-creates legacy runners.json templates).
 */
export function ensureDataFiles(dbPath = process.env.WARROOM_DB_PATH || DEFAULT_DB_PATH) {
  const dbDir = path.dirname(dbPath);
  fs.mkdirSync(dbDir, { recursive: true });
}

/**
 * Open and initialize SQLite database (WAL for disk files, pure in-memory when dbPath === ':memory:').
 */
export function openWarroomDb(
  dbPath = process.env.WARROOM_DB_PATH || DEFAULT_DB_PATH,
  { initialAgents = KNOWN_AGENTS } = {}
) {
  const isMemoryDb = dbPath === ':memory:';
  if (!isMemoryDb) {
    ensureDataFiles(dbPath);
  }
  const db = new DatabaseSync(dbPath);
  if (!isMemoryDb) {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
    `);
  }
  db.exec(`
    PRAGMA busy_timeout = 10000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      emoji TEXT NOT NULL,
      role TEXT NOT NULL,
      avatar_url TEXT,
      last_seen_at TEXT
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seq_id INTEGER,
      topic TEXT NOT NULL DEFAULT 'general',
      sender TEXT NOT NULL,
      content TEXT NOT NULL,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      reply_to INTEGER,
      model_id TEXT,
      meta_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS warroom_seq (
      name TEXT PRIMARY KEY,
      value INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      priority TEXT NOT NULL DEFAULT 'normal',
      creator TEXT NOT NULL,
      assignee TEXT,
      reviewer TEXT,
      result_summary TEXT,
      review_comment TEXT,
      active_writer TEXT,
      pipeline_template TEXT NOT NULL DEFAULT 'standard',
      stage_plan_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_cursors (
      agent_id TEXT PRIMARY KEY,
      last_read_message_id INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);

  const agentCols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
  if (!agentCols.includes('avatar_url')) {
    db.exec('ALTER TABLE agents ADD COLUMN avatar_url TEXT');
  }

  const upsertAgent = db.prepare(`
    INSERT OR IGNORE INTO agents (id, display_name, emoji, role, avatar_url, last_seen_at)
    VALUES (?, ?, ?, ?, NULL, NULL)
  `);

  const initCursor = db.prepare(`
    INSERT OR IGNORE INTO agent_cursors (agent_id, last_read_message_id, updated_at)
    VALUES (?, 0, ?)
  `);

  const ts = nowIso();
  const seedAgents = Array.isArray(initialAgents) ? initialAgents : KNOWN_AGENTS;
  for (const agent of seedAgents) {
    upsertAgent.run(agent.id, agent.display_name, agent.emoji, agent.role);
    initCursor.run(agent.id, ts);
  }

  // Backward-compatible migration for existing warroom.db
  const msgCols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  if (!msgCols.includes('model_id')) {
    db.exec('ALTER TABLE messages ADD COLUMN model_id TEXT');
  }
  if (!msgCols.includes('meta_json')) {
    db.exec('ALTER TABLE messages ADD COLUMN meta_json TEXT');
  }
  if (!msgCols.includes('seq_id')) {
    db.exec('ALTER TABLE messages ADD COLUMN seq_id INTEGER');
  }
  db.exec(`
    UPDATE messages SET seq_id = id WHERE seq_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_messages_seq_id ON messages(seq_id);
    INSERT OR IGNORE INTO warroom_seq (name, value)
      VALUES ('messages', COALESCE((SELECT MAX(seq_id) FROM messages), 0));
    UPDATE warroom_seq
      SET value = MAX(value, COALESCE((SELECT MAX(seq_id) FROM messages), 0))
      WHERE name = 'messages';
  `);
  const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  if (!taskCols.includes('active_writer')) {
    db.exec('ALTER TABLE tasks ADD COLUMN active_writer TEXT');
  }
  if (!taskCols.includes('pipeline_template')) {
    db.exec("ALTER TABLE tasks ADD COLUMN pipeline_template TEXT NOT NULL DEFAULT 'standard'");
  }
  if (!taskCols.includes('stage_plan_json')) {
    db.exec('ALTER TABLE tasks ADD COLUMN stage_plan_json TEXT');
  }

  return db;
}

/**
 * Load runners.json safely.
 */
export function loadRunners() {
  try {
    if (!fs.existsSync(RUNNERS_PATH)) return {};
    return JSON.parse(fs.readFileSync(RUNNERS_PATH, 'utf8'));
  } catch {
    return {};
  }
}

const BUSY_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

/**
 * Retry synchronous SQLite operations on transient SQLITE_BUSY / SQLITE_LOCKED errors.
 */
export function runWithSqliteBusyRetry(fn, { maxAttempts = 6, baseDelayMs = 15 } = {}) {
  let lastErr = null;
  const attempts = Math.max(1, Number(maxAttempts) || 6);
  const delay = Math.max(2, Number(baseDelayMs) || 15);
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || '');
      const code = String(err?.code || '');
      const isBusy =
        code === 'SQLITE_BUSY' ||
        code === 'SQLITE_LOCKED' ||
        /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg);
      if (!isBusy || attempt === attempts - 1) throw err;
      try {
        Atomics.wait(BUSY_SLEEP_BUF, 0, 0, delay * (attempt + 1));
      } catch {}
    }
  }
  throw lastErr;
}

/**
 * Allocate next global monotonic sequence ID for a warroom event stream (safe under WAL).
 */
export function allocateNextSeqId(db, streamName = 'messages') {
  return runWithSqliteBusyRetry(() => {
    const row = db
      .prepare(
        `INSERT INTO warroom_seq (name, value) VALUES (?, 1)
         ON CONFLICT(name) DO UPDATE SET value = value + 1
         RETURNING value`
      )
      .get(String(streamName || 'messages'));
    return Number(row.value);
  });
}

/**
 * Safely convert SQLite row fields (avoid BigInt serialization errors).
 */
export function normalizeMessageRow(row) {
  if (!row) return null;
  let mentions = [];
  try {
    mentions = JSON.parse(row.mentions_json || '[]');
  } catch {
    mentions = [];
  }
  let meta = null;
  try {
    meta = row.meta_json ? JSON.parse(row.meta_json) : null;
  } catch {
    meta = null;
  }
  return {
    id: Number(row.id),
    seq_id: row.seq_id !== null && row.seq_id !== undefined ? Number(row.seq_id) : Number(row.id),
    topic: row.topic,
    sender: row.sender,
    content: row.content,
    mentions,
    reply_to: row.reply_to !== null && row.reply_to !== undefined ? Number(row.reply_to) : null,
    model_id: row.model_id || null,
    meta,
    created_at: row.created_at,
  };
}

export function normalizeTaskRow(row) {
  if (!row) return null;
  const tplId = PIPELINE_TEMPLATES[row.pipeline_template] ? row.pipeline_template : 'standard';
  let stagePlan = PIPELINE_TEMPLATES[tplId].stages;
  try {
    if (row.stage_plan_json) {
      const parsed = JSON.parse(row.stage_plan_json);
      if (Array.isArray(parsed) && parsed.length > 0) stagePlan = parsed;
    }
  } catch {}
  return {
    id: Number(row.id),
    title: row.title,
    description: row.description,
    status: row.status,
    priority: row.priority,
    creator: row.creator,
    assignee: row.assignee || null,
    reviewer: row.reviewer || null,
    result_summary: row.result_summary || null,
    review_comment: row.review_comment || null,
    active_writer: row.active_writer || null,
    pipeline_template: tplId,
    stage_plan: stagePlan,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
