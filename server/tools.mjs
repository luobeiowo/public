import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  allocateNextSeqId,
  extractMentions,
  loadRunners,
  normalizeMessageRow,
  normalizeTaskRow,
  nowIso,
  PIPELINE_TEMPLATES,
  PROJECT_ROOT,
  runWithSqliteBusyRetry,
} from './db.mjs';
import { loadAgentProfiles } from './config/index.mjs';
import { ensureTaskArtifactDir, listTaskArtifacts } from './agent-tools.mjs';

export const TOOL_DEFINITIONS = [
  {
    name: 'warroom_status',
    description:
      '查看作战室当前状态：更新自己的活跃时间，获取四方成员在线状态、未读 @mention 消息、进行中的任务单，以及最新消息列表。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: '返回最近消息的条数，默认 15。',
        },
        mark_read: {
          type: 'boolean',
          description: '是否同步推进自己的已读游标，默认 true。',
        },
        as_agent: {
          type: 'string',
          description: '可选：覆盖当前 Agent 身份 ID（hakimi / dafeiyu / codex / gemini / boss）。',
        },
      },
    },
  },
  {
    name: 'warroom_post',
    description:
      '向共享作战室消息板发帖留言。正文中支持直接写 @hakimi、@dafeiyu、@codex、@gemini、@boss 或 @all。',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: '发言内容，支持 Markdown 与 @mention。',
        },
        topic: {
          type: 'string',
          description: '话题频道名，默认 general。',
        },
        mentions: {
          type: 'array',
          items: { type: 'string' },
          description: '显式追加需要 @ 提醒的成员 ID 列表。',
        },
        reply_to: {
          type: 'integer',
          description: '可选：回复的消息 ID。',
        },
        as_agent: {
          type: 'string',
          description: '可选：覆盖当前发帖人身份 ID。',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'warroom_read',
    description: '按条件增量读取作战室消息板和任务单列表。',
    inputSchema: {
      type: 'object',
      properties: {
        since_id: {
          type: 'integer',
          description: '只读取 ID 大于 since_id 的消息。',
        },
        topic: {
          type: 'string',
          description: '按话题频道过滤。',
        },
        only_mentions_for: {
          type: 'string',
          description: '只返回 @ 了指定成员 ID 的消息。',
        },
        task_status: {
          type: 'string',
          description: '按任务状态过滤（open / claimed / in_review / approved / changes_requested / done）。',
        },
        limit: {
          type: 'integer',
          description: '最多返回的消息条数，默认 20。',
        },
      },
    },
  },
  {
    name: 'warroom_task_create',
    description:
      '在共享作战室发布一个新任务单。如果不指定 assignee，任务进入公共抢单池，谁先 claim 谁负责。',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: '任务标题。',
        },
        description: {
          type: 'string',
          description: '任务详细说明、验收标准或相关文件路径。',
        },
        assignee: {
          type: 'string',
          description: '可选：指派执行人（hakimi / dafeiyu / codex / gemini），留空则进入抢单池。',
        },
        reviewer: {
          type: 'string',
          description: '可选：指定交叉互评人（reviewer）。',
        },
        priority: {
          type: 'string',
          enum: ['low', 'normal', 'high', 'urgent'],
          description: '优先级，默认 normal。',
        },
        as_agent: {
          type: 'string',
          description: '可选：覆盖创建者身份 ID。',
        },
      },
      required: ['title', 'description'],
    },
  },
  {
    name: 'warroom_task_update',
    description:
      '推进任务状态：抢单（claim）、开始（start）、提交互评（submit_for_review）、审核通过（approve）、打回修改（request_changes）、完结（complete）或重开（reopen）。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'integer',
          description: '任务 ID。',
        },
        action: {
          type: 'string',
          enum: [
            'claim',
            'start',
            'submit_for_review',
            'approve',
            'request_changes',
            'complete',
            'reopen',
          ],
          description: '状态流转动作。',
        },
        result_summary: {
          type: 'string',
          description: '交付结果摘要（建议在 submit_for_review 或 complete 时填写）。',
        },
        review_comment: {
          type: 'string',
          description: '互评意见（在 approve 或 request_changes 时填写）。',
        },
        force: {
          type: 'boolean',
          description: '仅已认证的人类控制台可强制接管或结案，默认 false。',
        },
        active_writer: {
          type: 'string',
          description: '可选：设置或释放代码修改权写锁（如 hakimi-main / codex / 空字符串释放）。',
        },
        as_agent: {
          type: 'string',
          description: '可选：覆盖操作人身份 ID。',
        },
      },
      required: ['task_id', 'action'],
    },
  },
  {
    name: 'warroom_summon',
    description:
      '点名摇人或生成跨端唤醒包。会在消息板发一条高优 @ 召唤帖；如果目标端未开启自动化运行器，返回可直接复制发送的唤醒口令或 Gemini 桌面端上下文包。',
    inputSchema: {
      type: 'object',
      properties: {
        target_agent: {
          type: 'string',
          enum: ['hakimi', 'dafeiyu', 'codex', 'gemini'],
          description: '要唤醒的目标 Agent。',
        },
        prompt: {
          type: 'string',
          description: '希望对方处理的具体指令或问题。',
        },
        task_id: {
          type: 'integer',
          description: '可选：关联的任务 ID。',
        },
        run_headless: {
          type: 'boolean',
          description: '是否尝试通过本地 runners.json 中的 headless 命令直接唤醒，默认 false。',
        },
        as_agent: {
          type: 'string',
          description: '可选：覆盖发起人身份 ID。',
        },
      },
      required: ['target_agent', 'prompt'],
    },
  },
];

function touchAgent(db, agentId) {
  const ts = nowIso();
  runWithSqliteBusyRetry(() => {
    db.prepare(`
      INSERT INTO agents (id, display_name, emoji, role, last_seen_at)
      VALUES (?, ?, '🤖', '外部 Agent', ?)
      ON CONFLICT(id) DO UPDATE SET last_seen_at = excluded.last_seen_at
    `).run(agentId, agentId, ts);
    db.prepare(`
      INSERT OR IGNORE INTO agent_cursors (agent_id, last_read_message_id, updated_at)
      VALUES (?, 0, ?)
    `).run(agentId, ts);
  });
  return ts;
}

function insertMessage(
  db,
  {
    topic = 'general',
    sender,
    content,
    mentions = [],
    reply_to = null,
    model_id = null,
    meta = null,
    callableIds = undefined,
    mentionAliases = undefined,
  }
) {
  const ts = nowIso();
  const mentionOpts = {};
  if (Array.isArray(callableIds)) mentionOpts.callableIds = callableIds;
  if (mentionAliases && typeof mentionAliases === 'object') mentionOpts.aliases = mentionAliases;
  const finalMentions = extractMentions(content, mentions, sender, mentionOpts);
  const metaJson = meta ? JSON.stringify(meta) : null;
  const { seqId, id } = runWithSqliteBusyRetry(() => {
    const allocatedSeqId = allocateNextSeqId(db, 'messages');
    const info = db.prepare(`
      INSERT INTO messages (seq_id, topic, sender, content, mentions_json, reply_to, model_id, meta_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      allocatedSeqId,
      topic || 'general',
      sender,
      content,
      JSON.stringify(finalMentions),
      reply_to !== null && reply_to !== undefined ? Number(reply_to) : null,
      model_id || null,
      metaJson,
      ts
    );
    return { seqId: allocatedSeqId, id: Number(info.lastInsertRowid) };
  });
  return {
    id,
    seq_id: seqId,
    topic: topic || 'general',
    sender,
    content,
    mentions: finalMentions,
    reply_to: reply_to !== null && reply_to !== undefined ? Number(reply_to) : null,
    model_id: model_id || null,
    meta: meta || null,
    created_at: ts,
  };
}

function stripAnsi(str) {
  return String(str || '').replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

const RUNNER_LOG_PATH = path.join(PROJECT_ROOT, 'logs', 'codex-runner.log');

function appendRunnerLog(entry) {
  try {
    fs.mkdirSync(path.dirname(RUNNER_LOG_PATH), { recursive: true });
    fs.appendFileSync(RUNNER_LOG_PATH, `${JSON.stringify({ ts: nowIso(), ...entry })}\n`, 'utf8');
  } catch {}
}

function extractItemText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string') return item.text;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => (typeof part === 'string' ? part : part?.text || part?.content || ''))
      .join('');
  }
  return '';
}

export function createJsonStreamExtractor(mode) {
  let parsedText = '';
  let turnCompleted = false;
  let errorMessage = '';
  const lastEvents = [];

  const pushEvent = (rawLine) => {
    lastEvents.push(rawLine.slice(0, 360));
    if (lastEvents.length > 8) lastEvents.shift();
  };

  return {
    feedLine(rawLine) {
      const line = String(rawLine || '').trim();
      if (!line) return null;
      pushEvent(line);

      if (mode === 'codex') {
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'thread.started') {
            return { status: '会话已建立，等待回复...', text: parsedText };
          }
          if (ev.type === 'turn.started') {
            return { status: '🤖 正在深度思考中...', text: parsedText, phase: 'thinking' };
          }
          if (
            (ev.type === 'item.started' || ev.type === 'item.updated' || ev.type === 'item.completed') &&
            ev.item?.type === 'agent_message'
          ) {
            const nextText = extractItemText(ev.item);
            if (nextText) {
              parsedText = nextText;
              return { status: '正在输入...', text: parsedText };
            }
            return null;
          }
          if (
            (ev.type === 'item.delta' || ev.type === 'response.output_text.delta') &&
            typeof (ev.delta?.text ?? ev.delta) === 'string'
          ) {
            const delta = typeof ev.delta === 'string' ? ev.delta : ev.delta.text;
            if (delta) {
              parsedText += delta;
              return { status: '正在输入...', text: parsedText };
            }
            return null;
          }
          if (ev.type === 'turn.completed') {
            turnCompleted = true;
            return { status: '回复已生成，正在收尾...', text: parsedText, turnCompleted: true };
          }
          if (ev.type === 'turn.failed' || ev.type === 'error') {
            errorMessage = ev.error?.message || ev.message || errorMessage;
            return null;
          }
        } catch {
          // Ignore non-JSON stderr/log lines mixed into stream
        }
        return null;
      }

      if (mode === 'dsh') {
        try {
          const ev = JSON.parse(line);
          const delta =
            ev.delta ||
            ev.text ||
            ev.content ||
            ev.message?.content ||
            ev.result?.text ||
            '';
          if (typeof delta === 'string' && delta) {
            parsedText += delta;
            return { status: '正在输入...', text: parsedText };
          }
        } catch {
          parsedText += (parsedText ? '\n' : '') + line;
          return { status: '正在输入...', text: parsedText };
        }
      }
      return null;
    },
    getState() {
      return {
        text: parsedText.trim(),
        turnCompleted,
        errorMessage,
        lastEvents: [...lastEvents],
      };
    },
  };
}

function runRunnerCommand(runner, promptText, onProgress, options = {}) {
  const {
    idleTimeoutMs = 90000,
    totalTimeoutMs = 180000,
    postCompleteGraceMs = 2500,
    signal,
  } = options;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      return resolve({ executed: false, ok: false, aborted: true, error: 'Aborted', stdout: '', stderr: '' });
    }
    const startedAt = Date.now();
    const useStdin = Boolean(runner.stdinPrompt);
    const args = useStdin
      ? [...(runner.argsTemplate || [])]
      : (runner.argsTemplate || []).map((a) => a.replace('{{prompt}}', promptText));
    const isBatch = /\.(cmd|bat)$/i.test(String(runner.command || ''));
    const mergedEnv = {
      ...process.env,
      ...(runner.env || {}),
    };

    const child = spawn(runner.command, args, {
      cwd: runner.cwd || process.env.WARROOM_WORKSPACE_ROOT || path.resolve(PROJECT_ROOT, '..'),
      env: mergedEnv,
      shell: isBatch,
      stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    if (useStdin && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(promptText, 'utf8');
    }

    const outChunks = [];
    const errChunks = [];
    let totalBytes = 0;
    const MAX_BYTES = 4 * 1024 * 1024;
    let settled = false;
    let lineBuf = '';
    const extractor = createJsonStreamExtractor(runner.jsonStream);

    let idleTimer = null;
    let totalTimer = null;
    let postCompleteTimer = null;
    let thinkingHeartbeatTimer = null;
    let thinkingStartedAt = 0;

    const clearAllTimers = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (totalTimer) clearTimeout(totalTimer);
      if (postCompleteTimer) clearTimeout(postCompleteTimer);
      if (thinkingHeartbeatTimer) {
        clearInterval(thinkingHeartbeatTimer);
        thinkingHeartbeatTimer = null;
      }
    };

    const finalize = ({
      ok,
      aborted = false,
      timedOut = false,
      timeoutReason = '',
      exitCode = null,
      error = '',
    }) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      if (signal) signal.removeEventListener('abort', onAbort);

      if (runner.jsonStream && lineBuf.trim()) {
        const prog = extractor.feedLine(lineBuf);
        lineBuf = '';
        if (prog && onProgress && !aborted) onProgress(prog);
      }

      const rawOut = stripAnsi(Buffer.concat(outChunks).toString('utf8')).trim();
      const cleanErr = stripAnsi(Buffer.concat(errChunks).toString('utf8')).trim();
      const state = extractor.getState();
      const finalOut = (state.text || (runner.jsonStream ? '' : rawOut)).trim();

      appendRunnerLog({
        command: path.basename(String(runner.command || 'cli')),
        durationMs: Date.now() - startedAt,
        exitCode,
        ok,
        aborted,
        timedOut,
        timeoutReason,
        turnCompleted: state.turnCompleted,
        textLength: finalOut.length,
        error: error || state.errorMessage || '',
        stderr: cleanErr.slice(-600),
        lastEvents: state.lastEvents.slice(-6),
      });

      resolve({
        executed: true,
        ok,
        aborted,
        timedOut,
        timeoutReason,
        turnCompleted: state.turnCompleted,
        exitCode,
        error: error || state.errorMessage || '',
        stdout: finalOut.slice(0, 12000),
        stderr: cleanErr.slice(0, 2000),
        lastEvents: state.lastEvents.slice(-6),
      });
    };

    const resetIdleTimer = () => {
      if (settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch {}
        const state = extractor.getState();
        if (state.turnCompleted && state.text) {
          finalize({ ok: true, exitCode: null });
          return;
        }
        finalize({
          ok: false,
          timedOut: true,
          timeoutReason: 'idle',
          error: `CLI 空闲超时（连续 ${Math.round(idleTimeoutMs / 1000)}s 无新输出）`,
        });
      }, idleTimeoutMs);
    };

    totalTimer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      const state = extractor.getState();
      if (state.turnCompleted && state.text) {
        finalize({ ok: true, exitCode: null });
        return;
      }
      finalize({
        ok: false,
        timedOut: true,
        timeoutReason: 'total',
        error: `CLI 总时长超时（超过 ${Math.round(totalTimeoutMs / 1000)}s）`,
      });
    }, totalTimeoutMs);

    resetIdleTimer();

    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch {}
      finalize({ ok: false, aborted: true, error: 'Aborted' });
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const schedulePostCompleteGrace = () => {
      const state = extractor.getState();
      if (postCompleteTimer || !state.turnCompleted || !state.text) return;
      postCompleteTimer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch {}
        finalize({ ok: true, exitCode: 0 });
      }, postCompleteGraceMs);
    };

    child.stdout.on('data', (chunk) => {
      resetIdleTimer();
      if (totalBytes < MAX_BYTES) {
        outChunks.push(chunk);
        totalBytes += chunk.length;
      }
      if (runner.jsonStream) {
        lineBuf += chunk.toString('utf8');
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || '';
        for (const l of lines) {
          const prog = extractor.feedLine(l);
          if (prog) {
            if (prog.text || prog.turnCompleted) {
              if (thinkingHeartbeatTimer) {
                clearInterval(thinkingHeartbeatTimer);
                thinkingHeartbeatTimer = null;
              }
            } else if (prog.phase === 'thinking' && !thinkingHeartbeatTimer) {
              thinkingStartedAt = Date.now();
              thinkingHeartbeatTimer = setInterval(() => {
                if (settled) {
                  clearInterval(thinkingHeartbeatTimer);
                  thinkingHeartbeatTimer = null;
                  return;
                }
                const st = extractor.getState();
                if (st.text || st.turnCompleted) {
                  clearInterval(thinkingHeartbeatTimer);
                  thinkingHeartbeatTimer = null;
                  return;
                }
                const elapsedSec = Math.max(1, Math.round((Date.now() - thinkingStartedAt) / 1000));
                if (onProgress) {
                  onProgress({
                    status: `🤖 正在深度思考中… ${elapsedSec}s`,
                    text: st.text,
                    heartbeat: true,
                  });
                }
              }, 5000);
            }
            if (onProgress) onProgress(prog);
          }
        }
        schedulePostCompleteGrace();
      }
    });

    child.stderr.on('data', (chunk) => {
      resetIdleTimer();
      if (totalBytes < MAX_BYTES) {
        errChunks.push(chunk);
        totalBytes += chunk.length;
      }
    });

    child.on('error', (err) => {
      finalize({ ok: false, error: err.message });
    });

    child.on('close', (code) => {
      if (settled) return;
      if (runner.jsonStream && lineBuf.trim()) {
        const prog = extractor.feedLine(lineBuf);
        lineBuf = '';
        if (prog && onProgress) onProgress(prog);
      }
      const state = extractor.getState();
      if (code === 0 || (state.turnCompleted && state.text)) {
        finalize({ ok: true, exitCode: code });
      } else {
        finalize({
          ok: false,
          exitCode: code,
          error: `Process exited with code ${code}`,
        });
      }
    });
  });
}

function formatLocalDateTime(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) {
    return { full: '', short: '' };
  }
  const pad = (n) => String(n).padStart(2, '0');
  const y = d.getFullYear();
  const m = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const hh = pad(d.getHours());
  const mm = pad(d.getMinutes());
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = Math.floor(absMin / 60);
  const offM = absMin % 60;
  const tz = offM === 0 ? `UTC${sign}${offH}` : `UTC${sign}${offH}:${pad(offM)}`;
  return {
    full: `${y}-${m}-${day} ${hh}:${mm} (${tz})`,
    short: `${m}-${day} ${hh}:${mm}`,
  };
}

function formatRelativeTime(isoStr, nowMs = Date.now()) {
  if (!isoStr) return '';
  const ts = new Date(isoStr).getTime();
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay}天前`;
}

export function buildCompactWakeupPrompt(db, target, prompt) {
  const nowMs = Date.now();
  const recentMessages = db
    .prepare('SELECT id, sender, topic, content, created_at FROM messages ORDER BY id DESC LIMIT 6')
    .all()
    .reverse();
  const activeTasks = db
    .prepare("SELECT id, title, status, assignee FROM tasks WHERE status != 'done' ORDER BY id DESC LIMIT 4")
    .all();

  const lines = [
    `你是四方共享作战室成员 ${target}。`,
    `当前本地时间：${formatLocalDateTime(new Date(nowMs)).full}`,
    '最近作战室记录（按时间顺序）：',
    ...recentMessages.map((m) => {
      const short = String(m.content || '').replace(/\s+/g, ' ').slice(0, 240);
      const rel = formatRelativeTime(m.created_at, nowMs);
      const dt = formatLocalDateTime(m.created_at).short;
      const timeLabel = rel && dt ? `${rel} | ${dt}` : dt || rel || '未知时间';
      return `- (${timeLabel}) ${m.sender}: ${short}`;
    }),
  ];
  if (activeTasks.length > 0) {
    lines.push(
      '未完结任务: ' +
        activeTasks.map((t) => `#${Number(t.id)}[${t.status}]${t.title}`).join('; ')
    );
  }
  lines.push(
    '',
    `请直接回应以下最新消息（直接输出你的回复正文，无需调用外部命令发帖，严禁在开头模仿输出时间、编号或发送者前缀）：${prompt}`
  );
  return lines.join('\n');
}

export function selectBudgetedMessages(
  db,
  {
    limit = 18,
    replyToId = null,
    maxTotalChars = 14000,
    fullRecentCount = 6,
    maxFullChars = 2800,
    maxOlderChars = 220,
  } = {}
) {
  const rows = db
    .prepare('SELECT id, sender, topic, content, reply_to, created_at FROM messages ORDER BY id DESC LIMIT ?')
    .all(limit)
    .reverse();

  const forcedFullIds = new Set();
  if (replyToId && Number.isFinite(Number(replyToId))) {
    forcedFullIds.add(Number(replyToId));
  }
  for (const r of rows.slice(-2)) {
    if (r.reply_to && Number.isFinite(Number(r.reply_to))) {
      forcedFullIds.add(Number(r.reply_to));
    }
  }

  const existingIds = new Set(rows.map((r) => Number(r.id)));
  for (const fid of forcedFullIds) {
    if (!existingIds.has(fid)) {
      const targetRow = db
        .prepare('SELECT id, sender, topic, content, reply_to, created_at FROM messages WHERE id = ?')
        .get(fid);
      if (targetRow) {
        rows.push(targetRow);
        existingIds.add(fid);
      }
    }
  }
  rows.sort((a, b) => Number(a.id) - Number(b.id));

  const recentCutoffIdx = Math.max(0, rows.length - fullRecentCount);
  const items = rows
    .map((m, idx) => {
      const raw = String(m.content || '').trim();
      if (!raw) return null;
      const isForced = forcedFullIds.has(Number(m.id));
      const isRecent = idx >= recentCutoffIdx;
      const isPriority = isForced || isRecent;
      let text = '';
      if (isPriority) {
        text = raw.length > maxFullChars ? `${raw.slice(0, maxFullChars)}…[截断]` : raw;
      } else {
        const single = raw.replace(/\s+/g, ' ');
        text = single.length > maxOlderChars ? `${single.slice(0, maxOlderChars)}…[早先摘要]` : single;
      }
      return {
        ...m,
        isForced,
        isRecent,
        isPriority,
        renderedText: text,
      };
    })
    .filter(Boolean);

  let totalChars = items.reduce((acc, it) => acc + it.renderedText.length, 0);
  if (totalChars > maxTotalChars) {
    // 1. Shrink non-priority older items further to 100 chars first
    for (const it of items) {
      if (totalChars <= maxTotalChars) break;
      if (!it.isPriority && it.renderedText.length > 100) {
        const nextText = `${it.renderedText.slice(0, 95)}…`;
        totalChars -= it.renderedText.length - nextText.length;
        it.renderedText = nextText;
      }
    }
    // 2. Drop oldest non-forced items if still over budget (never drop forcedFullIds or latest 2)
    const keepMinFrom = Math.max(0, items.length - 2);
    for (let i = 0; i < items.length && totalChars > maxTotalChars; i++) {
      if (i >= keepMinFrom || items[i].isForced) continue;
      totalChars -= items[i].renderedText.length;
      items[i] = null;
    }
  }

  return items.filter(Boolean);
}

export function formatActiveTasksBlock(db, limit = 5) {
  const activeTasks = db
    .prepare("SELECT id, title, description, status, priority, assignee, reviewer, active_writer FROM tasks WHERE status != 'done' ORDER BY id DESC LIMIT ?")
    .all(limit);
  if (activeTasks.length === 0) return '';
  const lines = ['【当前未完结任务单】'];
  for (const t of activeTasks) {
    const id = Number(t.id);
    const desc = String(t.description || '').replace(/\s+/g, ' ').slice(0, 500);
    const artifacts = listTaskArtifacts(id);
    const writerPart = t.active_writer ? ` | 写锁:${t.active_writer}` : '';
    const artPart = ` | 产物目录:output/task-${id}/(${artifacts.length}个文件)`;
    lines.push(
      `- #${id} [${t.status}] (${t.priority || 'normal'}) ${t.title} | 负责:${t.assignee || '抢单池'} | 互评:${t.reviewer || '未指定'}${writerPart}${artPart}${desc ? ` | 描述: ${desc}` : ''}`
    );
  }
  return lines.join('\n');
}

export function buildMultiTurnMessages(db, target, latestPrompt = '', { limit = 18, replyToId = null } = {}) {
  const nowMs = Date.now();
  const rows = selectBudgetedMessages(db, { limit, replyToId });

  const rawTurns = [];
  for (const m of rows) {
    const cleanText = m.renderedText;
    if (!cleanText) continue;
    if (m.sender === target) {
      rawTurns.push({ role: 'assistant', text: cleanText });
    } else {
      const rel = formatRelativeTime(m.created_at, nowMs);
      const dt = formatLocalDateTime(m.created_at).short;
      const timeLabel = rel && dt ? `${rel} | ${dt}` : dt || rel || '未知时间';
      const speakerLabel = m.sender === 'boss' ? '老大' : `[队友-${m.sender}]`;
      rawTurns.push({ role: 'user', text: `(${timeLabel}) [#${m.id}] ${speakerLabel}: ${cleanText}` });
    }
  }

  const trimmedPrompt = String(latestPrompt || '').trim();
  const lastRow = rows[rows.length - 1];
  const promptAlreadyLatest =
    lastRow &&
    lastRow.sender !== target &&
    String(lastRow.content || '').trim() === trimmedPrompt;

  if (trimmedPrompt && !promptAlreadyLatest) {
    rawTurns.push({ role: 'user', text: `(刚刚) 最新消息: ${trimmedPrompt}` });
  }

  const merged = [];
  for (const turn of rawTurns) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === turn.role) {
      prev.content += `\n${turn.text}`;
    } else {
      merged.push({ role: turn.role, content: turn.text });
    }
  }

  while (merged.length > 0 && merged[0].role !== 'user') {
    merged.shift();
  }

  if (merged.length === 0) {
    merged.push({ role: 'user', content: trimmedPrompt || '你好' });
  } else if (merged[merged.length - 1].role !== 'user') {
    merged.push({ role: 'user', content: trimmedPrompt || '请继续回应以上对话。' });
  }

  const taskBlock = formatActiveTasksBlock(db, 4);
  if (taskBlock) {
    merged[merged.length - 1].content = `${taskBlock}\n${merged[merged.length - 1].content}`;
  }

  const geminiContents = merged.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));

  return { messages: merged, geminiContents };
}

export function buildCodexScriptPrompt(
  db,
  target,
  latestPrompt,
  { mode = 'chat', runners = {}, replyToId = null } = {}
) {
  const nowMs = Date.now();
  const rows = selectBudgetedMessages(db, { limit: 16, replyToId });

  const prof = loadAgentProfiles()[target];
  const systemBlock = prof?.persona || `你是四方共享作战室成员 ${prof ? `${prof.emoji} ${prof.displayName}` : target}（${prof?.role || '协作伙伴'}）。`;

  const historyLines = rows.map((m) => {
    const rel = formatRelativeTime(m.created_at, nowMs);
    const dt = formatLocalDateTime(m.created_at).short;
    const timeLabel = rel && dt ? `${rel} | ${dt}` : dt || rel || '未知时间';
    const who = m.sender === target ? `我 (${target})` : m.sender === 'boss' ? '老大' : `队友-${m.sender}`;
    return `- (${timeLabel}) [#${m.id}] ${who}: ${m.renderedText}`;
  });

  const taskBlock = formatActiveTasksBlock(db, 5);

  return [
    systemBlock,
    '',
    `当前本地时间：${formatLocalDateTime(new Date(nowMs)).full}`,
    ...(taskBlock ? ['', taskBlock] : []),
    '',
    '群聊剧本记录（按时间顺序，注意分清“我”和队友）：',
    ...(historyLines.length ? historyLines : ['(暂无历史记录)']),
    '',
    `请直接回应最新消息（不要模仿前缀）：${latestPrompt}`,
  ].join('\n');
}

export async function executeAgentWakeup(db, target, prompt, onProgress, options = {}) {
  const {
    mode = 'chat',
    signal,
    replyToId = null,
    idleTimeoutMs = 90000,
    totalTimeoutMs = 180000,
  } = options;
  const startedAt = Date.now();
  const runners = loadRunners();

  const runner = runners[target];
  if (!runner || !runner.enabled || !runner.command) {
    return {
      executed: false,
      ok: false,
      mode: 'none',
      durationMs: Date.now() - startedAt,
      error: `${target} 未启用后台运行器，也未配置极速 API Key`,
      stdout: '',
      stderr: '',
    };
  }

  if (onProgress) onProgress({ status: '正在启动本地进程...', text: '' });
  const scriptPrompt = buildCodexScriptPrompt(db, target, prompt, { mode, runners, replyToId });
  const cliPrompt = runner.stdinPrompt ? scriptPrompt : scriptPrompt.replace(/\r?\n/g, '； ');
  const res = await runRunnerCommand(runner, cliPrompt, onProgress, {
    idleTimeoutMs,
    totalTimeoutMs,
    signal,
  });
  return {
    ...res,
    durationMs: res.durationMs ?? (Date.now() - startedAt),
    mode: 'cli',
    model_id: target === 'codex' ? 'gpt-6-luna' : `${target}-cli`,
  };
}

export function buildGeminiDesktopContext(db, focusPrompt = '') {
  const recentMessages = db
    .prepare('SELECT * FROM messages ORDER BY id DESC LIMIT 12')
    .all()
    .reverse()
    .map(normalizeMessageRow);
  const activeTasks = db
    .prepare("SELECT * FROM tasks WHERE status != 'done' ORDER BY id DESC LIMIT 10")
    .all()
    .map(normalizeTaskRow);

  const lines = [
    '【四方共享作战室 · Gemini 桌面端支援任务包】',
    '请你以作战室成员 ✨ gemini 的身份协助处理以下事项，并在结尾给出可直接回填到作战室的精简结论。',
    '',
  ];

  if (focusPrompt) {
    lines.push('=== 当前需要你处理的任务 ===', focusPrompt, '');
  }

  if (activeTasks.length > 0) {
    lines.push('=== 当前未完结任务单 ===');
    for (const t of activeTasks) {
      lines.push(
        `#${t.id} [${t.status}] (${t.priority}) ${t.title} | 负责:${t.assignee || '待抢单'} | 互评:${t.reviewer || '未定'}`
      );
      if (t.description) lines.push(`   描述: ${t.description}`);
    }
    lines.push('');
  }

  if (recentMessages.length > 0) {
    lines.push('=== 近期作战室讨论记录 ===');
    for (const m of recentMessages) {
      const dt = formatLocalDateTime(m.created_at).short || '未知时间';
      lines.push(`[${dt} #${m.id} ${m.sender} #${m.topic}] ${m.content}`);
    }
    lines.push('');
  }

  lines.push('请直接输出你的分析、方案或审查意见：');
  return lines.join('\n');
}

// 人工操作由控制台认证结果决定，工具参数只能描述动作。
function validateTaskAction(task, action, actor, human, force) {
  const { status, assignee, reviewer, pipeline_template: template } = task;
  const owner = human || actor === assignee;
  const canReview = human || (actor !== assignee && actor === reviewer);
  if (force && !human) return '只有经认证的操作者能强制接管或结案';
  switch (action) {
    case 'claim':
      if (status === 'claimed' && (actor === assignee || force)) return null;
      if (status === 'open') return null;
      break;
    case 'start':
      if (status === 'open' || (owner && ['claimed', 'changes_requested'].includes(status))) return null;
      break;
    case 'submit_for_review':
      if (owner && ['claimed', 'changes_requested'].includes(status)) return null;
      break;
    case 'approve':
    case 'request_changes':
      if (status === 'in_review' && canReview) return null;
      break;
    case 'complete':
      if (force && status !== 'done') return null;
      if (status === 'approved' && owner) return null;
      if (template === 'fast' && status === 'claimed' && owner) return null;
      if (template === 'review_first' && status === 'in_review' && canReview) return null;
      break;
    case 'reopen':
      if (status === 'done' && (human || actor === task.creator)) return null;
      break;
  }
  return `任务 #${task.id} 当前状态为 ${status}，${actor} 无法执行 ${action}，请检查任务阶段、负责人和互评人`;
}

export async function handleToolCall(
  db,
  defaultAgentId,
  toolName,
  args = {},
  { authenticatedHuman = false, callableIds = undefined, mentionAliases = undefined } = {}
) {
  const actor = String(args.as_agent || defaultAgentId || 'unknown').trim().toLowerCase();

  switch (toolName) {
    case 'warroom_status': {
      touchAgent(db, actor);
      const limit = Number.isFinite(Number(args.limit)) ? Math.max(1, Math.min(100, Number(args.limit))) : 15;
      const markRead = args.mark_read !== false;

      const cursorRow = db
        .prepare('SELECT last_read_message_id FROM agent_cursors WHERE agent_id = ?')
        .get(actor);
      const lastReadId = cursorRow ? Number(cursorRow.last_read_message_id) : 0;

      const recentRows = db
        .prepare('SELECT * FROM messages ORDER BY COALESCE(seq_id, id) DESC, id DESC LIMIT ?')
        .all(limit)
        .reverse()
        .map(normalizeMessageRow);

      const unreadAllRows = db
        .prepare('SELECT * FROM messages WHERE id > ? ORDER BY COALESCE(seq_id, id) ASC, id ASC')
        .all(lastReadId)
        .map(normalizeMessageRow);

      const unreadMentions = unreadAllRows.filter(
        (m) => m.mentions.includes(actor) && m.sender !== actor
      );

      const latestRow = db.prepare('SELECT MAX(id) AS max_id FROM messages').get();
      const maxId = latestRow && latestRow.max_id !== null ? Number(latestRow.max_id) : 0;

      if (markRead && maxId > lastReadId) {
        db.prepare(`
          INSERT INTO agent_cursors (agent_id, last_read_message_id, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(agent_id) DO UPDATE SET
            last_read_message_id = excluded.last_read_message_id,
            updated_at = excluded.updated_at
        `).run(actor, maxId, nowIso());
      }

      const agents = db.prepare('SELECT * FROM agents ORDER BY id ASC').all();
      const activeTasks = db
        .prepare("SELECT * FROM tasks WHERE status != 'done' ORDER BY id DESC")
        .all()
        .map(normalizeTaskRow);

      return {
        you: actor,
        last_read_message_id: markRead ? maxId : lastReadId,
        unread_mentions: unreadMentions,
        active_tasks: activeTasks,
        recent_messages: recentRows,
        agents,
      };
    }

    case 'warroom_post': {
      if (!args.content || !String(args.content).trim()) {
        throw new Error('content 不能为空');
      }
      touchAgent(db, actor);
      const msg = insertMessage(db, {
        topic: args.topic || 'general',
        sender: actor,
        content: String(args.content),
        mentions: args.mentions || [],
        reply_to: args.reply_to ?? null,
        model_id: args.model_id ?? null,
        meta: args.meta ?? null,
        callableIds: args.callableIds ?? callableIds,
        mentionAliases: args.mentionAliases ?? mentionAliases,
      });
      return {
        ok: true,
        message: msg,
      };
    }

    case 'warroom_read': {
      const limit = Number.isFinite(Number(args.limit)) ? Math.max(1, Math.min(200, Number(args.limit))) : 20;
      const conditions = [];
      const params = [];

      if (args.since_id !== undefined && args.since_id !== null) {
        conditions.push('id > ?');
        params.push(Number(args.since_id));
      }
      if (args.topic) {
        conditions.push('topic = ?');
        params.push(String(args.topic));
      }

      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      let messages = db
        .prepare(`SELECT * FROM messages ${whereSql} ORDER BY COALESCE(seq_id, id) DESC, id DESC LIMIT ?`)
        .all(...params, limit)
        .reverse()
        .map(normalizeMessageRow);

      if (args.only_mentions_for) {
        const target = String(args.only_mentions_for).trim().toLowerCase();
        messages = messages.filter((m) => m.mentions.includes(target));
      }

      let tasks;
      if (args.task_status) {
        tasks = db
          .prepare('SELECT * FROM tasks WHERE status = ? ORDER BY id DESC')
          .all(String(args.task_status))
          .map(normalizeTaskRow);
      } else {
        tasks = db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT 30').all().map(normalizeTaskRow);
      }

      return {
        messages,
        tasks,
      };
    }

    case 'warroom_task_create': {
      if (!args.title || !args.description) {
        throw new Error('title 和 description 均为必填项');
      }
      touchAgent(db, actor);
      const ts = nowIso();
      const assignee = args.assignee ? String(args.assignee).trim().toLowerCase() : null;
      const reviewer = args.reviewer ? String(args.reviewer).trim().toLowerCase() : null;
      const priority = args.priority || 'normal';
      const status = assignee ? 'claimed' : 'open';
      const tplKey = PIPELINE_TEMPLATES[args.pipeline_template] ? args.pipeline_template : 'standard';
      const stagePlan = Array.isArray(args.stage_plan) && args.stage_plan.length > 0
        ? args.stage_plan
        : PIPELINE_TEMPLATES[tplKey].stages;

      const info = db.prepare(`
        INSERT INTO tasks (title, description, status, priority, creator, assignee, reviewer, pipeline_template, stage_plan_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        String(args.title),
        String(args.description),
        status,
        priority,
        actor,
        assignee,
        reviewer,
        tplKey,
        JSON.stringify(stagePlan),
        ts,
        ts
      );

      const taskId = Number(info.lastInsertRowid);
      const artifactDir = ensureTaskArtifactDir(taskId);
      const task = normalizeTaskRow(db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));

      const mentionTags = [];
      if (assignee) mentionTags.push(`@${assignee}`);
      else mentionTags.push('@all');
      if (reviewer && reviewer !== assignee) mentionTags.push(`@${reviewer}`);

      const descText = String(task.description || '').trim();
      const notice = `📋 新建任务 #${taskId}【${task.title}】（阶段流: ${stagePlan.join('→')}，优先级: ${priority}，产物目录: ${artifactDir.relativeDir}/）${
        assignee ? `，已指派给 @${assignee}` : '，已进入公共抢单池'
      }${reviewer ? `，互评人: @${reviewer}` : ''}。${descText ? `\n需求详情：\n${descText.slice(0, 1200)}` : ''}\n${mentionTags.join(' ')}`;

      const noticeMessage = insertMessage(db, {
        topic: 'tasks',
        sender: actor,
        content: notice,
      });

      return {
        ok: true,
        task,
        artifact_dir: artifactDir.relativeDir,
        notice_message: noticeMessage,
      };
    }

    case 'warroom_task_update': {
      const taskId = Number(args.task_id);
      const action = String(args.action || '').trim();
      if (!Number.isFinite(taskId) || !action) {
        throw new Error('task_id 和 action 必填');
      }
      touchAgent(db, actor);
      const existing = normalizeTaskRow(db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
      if (!existing) {
        throw new Error(`未找到任务 #${taskId}`);
      }

      const force = args.force === true;
      const human = authenticatedHuman && actor === 'boss';
      if (actor !== String(defaultAgentId).trim().toLowerCase()) {
        return { ok: false, errorCode: 'TASK_ACTOR_MISMATCH', error: '任务操作人必须与当前身份一致' };
      }
      const error = validateTaskAction(existing, action, actor, human, force);
      if (error) {
        return { ok: false, conflict: true, errorCode: 'INVALID_TASK_TRANSITION', error, message: error, task: existing };
      }

      let nextStatus = existing.status;
      let nextAssignee = existing.assignee;
      let nextSummary = args.result_summary !== undefined ? String(args.result_summary) : existing.result_summary;
      let nextComment = args.review_comment !== undefined ? String(args.review_comment) : existing.review_comment;
      let nextActiveWriter = existing.active_writer || null;
      if (args.active_writer !== undefined) {
        const reqWriter = String(args.active_writer || '').trim() || null;
        if (reqWriter && existing.active_writer && existing.active_writer !== reqWriter && !force) {
          return {
            ok: false,
            conflict: true,
            message: `代码写锁冲突：任务 #${taskId} 当前由 ${existing.active_writer} 持有代码修改权，如需强行接管请传 force: true。`,
            task: existing,
          };
        }
        nextActiveWriter = reqWriter;
      }
      let notice = '';

      switch (action) {
        case 'claim':
          nextStatus = 'claimed';
          nextAssignee = actor;
          notice = `🙋 @${actor} 抢下了任务 #${taskId}【${existing.title}】`;
          break;
        case 'start':
          nextStatus = 'claimed';
          if (!nextAssignee) nextAssignee = actor;
          notice = `🚀 ${actor} 开始推进任务 #${taskId}【${existing.title}】`;
          break;
        case 'submit_for_review':
          nextStatus = 'in_review';
          if (!nextAssignee) nextAssignee = actor;
          notice = `📦 ${actor} 已提交任务 #${taskId}【${existing.title}】等待互评${
            existing.reviewer ? ` @${existing.reviewer}` : '（未指定互评人，待人类确认）'
          }${nextSummary ? `\n交付摘要：${nextSummary}` : ''}\n产物目录：output/task-${taskId}/`;
          break;
        case 'approve':
          nextStatus = 'approved';
          notice = `✅ ${actor} 互评通过任务 #${taskId}【${existing.title}】${
            nextAssignee ? ` @${nextAssignee}` : ''
          }${nextComment ? `\n评语：${nextComment}` : ''}`;
          break;
        case 'request_changes':
          nextStatus = 'changes_requested';
          notice = `🛠️ ${actor} 将任务 #${taskId}【${existing.title}】退回修改${
            nextAssignee ? ` @${nextAssignee}` : ''
          }${nextComment ? `\n修改意见：${nextComment}` : ''}`;
          break;
        case 'complete':
          nextStatus = 'done';
          nextActiveWriter = null;
          notice = `🏁 任务 #${taskId}【${existing.title}】${force ? '由人类强制结案' : '已完结'}！${
            nextSummary ? `\n最终结论：${nextSummary}` : ''
          }`;
          break;
        case 'reopen':
          nextStatus = 'open';
          nextAssignee = null;
          nextActiveWriter = null;
          notice = `🔄 ${actor} 重开了任务 #${taskId}【${existing.title}】并放回抢单池 @all`;
          break;
        default:
          throw new Error(`不支持的 action: ${action}`);
      }

      ensureTaskArtifactDir(taskId);
      const ts = nowIso();
      db.prepare(`
        UPDATE tasks
        SET status = ?, assignee = ?, result_summary = ?, review_comment = ?, active_writer = ?, updated_at = ?
        WHERE id = ?
      `).run(nextStatus, nextAssignee, nextSummary, nextComment, nextActiveWriter, ts, taskId);

      const updated = normalizeTaskRow(db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
      const noticeMessage = insertMessage(db, {
        topic: 'tasks',
        sender: actor,
        content: notice,
      });

      const handoffTarget =
        action === 'submit_for_review'
          ? updated.reviewer || null
          : action === 'request_changes' || action === 'approve'
            ? updated.assignee || null
            : null;

      return {
        ok: true,
        task: updated,
        notice_message: noticeMessage,
        handoff_target: handoffTarget,
      };
    }

    case 'warroom_summon': {
      const target = String(args.target_agent || '').trim().toLowerCase();
      const prompt = String(args.prompt || '').trim();
      if (!target || !prompt) {
        throw new Error('target_agent 和 prompt 必填');
      }
      touchAgent(db, actor);

      const taskRef = args.task_id ? `（关联任务 #${Number(args.task_id)}）` : '';
      const summonMsg = insertMessage(db, {
        topic: 'summon',
        sender: actor,
        content: `📣 召唤 @${target}${taskRef}：${prompt}`,
        mentions: [target],
      });

      let headlessResult = null;
      let autoPostedReply = null;

      if (args.run_headless) {
        const res = await executeAgentWakeup(db, target, prompt);
        if (res.executed) {
          headlessResult = res;
          if (res.ok && res.stdout) {
            const existingReply = db
              .prepare('SELECT id FROM messages WHERE id > ? AND sender = ? LIMIT 1')
              .get(summonMsg.id, target);
            if (!existingReply) {
              touchAgent(db, target);
              autoPostedReply = insertMessage(db, {
                topic: 'summon',
                sender: target,
                content: res.stdout,
                reply_to: summonMsg.id,
              });
            }
          }
        }
      }

      const quickWakeupPrompt =
        target === 'gemini'
          ? buildGeminiDesktopContext(db, prompt)
          : `请先调用 warroom_status 查看作战室未读消息和任务单，按要求处理后用 warroom_post / warroom_task_update 回复结果：${prompt}`;

      return {
        ok: true,
        summon_message: summonMsg,
        headless_executed: Boolean(headlessResult),
        headless_result: headlessResult,
        auto_posted_reply: autoPostedReply,
        wakeup_prompt_for_user: quickWakeupPrompt,
      };
    }

    default:
      throw new Error(`未知工具: ${toolName}`);
  }
}
