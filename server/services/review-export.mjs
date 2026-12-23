import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeMessageRow, normalizeTaskRow } from '../db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_OUTPUT_DIR = path.resolve(__dirname, '..', '..', 'output');
const MAX_COUNT_LIMIT = 200;
const DEFAULT_INITIAL_LIMIT = 40;
const CONTEXT_WINDOW_SIZE = 10;
const NEW_MODE_FALLBACK_LIMIT = 10;

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

const NOT_RECEIPT_SQL = `(
  meta_json IS NULL
  OR CASE
       WHEN json_valid(meta_json) THEN (
         COALESCE(json_extract(meta_json, '$.kind'), '') != 'review_export_notice'
         AND COALESCE(json_extract(meta_json, '$.type'), '') != 'review_export_notice'
         AND COALESCE(json_extract(meta_json, '$.review_export_notice'), 0) != 1
       )
       ELSE 1
     END
)`;

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {}
}

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt === 3) throw err;
        sleepSyncMs(15 * (attempt + 1));
      }
    }
    throw lastErr;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function formatBeijingParts(dateInput = new Date()) {
  const base = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const valid = Number.isNaN(base.getTime()) ? new Date() : base;
  const shifted = new Date(valid.getTime() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const y = shifted.getUTCFullYear();
  const m = pad(shifted.getUTCMonth() + 1);
  const d = pad(shifted.getUTCDate());
  const hh = pad(shifted.getUTCHours());
  const mm = pad(shifted.getUTCMinutes());
  const ss = pad(shifted.getUTCSeconds());
  return {
    reviewId: `REV-${y}${m}${d}-${hh}${mm}${ss}`,
    exportedAt: `${y}-${m}-${d} ${hh}:${mm}:${ss} +08:00`,
    fileStamp: `${y}${m}${d}_${hh}${mm}${ss}`,
  };
}

export function isReviewExportNotice(msg) {
  const meta = msg?.meta;
  if (!meta || typeof meta !== 'object') return false;
  return (
    meta.kind === 'review_export_notice' ||
    meta.type === 'review_export_notice' ||
    meta.review_export_notice === true
  );
}

export function formatNonEmptyBlackboardSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const constraints = Array.isArray(snapshot.confirmed_constraints) ? snapshot.confirmed_constraints : [];
  const pins = Array.isArray(snapshot.pinned_cards) ? snapshot.pinned_cards : [];
  const proposals = Array.isArray(snapshot.pending_proposals) ? snapshot.pending_proposals : [];
  const risks = Array.isArray(snapshot.open_risks) ? snapshot.open_risks : [];
  const conflicts = Array.isArray(snapshot.conflict_queue) ? snapshot.conflict_queue : [];
  const statuses = snapshot.agent_status && typeof snapshot.agent_status === 'object' ? Object.entries(snapshot.agent_status) : [];
  const version = Number(snapshot.version) || 0;

  const hasContent =
    version > 0 ||
    constraints.length > 0 ||
    pins.length > 0 ||
    proposals.length > 0 ||
    risks.length > 0 ||
    conflicts.length > 0 ||
    statuses.length > 0;
  if (!hasContent) return '';

  const lines = [];
  if (snapshot.goal) lines.push(`- **当前目标**: ${snapshot.goal} (v${version})`);
  if (constraints.length > 0) {
    lines.push('- **已确认约束**:');
    for (const c of constraints) {
      lines.push(`  - [${c.id || '-'}] ${typeof c === 'string' ? c : c.text || c.content || JSON.stringify(c)}`);
    }
  }
  if (pins.length > 0) {
    lines.push('- **置顶卡片**:');
    for (const p of pins) {
      lines.push(`  - [#${p.seq_id || p.id || '-'}] ${p.sender || '-'}: ${p.content || ''}`);
    }
  }
  if (proposals.length > 0) {
    lines.push('- **待裁决提案**:');
    for (const p of proposals) {
      lines.push(`  - [${p.id || '-'}] ${p.agent_id || p.author || '-'}: ${p.text || p.content || JSON.stringify(p)}`);
    }
  }
  if (risks.length > 0) {
    lines.push('- **未关闭风险**:');
    for (const r of risks) {
      lines.push(`  - ${typeof r === 'string' ? r : r.text || r.description || JSON.stringify(r)}`);
    }
  }
  if (conflicts.length > 0) {
    lines.push('- **版本冲突队列**:');
    for (const c of conflicts) {
      lines.push(`  - [${c.id || '-'}] ${c.agent_id || '-'}: ${c.reason || JSON.stringify(c)}`);
    }
  }
  if (statuses.length > 0) {
    lines.push('- **成员状态**:');
    for (const [id, info] of statuses) {
      lines.push(`  - ${id}: ${info?.summary || info?.status || '-'}`);
    }
  }
  return lines.join('\n').trim();
}

function loadReviewState(statePath) {
  if (!fs.existsSync(statePath)) return { channels: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.channels && typeof parsed.channels === 'object') {
      return parsed;
    }
    return { channels: {} };
  } catch {
    try {
      fs.renameSync(statePath, `${statePath}.corrupt.${Date.now()}`);
    } catch {}
    return { channels: {} };
  }
}

function resolveUniqueHistoryPath(historyDir, fileStamp) {
  let candidate = path.join(historyDir, `review_${fileStamp}.md`);
  if (!fs.existsSync(candidate)) return candidate;
  let suffix = 2;
  while (fs.existsSync(path.join(historyDir, `review_${fileStamp}_${suffix}.md`))) {
    suffix += 1;
  }
  candidate = path.join(historyDir, `review_${fileStamp}_${suffix}.md`);
  return candidate;
}

function formatMessageSection(messages, emptyText) {
  if (!Array.isArray(messages) || messages.length === 0) return emptyText;
  return messages
    .map((m) => `### [#${m.seq_id}] ${m.sender} (${m.created_at || '未知时间'} | ${m.model_id || '-'})\n\n${m.content}`)
    .join('\n\n');
}

function formatTasksSection(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return '暂无未完结任务';
  return tasks
    .map((t) => {
      const lines = [
        `### #${t.id} [${t.status}] (${t.priority || 'normal'}) ${t.title}`,
        `- **负责人**: ${t.assignee || '未指派'} | **审查人**: ${t.reviewer || '未指定'}`,
        `- **描述**: ${t.description ?? ''}`,
      ];
      if (t.result_summary !== null && t.result_summary !== undefined && String(t.result_summary) !== '') {
        lines.push(`- **结果摘要**: ${t.result_summary}`);
      }
      return lines.join('\n');
    })
    .join('\n\n');
}

/**
 * Pure Node.js lossless review pack exporter (zero LLM calls, zero content truncation).
 */
export function exportReviewInbox({
  db,
  topic = 'general',
  mode = 'incremental',
  count = null,
  hint = '',
  outputDir = DEFAULT_OUTPUT_DIR,
  blackboardText = '',
  now = new Date(),
} = {}) {
  const channel = String(topic || 'general').trim() || 'general';
  const exportMode = ['incremental', 'count', 'new'].includes(mode) ? mode : 'incremental';
  const focusHint = String(hint || '').trim();
  const stamp = formatBeijingParts(now);

  const statePath = path.join(outputDir, 'review_state.json');
  const state = loadReviewState(statePath);
  const prevChannel = state.channels?.[channel] || {};
  const prevSeq = Number(prevChannel.last_exported_seq_id) || 0;
  const prevReviewId = prevChannel.last_review_id || null;

  let contextMessages = [];
  let newMessages = [];
  let previousReviewIdHeader = '无';

  if (exportMode === 'count') {
    const limit = Math.max(1, Math.min(MAX_COUNT_LIMIT, Math.floor(Number(count) || DEFAULT_INITIAL_LIMIT)));
    const rows = db
      .prepare(
        `SELECT * FROM messages
         WHERE topic = ? AND ${NOT_RECEIPT_SQL}
         ORDER BY COALESCE(seq_id, id) DESC, id DESC
         LIMIT ?`
      )
      .all(channel, limit)
      .reverse()
      .map(normalizeMessageRow)
      .filter((m) => m && !isReviewExportNotice(m));
    newMessages = rows;
    previousReviewIdHeader = prevReviewId || '无';
  } else if (exportMode === 'new') {
    previousReviewIdHeader = '无';
    const freshRows = db
      .prepare(
        `SELECT * FROM messages
         WHERE topic = ? AND COALESCE(seq_id, id) > ? AND ${NOT_RECEIPT_SQL}
         ORDER BY COALESCE(seq_id, id) ASC, id ASC`
      )
      .all(channel, prevSeq)
      .map(normalizeMessageRow)
      .filter((m) => m && !isReviewExportNotice(m));
    if (freshRows.length > 0) {
      newMessages = freshRows;
    } else {
      newMessages = db
        .prepare(
          `SELECT * FROM messages
           WHERE topic = ? AND ${NOT_RECEIPT_SQL}
           ORDER BY COALESCE(seq_id, id) DESC, id DESC
           LIMIT ?`
        )
        .all(channel, NEW_MODE_FALLBACK_LIMIT)
        .reverse()
        .map(normalizeMessageRow)
        .filter((m) => m && !isReviewExportNotice(m));
    }
  } else if (prevSeq > 0) {
    previousReviewIdHeader = prevReviewId || '无';
    contextMessages = db
      .prepare(
        `SELECT * FROM messages
         WHERE topic = ? AND COALESCE(seq_id, id) <= ? AND ${NOT_RECEIPT_SQL}
         ORDER BY COALESCE(seq_id, id) DESC, id DESC
         LIMIT ?`
      )
      .all(channel, prevSeq, CONTEXT_WINDOW_SIZE)
      .reverse()
      .map(normalizeMessageRow)
      .filter((m) => m && !isReviewExportNotice(m));
    newMessages = db
      .prepare(
        `SELECT * FROM messages
         WHERE topic = ? AND COALESCE(seq_id, id) > ? AND ${NOT_RECEIPT_SQL}
         ORDER BY COALESCE(seq_id, id) ASC, id ASC`
      )
      .all(channel, prevSeq)
      .map(normalizeMessageRow)
      .filter((m) => m && !isReviewExportNotice(m));
  } else {
    previousReviewIdHeader = '无';
    newMessages = db
      .prepare(
        `SELECT * FROM messages
         WHERE topic = ? AND ${NOT_RECEIPT_SQL}
         ORDER BY COALESCE(seq_id, id) DESC, id DESC
         LIMIT ?`
      )
      .all(channel, DEFAULT_INITIAL_LIMIT)
      .reverse()
      .map(normalizeMessageRow)
      .filter((m) => m && !isReviewExportNotice(m));
  }

  const allMessages = [...contextMessages, ...newMessages];
  const newSeq = allMessages.length > 0 ? Math.max(...allMessages.map((m) => m.seq_id)) : prevSeq;
  const participantsList = [];
  const seenSenders = new Set();
  for (const m of allMessages) {
    if (m.sender && !seenSenders.has(m.sender)) {
      seenSenders.add(m.sender);
      participantsList.push(m.sender);
    }
  }
  const participants = participantsList.length > 0 ? participantsList.join(', ') : '无';

  const tasks = db
    .prepare("SELECT * FROM tasks WHERE status != 'done' ORDER BY updated_at DESC, id DESC")
    .all()
    .map(normalizeTaskRow)
    .filter(Boolean);

  const mdLines = [
    '# 多 Agent 作战室无损送审包',
    '',
    `- **Review-ID**: \`${stamp.reviewId}\``,
    `- **Exported-At**: \`${stamp.exportedAt}\``,
    `- **Channel**: \`${channel}\``,
    `- **Export-Mode**: \`${exportMode}\``,
    `- **Focus-Hint**: \`${focusHint || '无'}\``,
    `- **Previous-Review-ID**: \`${previousReviewIdHeader}\``,
    `- **Watermark**: \`prev_seq=${prevSeq} -> new_seq=${newSeq}\``,
    `- **Message-Counts**: \`context=${contextMessages.length}, new=${newMessages.length}, total=${allMessages.length}\``,
    `- **Participants**: \`${participants}\``,
    '',
    '## 1. 当前未完结任务（SQLite tasks）',
    '',
    formatTasksSection(tasks),
    '',
    '## 2. 过渡上下文（上次 /r 水位线前最多 10 条，仅供参考衔接）',
    '',
    formatMessageSection(contextMessages, '无'),
    '',
    '## 3. 本阶段新增讨论（完整原文，零截断）',
    '',
    formatMessageSection(newMessages, '自上次 /r 以来暂无新增消息'),
  ];

  const cleanBlackboard = String(blackboardText || '').trim();
  if (cleanBlackboard) {
    mdLines.push('', '## 4. 公共白板快照（可选）', '', cleanBlackboard);
  }
  const markdown = `${mdLines.join('\n')}\n`;

  const inboxPath = path.join(outputDir, 'review_inbox.md');
  const historyDir = path.join(outputDir, 'review_history');
  const historyPath = resolveUniqueHistoryPath(historyDir, stamp.fileStamp);
  const historyRelativePath = `output/review_history/${path.basename(historyPath)}`;

  writeFileAtomic(inboxPath, markdown);
  writeFileAtomic(historyPath, markdown);

  const nextState = {
    ...state,
    channels: {
      ...(state.channels || {}),
      [channel]: {
        last_exported_seq_id: newSeq,
        last_review_id: stamp.reviewId,
        last_exported_at: stamp.exportedAt,
      },
    },
  };
  writeFileAtomic(statePath, `${JSON.stringify(nextState, null, 2)}\n`);

  return {
    ok: true,
    reviewId: stamp.reviewId,
    exportedAt: stamp.exportedAt,
    channel,
    mode: exportMode,
    focusHint,
    previousReviewId: previousReviewIdHeader,
    watermark: { prevSeq, newSeq },
    counts: {
      context: contextMessages.length,
      new: newMessages.length,
      total: allMessages.length,
    },
    participants: participantsList,
    taskCount: tasks.length,
    inboxPath,
    historyPath,
    historyRelativePath,
    statePath,
    markdown,
  };
}
