import { postJsonHttps } from '../adapters/deepseek-adapter.mjs';
import { buildProxyConfig, defaultConfigCenter } from '../config/index.mjs';

function extractCompletionText(res) {
  if (!res || typeof res !== 'object') {
    return { ok: false, reason: 'EMPTY_RESPONSE' };
  }
  if (res.statusCode !== undefined && (res.statusCode < 200 || res.statusCode >= 300)) {
    return { ok: false, reason: `HTTP_${res.statusCode}` };
  }
  const payload = res.json && typeof res.json === 'object' ? res.json : res;
  const txt = String(payload?.choices?.[0]?.message?.content || '').trim();
  if (!txt) {
    return { ok: false, reason: 'EMPTY_CONTENT' };
  }
  return { ok: true, text: txt };
}

/**
 * Build a readable raw-transcript Markdown fallback when AI summarization is unavailable.
 */
export function buildFallbackSummaryMarkdown({
  messages = [],
  tasks = [],
  topic = '',
  timeRange = '',
  reason = '',
} = {}) {
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '??:??';
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const ordered = [...(messages || [])].sort(
    (a, b) => (Number(a.seq_id ?? a.id ?? 0) || 0) - (Number(b.seq_id ?? b.id ?? 0) || 0)
  );
  const participants = Array.from(new Set(ordered.map((m) => m.sender).filter(Boolean)));
  const lines = [
    `# 人机工作室会话整理（${timeRange || '当前会话'}）`,
    '',
    `> ⚠️ AI 自动摘要当前未生效${reason ? `（原因：${reason}）` : ''}，已自动降级导出完整原始对话记录。`,
    '',
    '## 1. 会话概览',
    `- **频道**：${topic || '全部频道'}`,
    `- **消息条数**：${ordered.length} 条`,
    `- **参与成员**：${participants.length > 0 ? participants.join('、') : '无'}`,
    '',
    '## 2. 原始对话记录',
  ];

  if (ordered.length === 0) {
    lines.push('（当前频道暂无消息记录）');
  } else {
    for (const m of ordered) {
      const modelTag = m.model_id ? ` \`${m.model_id}\`` : '';
      const cleanBody = String(m.content || '').replace(/\r?\n+/g, ' ').trim().slice(0, 2000);
      lines.push(`- **${fmtTime(m.created_at)} ${m.sender || 'unknown'}**${modelTag}: ${cleanBody}`);
    }
  }

  lines.push('', '## 3. 当前未完结任务');
  if (Array.isArray(tasks) && tasks.length > 0) {
    for (const t of tasks) {
      lines.push(`- **#${t.id} [${t.status}]** ${t.title}`);
    }
  } else {
    lines.push('暂无明确待办');
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Summarize recent warroom messages and open tasks into clean Markdown.
 */
export async function summarizeWarroomSession({
  messages = [],
  tasks = [],
  topic = '',
  timeRange = '',
  configCenter = defaultConfigCenter,
  requestFn = postJsonHttps,
  onFallback = null,
} = {}) {
  const s = configCenter.loadSecrets();
  const proxyConfig = buildProxyConfig(s);
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '??:??';
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const orderedMessages = [...(messages || [])].sort(
    (a, b) => (Number(a.seq_id ?? a.id ?? 0) || 0) - (Number(b.seq_id ?? b.id ?? 0) || 0)
  );
  const transcript = orderedMessages
    .map((m) => {
      const modelTag = m.model_id ? ` (${m.model_id})` : '';
      const short = String(m.content || '').replace(/\s+/g, ' ').slice(0, 350);
      const seqLabel = m.seq_id ?? m.id;
      return `[Seq#${seqLabel} ${fmtTime(m.created_at)} ${m.sender}${modelTag}] ${short}`;
    })
    .join('\n');

  const taskLines =
    tasks.length > 0 ? tasks.map((t) => `#${t.id} [${t.status}] ${t.title}`).join('；') : '无';

  const systemPrompt = [
    '你是人机工作室的会话记录整理助手。请把下面的群聊记录整理成一份干净、简短、易读的 Markdown 文档。',
    '输出结构要求：',
    `# 人机工作室会话整理（${timeRange || '当前会话'}）`,
    '## 1. 会话概览（1~2 句话说明本轮主要聊了什么、谁参与了）',
    '## 2. 简短对话记录（按时间顺序逐条精简为 1~2 句核心大白话，格式如：`- **HH:mm 发言人** \`model_id\`: 精简内容`，去掉冗余客套与感叹词，忠实原意，严禁编造或添油加醋）',
    '## 3. 结论与待办（如有明确结论或未完结任务则列 1~3 条，没有则写“暂无明确待办”）',
    '直接输出纯 Markdown 正文，不要在最外层套 ```markdown 代码块。',
  ].join('\n');

  const userPrompt = `频道：${topic || '全部频道'}\n当前未完结任务：${taskLines}\n\n原始对话记录（共 ${messages.length} 条）：\n${transcript}`;

  let lastError = null;

  if (s.deepseekApiKey) {
    try {
      const res = await requestFn(
        'https://api.deepseek.com/chat/completions',
        {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${s.deepseekApiKey}`,
        },
        {
          model: s.deepseekModel || 'deepseek-chat',
          temperature: 0.2,
          max_tokens: 2048,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        },
        { proxyConfig, timeoutMs: 30000 }
      );
      const parsed = extractCompletionText(res);
      if (parsed.ok) return parsed.text;
      lastError = parsed.reason;
    } catch (err) {
      lastError = err?.message || String(err);
    }
  }

  if (s.openaiApiKey) {
    try {
      const baseUrl = String(s.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const res = await requestFn(
        `${baseUrl}/chat/completions`,
        {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${s.openaiApiKey}`,
        },
        {
          model: s.openaiModel || 'gpt-4.1-mini',
          temperature: 0.2,
          max_tokens: 2048,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        },
        { proxyConfig, timeoutMs: 30000 }
      );
      const parsed = extractCompletionText(res);
      if (parsed.ok) return parsed.text;
      lastError = parsed.reason;
    } catch (err) {
      lastError = err?.message || String(err);
    }
  }

  if (typeof onFallback === 'function') {
    onFallback(!s.deepseekApiKey && !s.openaiApiKey ? 'NO_API_KEY' : lastError || 'SUMMARY_FAILED');
  }

  return null;
}
