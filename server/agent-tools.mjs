import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = fs.realpathSync(path.resolve(__dirname, '..'));
const OUTPUT_DIR = path.join(PROJECT_ROOT, 'output');

const ALLOWED_READ_DIRS = new Set(['server', 'web', 'docs', 'output', 'scripts']);
const ALLOWED_ROOT_FILES = new Set(['README.md', 'package.json']);
const DENIED_PATH_REGEX =
  /(^|[\\/])(\.env(\.|$)|secrets\.local\.json$|remote-auth\.json$|.*\.(db|db-wal|db-shm|key|pem|pfx|p12)$|.*(credential|oauth|cookie).*)/i;

const MAX_READ_LINES = 200;
const MAX_READ_CHARS = 8000;
const MAX_DRAFT_CHARS = 40000;
const VALID_ACTORS = new Set(['hakimi', 'dafeiyu', 'gemini', 'codex', 'boss']);

/**
 * Ensure `output/task-<N>/` exists and return its path metadata.
 */
export function ensureTaskArtifactDir(taskId) {
  const id = Number(taskId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('无效的 taskId');
  }
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const dirPath = path.join(OUTPUT_DIR, `task-${id}`);
  fs.mkdirSync(dirPath, { recursive: true });
  return {
    taskId: id,
    dirPath,
    relativeDir: `output/task-${id}`,
  };
}

/**
 * List artifact files inside `output/task-<N>/` (with optional blind-review isolation).
 */
export function listTaskArtifacts(taskId, { blindFilter = null } = {}) {
  const id = Number(taskId);
  if (!Number.isInteger(id) || id <= 0) return [];
  const dirPath = path.join(OUTPUT_DIR, `task-${id}`);
  if (!fs.existsSync(dirPath)) return [];
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (blindFilter?.enabled) {
        const m = /^review-([^.]+)\.md$/i.exec(entry.name);
        if (m && m[1].toLowerCase() !== String(blindFilter.agentId || '').toLowerCase()) {
          continue;
        }
      }
      const fullPath = path.join(dirPath, entry.name);
      const stat = fs.statSync(fullPath);
      files.push({
        name: entry.name,
        relativePath: `output/task-${id}/${entry.name}`,
        size: stat.size,
        updatedAt: stat.mtime.toISOString(),
        mtimeMs: stat.mtimeMs,
      });
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return files.map(({ mtimeMs, ...rest }) => rest);
  } catch {
    return [];
  }
}

/**
 * Read a project file inside whitelist directories using fs.realpathSync() traversal checks.
 */
export function safeReadProjectFile(relPath, { startLine = 1, endLine = 200, blindFilter = null } = {}) {
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) {
    return { ok: false, error: '无效的文件路径' };
  }
  const raw = relPath.trim().replace(/\\/g, '/');
  if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
    return { ok: false, error: '只允许使用项目内相对路径' };
  }

  const candidate = path.resolve(PROJECT_ROOT, raw);
  let realPath;
  try {
    realPath = fs.realpathSync(candidate);
  } catch {
    return { ok: false, error: `文件不存在: ${raw}` };
  }

  const rootPrefix = PROJECT_ROOT.endsWith(path.sep) ? PROJECT_ROOT : PROJECT_ROOT + path.sep;
  if (!realPath.startsWith(rootPrefix)) {
    return { ok: false, error: '拒绝访问项目根目录之外的路径' };
  }

  const normalizedRel = path.relative(PROJECT_ROOT, realPath).replace(/\\/g, '/');
  const topSegment = normalizedRel.split('/')[0] || '';
  if (topSegment === 'data' || DENIED_PATH_REGEX.test(normalizedRel)) {
    return { ok: false, error: '拒绝访问敏感或受保护文件' };
  }

  if (!ALLOWED_READ_DIRS.has(topSegment) && !ALLOWED_ROOT_FILES.has(normalizedRel)) {
    return { ok: false, error: `路径不在只读白名单目录内: ${normalizedRel}` };
  }

  if (blindFilter?.enabled) {
    const revMatch = /(?:^|\/)review-([^/]+)\.md$/i.exec(normalizedRel);
    if (revMatch && revMatch[1].toLowerCase() !== String(blindFilter.agentId || '').toLowerCase()) {
      return { ok: false, error: '盲审隔离：禁止读取同轮其他审查员的评审文件' };
    }
  }

  let stat;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return { ok: false, error: '无法读取文件状态' };
  }
  if (!stat.isFile()) {
    return { ok: false, error: '目标不是普通文件' };
  }

  const rawText = fs.readFileSync(realPath, 'utf8');
  const lines = rawText.split(/\r?\n/);
  const totalLines = lines.length;
  const sLine = Math.max(1, Math.min(totalLines, Number(startLine) || 1));
  const reqEnd = Number(endLine) || sLine + MAX_READ_LINES - 1;
  const span = Math.min(MAX_READ_LINES, Math.max(1, reqEnd - sLine + 1));
  const eLine = Math.min(totalLines, sLine + span - 1);

  const numbered = [];
  let charCount = 0;
  let truncated = false;
  for (let i = sLine; i <= eLine; i++) {
    const lineStr = `${i}: ${lines[i - 1]}`;
    if (charCount + lineStr.length + 1 > MAX_READ_CHARS) {
      truncated = true;
      break;
    }
    numbered.push(lineStr);
    charCount += lineStr.length + 1;
  }
  if (eLine < totalLines && reqEnd > eLine) {
    truncated = true;
  }

  return {
    ok: true,
    path: normalizedRel,
    startLine: sLine,
    endLine: sLine + numbered.length - 1,
    totalLines,
    truncated,
    content: numbered.join('\n'),
  };
}

/**
 * Write a markdown/text draft exclusively inside `output/task-<N>/` with per-agent filename isolation.
 */
export function safeWriteTaskDraft(taskId, agentId, filename, content) {
  const id = Number(taskId);
  if (!Number.isInteger(id) || id <= 0) {
    return { ok: false, error: '无效的 taskId' };
  }
  const actor = String(agentId || '').trim().toLowerCase();
  if (!VALID_ACTORS.has(actor)) {
    return { ok: false, error: `无效的成员身份: ${actor}` };
  }
  if (typeof content !== 'string' || !content.trim()) {
    return { ok: false, error: '草案内容不能为空' };
  }
  if (content.length > MAX_DRAFT_CHARS) {
    return { ok: false, error: `草案内容过长（上限 ${MAX_DRAFT_CHARS} 字符）` };
  }

  const { dirPath } = ensureTaskArtifactDir(id);
  const realOutputRoot = fs.realpathSync(OUTPUT_DIR);
  const realTaskDir = fs.realpathSync(dirPath);
  const outPrefix = realOutputRoot.endsWith(path.sep) ? realOutputRoot : realOutputRoot + path.sep;
  if (!realTaskDir.startsWith(outPrefix)) {
    return { ok: false, error: '任务产物目录校验失败' };
  }

  const baseRaw = path.basename(String(filename || 'draft.md').trim());
  const cleaned = baseRaw.replace(/[^a-zA-Z0-9_\u4e00-\u9fa5.-]/g, '_').replace(/^\.+/, '');
  const withExt = /\.(md|txt)$/i.test(cleaned) ? cleaned : `${cleaned || 'draft'}.md`;

  let safeName = withExt;
  const lower = withExt.toLowerCase();
  if (!lower.startsWith(`draft-${actor}`) && !lower.startsWith(`notes-${actor}`)) {
    safeName = lower === 'draft.md' || lower === 'draft.txt'
      ? `draft-${actor}${path.extname(withExt)}`
      : `draft-${actor}-${withExt}`;
  }

  const targetPath = path.join(realTaskDir, safeName);
  fs.writeFileSync(targetPath, content, 'utf8');
  return {
    ok: true,
    taskId: id,
    filename: safeName,
    relativePath: `output/task-${id}/${safeName}`,
    bytes: Buffer.byteLength(content, 'utf8'),
  };
}

export const OPENAI_AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_project_file',
      description:
        '只读查看作战室项目白名单目录（server/、web/、docs/、output/、scripts/）内的文本文件指定行范围，每次最多 200 行。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '项目内相对路径，如 server/db.mjs' },
          start_line: { type: 'integer', description: '起始行号（从 1 开始），默认 1' },
          end_line: { type: 'integer', description: '结束行号（含），默认 200' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_task_artifacts',
      description: '列出指定任务编号 output/task-<N>/ 目录下的所有草案和产物文件。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'integer', description: '任务编号，如 2' },
        },
        required: ['task_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_task_draft',
      description:
        '将方案初稿、分析笔记写入任务专属目录 output/task-<N>/draft-<你的ID>.md（仅限 Markdown/文本草案，不可修改源码）。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'integer', description: '任务编号，如 2' },
          filename: { type: 'string', description: '文件名，如 draft.md 或 plan.md（系统会自动带上你的成员前缀防覆盖）' },
          content: { type: 'string', description: '完整的 Markdown 或文本内容' },
        },
        required: ['task_id', 'content'],
      },
    },
  },
];

export const GEMINI_AGENT_TOOLS = [
  {
    functionDeclarations: OPENAI_AGENT_TOOLS.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      parameters: {
        type: 'OBJECT',
        properties: Object.fromEntries(
          Object.entries(t.function.parameters.properties).map(([k, v]) => [
            k,
            { type: String(v.type).toUpperCase(), description: v.description },
          ])
        ),
        required: t.function.parameters.required,
      },
    })),
  },
];

/**
 * Execute one safe sandboxed tool call on behalf of an API agent.
 */
export function executeSafeAgentTool(toolName, rawArgs, { agentId, blindFilter = null } = {}) {
  let args = rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      return { ok: false, error: '工具参数 JSON 解析失败' };
    }
  }
  args = args && typeof args === 'object' ? args : {};

  switch (toolName) {
    case 'read_project_file':
      return safeReadProjectFile(args.path, {
        startLine: args.start_line ?? args.startLine ?? 1,
        endLine: args.end_line ?? args.endLine ?? 200,
        blindFilter,
      });
    case 'list_task_artifacts':
      return {
        ok: true,
        taskId: Number(args.task_id ?? args.taskId),
        files: listTaskArtifacts(args.task_id ?? args.taskId, { blindFilter }),
      };
    case 'write_task_draft':
      return safeWriteTaskDraft(
        args.task_id ?? args.taskId,
        agentId,
        args.filename || 'draft.md',
        args.content || ''
      );
    default:
      return { ok: false, error: `未知或禁止的工具: ${toolName}` };
  }
}
