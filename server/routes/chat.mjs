import fs from 'node:fs';
import path from 'node:path';
import { parseCommanderCommand } from '../core/command-parser.mjs';
import { normalizeMessageRow, normalizeTaskRow } from '../db.mjs';
import { buildFallbackSummaryMarkdown, summarizeWarroomSession } from '../services/session-summary.mjs';
import { handleToolCall } from '../tools.mjs';

function formatLocalStamp(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const pad = (n) => String(n).padStart(2, '0');
  if (Number.isNaN(d.getTime())) return { date: '未知', time: '??:??', file: 'unknown' };
  const y = d.getFullYear();
  const m = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const hh = pad(d.getHours());
  const mm = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return {
    date: `${y}-${m}-${day} ${hh}:${mm}`,
    time: `${hh}:${mm}`,
    file: `${y}${m}${day}_${hh}${mm}${ss}`,
  };
}

export function createChatRoutes(ctx) {
  const {
    sendJson,
    readJsonBody,
    db,
    orchestrator,
    configCenter,
    outputDir,
    authenticateHumanControl,
    executeHumanCommand,
    triggerBossOrchestration,
    broadcastEvent,
    broadcastLegacyState,
    getActiveContextId,
  } = ctx;

  return async function handleChatRoute(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/api/messages') {
      const topicParam = url.searchParams.get('topic');
      const topic = topicParam !== null && topicParam.trim() !== '' ? topicParam.trim() : null;
      const beforeRaw = url.searchParams.get('before_seq_id');
      const beforeSeqId = beforeRaw !== null && beforeRaw.trim() !== '' ? Number(beforeRaw) : null;
      const limitRaw = Number(url.searchParams.get('limit')?.trim() || 40);
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.floor(limitRaw))) : 40;

      const where = [];
      const params = [];
      if (topic !== null) {
        where.push('topic = ?');
        params.push(topic);
      }
      if (Number.isInteger(beforeSeqId) && beforeSeqId > 0) {
        where.push('COALESCE(seq_id, id) < ?');
        params.push(beforeSeqId);
      }
      const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const rows = db
        .prepare(
          `SELECT * FROM messages ${whereClause} ORDER BY COALESCE(seq_id, id) DESC, id DESC LIMIT ?`
        )
        .all(...params, limit + 1);
      const hasMore = rows.length > limit;
      const sliced = (hasMore ? rows.slice(0, limit) : rows).reverse().map(normalizeMessageRow);
      const oldestSeqId = sliced.length > 0 ? sliced[0].seq_id ?? sliced[0].id : null;
      sendJson(res, 200, {
        ok: true,
        contextId: typeof getActiveContextId === 'function' ? getActiveContextId() : null,
        topic,
        messages: sliced,
        hasMore,
        oldestSeqId,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/post') {
      const body = await readJsonBody(req);
      const sender = String(body.sender || 'boss').toLowerCase();
      const rawText = String(body.content || '').trim();
      if (!rawText) {
        sendJson(res, 400, { ok: false, error: '消息内容不能为空' });
        return true;
      }

      // Check slash command first
      if (rawText.startsWith('/')) {
        const humanAuth = authenticateHumanControl(req, url);
        const parsed = parseCommanderCommand(rawText, humanAuth);
        if (!parsed.ok) {
          sendJson(res, 403, { ok: false, errorCode: parsed.errorCode, error: parsed.error });
          return true;
        }
        const topic = String(body.topic || 'general').trim() || 'general';
        const cmdRes = await executeHumanCommand(parsed, { topic, taskId: body.taskId });
        sendJson(res, cmdRes.ok ? 200 : 400, { ...cmdRes, executedCommand: parsed.command });
        return true;
      }

      const modeMap = { group: 'autonomous', duty: 'mention', parallel: 'cross-review' };
      const chatMode =
        modeMap[body.chatMode] ||
        (['autonomous', 'mention', 'cross-review'].includes(body.chatMode) ? body.chatMode : 'autonomous');

      const topic = String(body.topic || 'general').trim() || 'general';
      const result = await handleToolCall(db, sender, 'warroom_post', {
        as_agent: sender,
        content: rawText,
        topic,
        reply_to: body.reply_to ?? null,
      });
      if (result?.ok && result?.message) {
        broadcastEvent('message:new', { message: result.message });
      }
      broadcastLegacyState();

      if (sender === 'boss') {
        if (topic === 'note:self') {
          sendJson(res, 200, { ...result, orchestrated: false, chatMode });
          return true;
        }
        const runPromise = triggerBossOrchestration({ rawText, chatMode, body: { ...body, topic } });
        if (body.wait === true) {
          const turn = await runPromise;
          const verdict = chatMode === 'cross-review' ? turn.reviewVerdict || 'failed' : null;
          sendJson(res, 200, {
            ...result,
            ...(verdict ? { verdict, ok: verdict === 'approved' } : {}),
            ...(verdict && verdict !== 'approved' ? { error: turn.notice?.message || '互审已取消' } : {}),
            orchestrated: true,
            chatMode,
            kernel: orchestrator.getRoomSnapshot(turn.budgetId),
            convergenceNotice: turn.notice,
          });
          return true;
        }
        void runPromise;
        sendJson(res, 200, { ...result, orchestrated: true, chatMode });
        return true;
      }

      sendJson(res, 200, { ...result, orchestrated: false, chatMode });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/export-summary') {
      const body = await readJsonBody(req);
      const topic = String(body.topic || '').trim();
      const filterByTopic = topic !== '' && topic !== 'all';
      const rows = (
        filterByTopic
          ? db
              .prepare('SELECT * FROM messages WHERE topic = ? ORDER BY COALESCE(seq_id, id) DESC, id DESC LIMIT 40')
              .all(topic)
          : db.prepare('SELECT * FROM messages ORDER BY COALESCE(seq_id, id) DESC, id DESC LIMIT 40').all()
      )
        .reverse()
        .map(normalizeMessageRow);
      const tasks = db.prepare("SELECT * FROM tasks WHERE status != 'done' ORDER BY id DESC LIMIT 10").all().map(normalizeTaskRow);
      const nowFmt = formatLocalStamp(new Date());
      let fallbackReason = null;
      const summaryMarkdown = await summarizeWarroomSession({
        messages: rows,
        tasks,
        topic: filterByTopic ? topic : 'all',
        timeRange: nowFmt.date,
        configCenter,
        onFallback: (reason) => {
          fallbackReason = reason;
        },
      });
      const usedFallback = !summaryMarkdown;
      const markdown =
        summaryMarkdown ||
        buildFallbackSummaryMarkdown({
          messages: rows,
          tasks,
          topic: filterByTopic ? topic : 'all',
          timeRange: nowFmt.date,
          reason: fallbackReason || '',
        });
      const filename = `会话整理_${nowFmt.file}.md`;
      fs.mkdirSync(outputDir, { recursive: true });
      fs.writeFileSync(path.join(outputDir, filename), markdown, 'utf8');
      sendJson(res, 200, {
        ok: true,
        filename,
        relativePath: `output/${filename}`,
        topic: filterByTopic ? topic : 'all',
        messageCount: rows.length,
        usedFallback,
        ...(usedFallback && fallbackReason ? { fallbackReason } : {}),
        markdown,
      });
      return true;
    }

    return false;
  };
}
