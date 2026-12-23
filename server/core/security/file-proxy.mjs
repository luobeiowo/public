import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeTextAtomicSync } from '../io-lock.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_WORKSPACE_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_SNAPSHOT_ROOT = path.join(DEFAULT_WORKSPACE_ROOT, 'memory', 'snapshots');

const REDLINE_PATH_RE =
  /(^|[\\/])(\.env(\.|$)|\.ssh([\\/]|$)|\.aws([\\/]|$)|\.git([\\/]|$)|node_modules([\\/]|$)|dist([\\/]|$)|build([\\/]|$)|logs([\\/]|$)|memory[\\/]private([\\/]|$)|secrets[^\\/]*\.json$|remote-auth\.json$|tunnel-config\.json$|escape-hatch\.json(\.tmp\..+)?$|roster\.json(\.tmp\..+)?$|custom-agents\.json$|permissions\.json(\.tmp\..+)?$|auth\.json$|.*\.(db|db-wal|db-shm|key|pem|pfx|p12)$)/i;

const SKIP_TREE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'logs',
  '.next',
  '.turbo',
  'coverage',
]);

export const MAX_READ_LINES = 400;
export const MAX_READ_CHARS = 24000;
const MAX_LIST_ENTRIES = 200;
const MAX_WRITE_CHARS = 100000;

/**
 * Build consistent FileProxy capability instructions for push/API adapters holding L1 or L2+ proxy grants.
 */
export function buildFileProxyPromptHint(grant) {
  const grantLevel = String(grant?.level || 'L0').toUpperCase();
  const isFileProxy = (grant?.execution_mode || grant?.executionMode) === 'file_proxy';
  if (!isFileProxy || (grantLevel !== 'L1' && grantLevel !== 'L2' && grantLevel !== 'L3')) {
    return '';
  }
  const allowDirs = Array.isArray(grant?.allowed_paths) ? grant.allowed_paths.join(', ') : '';
  if (grantLevel === 'L1') {
    return `当前已获服务端 FileProxy L1 只读代理权限（允许目录: ${allowDirs || '见授权'}）：你本人无法直接读取工作区磁盘，但可在尾部 <room_meta> JSON 的 "file_ops" 数组中提交 [{"op":"list","path":"相对目录"}] 或 [{"op":"read","path":"相对路径","start_line":1,"end_line":120}]。提交只读操作后，宿主机将校验白名单并立即把真实磁盘内容回喂给你在同一轮作答（L1 禁止 write/edit）。`;
  }
  return `当前已获服务端 FileProxy ${grantLevel} 代理读写权限（允许目录: ${allowDirs || '见授权'}）：你本人仍处于受限会话，但可在尾部 <room_meta> JSON 的 "file_ops" 数组中提交只读探查（{"op":"list","path":"相对目录"}、{"op":"read","path":"相对路径"}）及受控改动（{"op":"write","path":"相对路径","content":"全文"}、{"op":"edit","path":"相对路径","target":"原文","replacement":"新文"}）。提交 list/read 后宿主机将立即读盘并回喂给你继续作答，write/edit 由宿主机校验白名单并自动留快照后代为落盘。`;
}

function isPathInside(target, base) {
  const isWin = process.platform === 'win32';
  const t = isWin ? target.toLowerCase() : target;
  const b = isWin ? base.toLowerCase() : base;
  const prefix = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
  return t === b || t.startsWith(prefix);
}

function hasSymlinkOrJunctionInChain(targetPath, stopRoot) {
  let current = targetPath;
  while (true) {
    if (fs.existsSync(current)) {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) return true;
    }
    if (isPathInside(stopRoot, current) && current.length <= stopRoot.length) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function writeFileAtomic(filePath, content) {
  return writeTextAtomicSync(filePath, content);
}

/**
 * Controlled file proxy enforcing L1/L2 grants, realpath boundary checks, junction rejection, and snapshots.
 */
export function createFileProxy({
  workspaceRoot = DEFAULT_WORKSPACE_ROOT,
  getWorkspaceRoot = null,
  warroomRoot = DEFAULT_WORKSPACE_ROOT,
  grantManager,
  snapshotRoot = DEFAULT_SNAPSHOT_ROOT,
  auditLogger = null,
  approvalGate = null,
} = {}) {
  let currentWorkspaceRoot = workspaceRoot;
  const resolveActiveWorkspaceRoot = () => {
    const raw = typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : currentWorkspaceRoot;
    return fs.realpathSync(raw || DEFAULT_WORKSPACE_ROOT);
  };
  const setWorkspaceRoot = (nextRoot) => {
    if (!nextRoot || !fs.existsSync(nextRoot)) {
      throw new Error(`工作区目录不存在: ${nextRoot}`);
    }
    currentWorkspaceRoot = fs.realpathSync(nextRoot);
    return currentWorkspaceRoot;
  };
  const realWarroomRoot = fs.existsSync(warroomRoot) ? fs.realpathSync(warroomRoot) : path.resolve(warroomRoot);
  const warroomRedlineDirs = [
    path.join(realWarroomRoot, 'data'),
    path.join(realWarroomRoot, 'memory', 'private'),
    path.join(realWarroomRoot, 'logs'),
  ];
  const protectedSecurityCoreDir = path.join(realWarroomRoot, 'server', 'core', 'security');
  const protectedSecurityFiles = [
    path.join(realWarroomRoot, 'server', 'core', 'control-auth.mjs'),
    path.join(realWarroomRoot, 'server', 'core', 'command-parser.mjs'),
    path.join(realWarroomRoot, 'server', 'core', 'orchestrator.mjs'),
    path.join(realWarroomRoot, 'server', 'routes', 'auth.mjs'),
    path.join(realWarroomRoot, 'server', 'routes', 'escape-hatch.mjs'),
    path.join(realWarroomRoot, 'server', 'services', 'escape-hatch.mjs'),
    path.join(realWarroomRoot, 'server', 'services', 'roster-service.mjs'),
    path.join(realWarroomRoot, 'server', 'adapters', 'failover-adapter.mjs'),
    path.join(realWarroomRoot, 'server', 'web-bridge.mjs'),
    path.join(realWarroomRoot, 'config', 'permissions.json'),
  ];
  const isProtectedSecurityPath = (resolvedPath) =>
    isPathInside(resolvedPath, protectedSecurityCoreDir) ||
    protectedSecurityFiles.some((p) => isPathInside(resolvedPath, p));

  const isWarroomRedlinePath = (resolvedPath) =>
    warroomRedlineDirs.some((dir) => isPathInside(resolvedPath, dir));

  const resolveSafePath = (
    rawTargetPath,
    allowedPaths = [],
    { mustExist = true, isWrite = false, requireApproval = false, approvalId = null } = {}
  ) => {
    if (typeof rawTargetPath !== 'string' || !rawTargetPath.trim() || rawTargetPath.includes('\0')) {
      return { ok: false, errorCode: 'INVALID_PATH', error: '无效文件路径' };
    }
    const realWorkspaceRoot = resolveActiveWorkspaceRoot();
    const cleaned = rawTargetPath.trim();
    const candidate = path.isAbsolute(cleaned)
      ? path.resolve(cleaned)
      : path.resolve(realWorkspaceRoot, cleaned);

    const normalizedAllowedBases = (allowedPaths || []).map((allowed) =>
      fs.existsSync(allowed) ? fs.realpathSync(allowed) : path.resolve(allowed)
    );
    const inWorkspace = isPathInside(candidate, realWorkspaceRoot);
    const inExplicitAllowedBase = normalizedAllowedBases.some((base) => isPathInside(candidate, base));

    if (!inWorkspace && !inExplicitAllowedBase) {
      return { ok: false, errorCode: 'PATH_OUTSIDE_WORKSPACE', error: '拒绝访问工作区外的路径' };
    }

    const stopRoot = inWorkspace
      ? realWorkspaceRoot
      : normalizedAllowedBases.find((base) => isPathInside(candidate, base)) || realWorkspaceRoot;
    if (hasSymlinkOrJunctionInChain(candidate, stopRoot)) {
      return { ok: false, errorCode: 'SYMLINK_OR_JUNCTION_DENIED', error: '检测到符号链接或目录联接 (Junction)，已拦截逃逸' };
    }

    let resolvedPath = candidate;
    if (mustExist) {
      if (!fs.existsSync(candidate)) {
        return { ok: false, errorCode: 'FILE_NOT_FOUND', error: `文件不存在: ${cleaned}` };
      }
      resolvedPath = fs.realpathSync(candidate);
    } else {
      const parentDir = path.dirname(candidate);
      if (fs.existsSync(parentDir)) {
        const realParent = fs.realpathSync(parentDir);
        const parentInWorkspace = isPathInside(realParent, realWorkspaceRoot);
        const parentInAllowed = normalizedAllowedBases.some((base) => isPathInside(realParent, base));
        if (!parentInWorkspace && !parentInAllowed) {
          return { ok: false, errorCode: 'SYMLINK_OR_JUNCTION_DENIED', error: '父目录存在跨区逃逸' };
        }
        resolvedPath = path.join(realParent, path.basename(candidate));
      }
    }

    if (!isPathInside(resolvedPath, realWorkspaceRoot) && !normalizedAllowedBases.some((base) => isPathInside(resolvedPath, base))) {
      return { ok: false, errorCode: 'PATH_OUTSIDE_WORKSPACE', error: '规范化真实路径越界' };
    }

    const rel = isPathInside(resolvedPath, realWorkspaceRoot)
      ? path.relative(realWorkspaceRoot, resolvedPath).replace(/\\/g, '/')
      : resolvedPath.replace(/\\/g, '/');
    if (REDLINE_PATH_RE.test(rel) || REDLINE_PATH_RE.test(resolvedPath) || isWarroomRedlinePath(resolvedPath)) {
      return { ok: false, errorCode: 'REDLINE_PATH_BLOCKED', error: `触及全局路径红线黑名单: ${rel}` };
    }

    if (isWrite && isProtectedSecurityPath(resolvedPath)) {
      if (!requireApproval || !approvalId || !approvalGate) {
        return {
          ok: false,
          errorCode: 'PROTECTED_SECURITY_CORE_BLOCKED',
          error: `作战室安全内核受保护（${rel}），禁止 AI 通过 L2 自动修改，须人类显式二次审批`,
        };
      }
    }

    if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) {
      return { ok: false, errorCode: 'EMPTY_ALLOWLIST', error: '当前授权未配置路径白名单' };
    }

    const inAllowed = normalizedAllowedBases.some((realAllowed) => isPathInside(resolvedPath, realAllowed));
    if (!inAllowed) {
      return { ok: false, errorCode: 'PATH_NOT_IN_ALLOWLIST', error: `路径不在授权白名单内: ${rel}` };
    }

    return { ok: true, resolvedPath, relativePath: rel };
  };

  const listDir = ({ grantId, agentId, taskId = 'default', targetPath = '', limit = 80 } = {}) => {
    const auth = grantManager.validateGrant({ grantId, agentId, taskId, requiredLevel: 'L1' });
    if (!auth.ok) {
      auditLogger?.record({
        eventType: 'file_list_denied',
        actorType: 'agent',
        actorId: agentId,
        agentId,
        taskId,
        grantId,
        action: String(targetPath || ''),
        outcome: 'denied',
        details: { errorCode: auth.errorCode },
      });
      return auth;
    }

    const pathCheck = resolveSafePath(targetPath, auth.grant.allowed_paths, { mustExist: true });
    if (!pathCheck.ok) {
      auditLogger?.record({
        eventType: 'file_list_denied',
        actorType: 'agent',
        actorId: agentId,
        agentId,
        taskId,
        grantId,
        action: String(targetPath || ''),
        outcome: 'denied',
        details: { errorCode: pathCheck.errorCode },
      });
      return pathCheck;
    }

    const stat = fs.statSync(pathCheck.resolvedPath);
    if (!stat.isDirectory()) {
      return { ok: false, errorCode: 'NOT_A_DIRECTORY', error: '目标不是目录' };
    }

    const realWorkspaceRoot = resolveActiveWorkspaceRoot();
    const cap = Math.max(1, Math.min(MAX_LIST_ENTRIES, Number(limit) || 80));
    const rawEntries = fs.readdirSync(pathCheck.resolvedPath, { withFileTypes: true });
    const visible = [];
    for (const entry of rawEntries) {
      if (entry.isSymbolicLink()) continue;
      const fullChild = path.join(pathCheck.resolvedPath, entry.name);
      const relChild = isPathInside(fullChild, realWorkspaceRoot)
        ? path.relative(realWorkspaceRoot, fullChild).replace(/\\/g, '/')
        : fullChild.replace(/\\/g, '/');
      if (REDLINE_PATH_RE.test(relChild) || REDLINE_PATH_RE.test(fullChild) || isWarroomRedlinePath(fullChild)) continue;
      const kind = entry.isDirectory() ? 'dir' : 'file';
      let sizeBytes = null;
      if (kind === 'file') {
        try {
          sizeBytes = fs.statSync(fullChild).size;
        } catch {}
      }
      visible.push({ name: entry.name, kind, ...(sizeBytes !== null ? { sizeBytes } : {}) });
    }
    visible.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
    const entries = visible.slice(0, cap);

    auditLogger?.record({
      eventType: 'file_list',
      actorType: 'agent',
      actorId: agentId,
      agentId,
      taskId,
      grantId,
      action: pathCheck.relativePath || '.',
      outcome: 'ok',
      details: { count: entries.length, totalEntries: visible.length },
    });

    return {
      ok: true,
      path: pathCheck.relativePath || '.',
      entries,
      totalEntries: visible.length,
      truncated: visible.length > entries.length,
    };
  };

  const readFile = ({ grantId, agentId, taskId = 'default', targetPath, startLine = 1, endLine = 200 } = {}) => {
    const auth = grantManager.validateGrant({ grantId, agentId, taskId, requiredLevel: 'L1' });
    if (!auth.ok) {
      auditLogger?.record({
        eventType: 'file_read_denied',
        actorType: 'agent',
        actorId: agentId,
        agentId,
        taskId,
        grantId,
        action: String(targetPath || ''),
        outcome: 'denied',
        details: { errorCode: auth.errorCode },
      });
      return auth;
    }

    const pathCheck = resolveSafePath(targetPath, auth.grant.allowed_paths, { mustExist: true });
    if (!pathCheck.ok) {
      auditLogger?.record({
        eventType: 'file_read_denied',
        actorType: 'agent',
        actorId: agentId,
        agentId,
        taskId,
        grantId,
        action: String(targetPath || ''),
        outcome: 'denied',
        details: { errorCode: pathCheck.errorCode },
      });
      return pathCheck;
    }

    const stat = fs.statSync(pathCheck.resolvedPath);
    if (!stat.isFile()) {
      return { ok: false, errorCode: 'NOT_A_FILE', error: '目标不是普通文件' };
    }

    const lines = fs.readFileSync(pathCheck.resolvedPath, 'utf8').split(/\r?\n/);
    const totalLines = lines.length;
    const sLine = Math.max(1, Math.min(totalLines, Number(startLine) || 1));
    const reqEnd = Number(endLine) || sLine + MAX_READ_LINES - 1;
    const span = Math.min(MAX_READ_LINES, Math.max(1, reqEnd - sLine + 1));
    const eLine = Math.min(totalLines, sLine + span - 1);

    const outLines = [];
    let chars = 0;
    for (let i = sLine; i <= eLine; i++) {
      const lineStr = `${i}: ${lines[i - 1]}`;
      if (chars + lineStr.length + 1 > MAX_READ_CHARS) break;
      outLines.push(lineStr);
      chars += lineStr.length + 1;
    }

    const actualEndLine = sLine + outLines.length - 1;
    const truncated = actualEndLine < eLine;

    auditLogger?.record({
      eventType: 'file_read',
      actorType: 'agent',
      actorId: agentId,
      agentId,
      taskId,
      grantId,
      action: pathCheck.relativePath,
      outcome: 'ok',
      details: { startLine: sLine, endLine: actualEndLine },
    });

    return {
      ok: true,
      path: pathCheck.relativePath,
      startLine: sLine,
      endLine: actualEndLine,
      totalLines,
      truncated,
      content: outLines.join('\n'),
    };
  };

  const commitProxyWrite = ({
    grantId,
    agentId,
    taskId = 'default',
    pathCheck,
    content,
    approvalId = null,
    requireApproval = false,
    eventType = 'file_write',
    extraResult = {},
  }) => {
    if (typeof content !== 'string' || content.length > MAX_WRITE_CHARS) {
      return { ok: false, errorCode: 'INVALID_CONTENT', error: '写入内容必须为不超过 100000 字符的字符串' };
    }

    if (requireApproval && approvalGate) {
      const contentSha256 = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
      const apr = approvalGate.verifyAndConsumeApproval({
        approvalId,
        actionPayload: {
          grantId,
          agentId,
          actionType: 'file_write',
          targetPath: pathCheck.relativePath,
          contentSha256,
        },
      });
      if (!apr.ok) return apr;
    }

    const existed = fs.existsSync(pathCheck.resolvedPath);
    const previousContent = existed ? fs.readFileSync(pathCheck.resolvedPath, 'utf8') : null;
    const taskSnapDir = path.join(snapshotRoot, String(taskId || 'default'));
    fs.mkdirSync(taskSnapDir, { recursive: true });
    const snapshotId = `snap_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const snapshotRecord = {
      snapshot_id: snapshotId,
      task_id: String(taskId || 'default'),
      agent_id: agentId,
      relative_path: pathCheck.relativePath,
      resolved_path: pathCheck.resolvedPath,
      existed,
      previous_content: previousContent,
      created_at: new Date().toISOString(),
    };
    writeFileAtomic(path.join(taskSnapDir, `${snapshotId}.json`), `${JSON.stringify(snapshotRecord, null, 2)}\n`);

    writeFileAtomic(pathCheck.resolvedPath, content);
    auditLogger?.record({
      eventType,
      actorType: 'agent',
      actorId: agentId,
      agentId,
      taskId,
      grantId,
      action: pathCheck.relativePath,
      outcome: 'ok',
      details: { snapshotId, bytes: Buffer.byteLength(content, 'utf8'), existed, ...extraResult },
    });

    return {
      ok: true,
      path: pathCheck.relativePath,
      snapshotId,
      bytes: Buffer.byteLength(content, 'utf8'),
      ...extraResult,
    };
  };

  const writeFile = ({
    grantId,
    agentId,
    taskId = 'default',
    targetPath,
    content,
    approvalId = null,
    requireApproval = false,
  } = {}) => {
    const auth = grantManager.validateGrant({ grantId, agentId, taskId, requiredLevel: 'L2' });
    if (!auth.ok) {
      auditLogger?.record({
        eventType: 'file_write_denied',
        actorType: 'agent',
        actorId: agentId,
        agentId,
        taskId,
        grantId,
        action: String(targetPath || ''),
        outcome: 'denied',
        details: { errorCode: auth.errorCode },
      });
      return auth;
    }

    const pathCheck = resolveSafePath(targetPath, auth.grant.allowed_paths, {
      mustExist: false,
      isWrite: true,
      requireApproval,
      approvalId,
    });
    if (!pathCheck.ok) {
      auditLogger?.record({
        eventType: 'file_write_denied',
        actorType: 'agent',
        actorId: agentId,
        agentId,
        taskId,
        grantId,
        action: String(targetPath || ''),
        outcome: 'denied',
        details: { errorCode: pathCheck.errorCode },
      });
      return pathCheck;
    }

    return commitProxyWrite({
      grantId,
      agentId,
      taskId,
      pathCheck,
      content,
      approvalId,
      requireApproval,
      eventType: 'file_write',
    });
  };

  const editFile = ({
    grantId,
    agentId,
    taskId = 'default',
    targetPath,
    target,
    replacement,
    replaceAll = false,
    approvalId = null,
    requireApproval = false,
  } = {}) => {
    const auth = grantManager.validateGrant({ grantId, agentId, taskId, requiredLevel: 'L2' });
    if (!auth.ok) {
      auditLogger?.record({
        eventType: 'file_edit_denied',
        actorType: 'agent',
        actorId: agentId,
        agentId,
        taskId,
        grantId,
        action: String(targetPath || ''),
        outcome: 'denied',
        details: { errorCode: auth.errorCode },
      });
      return auth;
    }

    if (typeof target !== 'string' || !target || typeof replacement !== 'string') {
      return { ok: false, errorCode: 'INVALID_EDIT_PARAMS', error: 'target 必须为非空字符串且 replacement 必须为字符串' };
    }

    const pathCheck = resolveSafePath(targetPath, auth.grant.allowed_paths, {
      mustExist: true,
      isWrite: true,
      requireApproval,
      approvalId,
    });
    if (!pathCheck.ok) {
      auditLogger?.record({
        eventType: 'file_edit_denied',
        actorType: 'agent',
        actorId: agentId,
        agentId,
        taskId,
        grantId,
        action: String(targetPath || ''),
        outcome: 'denied',
        details: { errorCode: pathCheck.errorCode },
      });
      return pathCheck;
    }

    const existing = fs.readFileSync(pathCheck.resolvedPath, 'utf8');
    const occurrences = existing.split(target).length - 1;
    if (occurrences === 0) {
      return { ok: false, errorCode: 'TARGET_NOT_FOUND', error: `未在 ${pathCheck.relativePath} 找到匹配的目标文本块` };
    }
    if (!replaceAll && occurrences > 1) {
      return {
        ok: false,
        errorCode: 'AMBIGUOUS_TARGET',
        error: `在 ${pathCheck.relativePath} 找到 ${occurrences} 处匹配，请提供更精确上下文或设置 replace_all=true`,
      };
    }

    const updated = replaceAll ? existing.split(target).join(replacement) : existing.replace(target, replacement);
    return commitProxyWrite({
      grantId,
      agentId,
      taskId,
      pathCheck,
      content: updated,
      approvalId,
      requireApproval,
      eventType: 'file_edit',
      extraResult: { replacements: replaceAll ? occurrences : 1 },
    });
  };

  const rollbackTask = ({ taskId, actorType = 'agent', actorId = 'unknown' } = {}) => {
    if (actorType !== 'human' && actorType !== 'system') {
      return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '仅人类或系统可回滚任务文件快照' };
    }
    const taskSnapDir = path.join(snapshotRoot, String(taskId || 'default'));
    if (!fs.existsSync(taskSnapDir)) {
      return { ok: true, restored: [], deleted: [] };
    }
    const files = fs.readdirSync(taskSnapDir).filter((f) => f.endsWith('.json')).sort().reverse();
    const restored = [];
    const deleted = [];
    for (const file of files) {
      const snap = JSON.parse(fs.readFileSync(path.join(taskSnapDir, file), 'utf8'));
      if (snap.existed) {
        writeFileAtomic(snap.resolved_path, snap.previous_content ?? '');
        restored.push(snap.relative_path);
      } else if (fs.existsSync(snap.resolved_path)) {
        fs.unlinkSync(snap.resolved_path);
        deleted.push(snap.relative_path);
      }
    }
    auditLogger?.record({
      eventType: 'task_rollback',
      actorType,
      actorId,
      taskId,
      action: 'rollback_snapshots',
      outcome: 'ok',
      details: { restored, deleted },
    });
    return { ok: true, restored, deleted };
  };

  const listTopLevelDirs = () => {
    try {
      const root = resolveActiveWorkspaceRoot();
      return fs
        .readdirSync(root, { withFileTypes: true })
        .filter((d) => {
          if (!d.isDirectory() || d.isSymbolicLink()) return false;
          if (SKIP_TREE_DIRS.has(d.name.toLowerCase()) || d.name.startsWith('.')) return false;
          const full = path.join(root, d.name);
          if (isWarroomRedlinePath(full) || REDLINE_PATH_RE.test(d.name)) return false;
          return true;
        })
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  };

  const getWorkspaceTreeSummary = ({ maxDepth = 2, maxEntries = 60 } = {}) => {
    try {
      const root = resolveActiveWorkspaceRoot();
      const lines = [];
      const walk = (dir, depth, prefix) => {
        if (lines.length >= maxEntries || depth > maxDepth) return;
        let entries = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
        for (const entry of entries) {
          if (lines.length >= maxEntries) break;
          if (entry.isSymbolicLink()) continue;
          const lower = entry.name.toLowerCase();
          if (SKIP_TREE_DIRS.has(lower) || entry.name.startsWith('.env')) continue;
          if (entry.name.startsWith('.') && entry.name !== '.gitignore') continue;
          const full = path.join(dir, entry.name);
          if (isWarroomRedlinePath(full) || REDLINE_PATH_RE.test(full)) continue;
          const rel = path.relative(root, full).replace(/\\/g, '/');
          lines.push(`${prefix}${entry.isDirectory() ? `${rel}/` : rel}`);
          if (entry.isDirectory() && depth < maxDepth) {
            walk(full, depth + 1, prefix);
          }
        }
      };
      walk(root, 1, '- ');
      return lines.join('\n');
    } catch {
      return '';
    }
  };

  return {
    getWorkspaceRoot: resolveActiveWorkspaceRoot,
    setWorkspaceRoot,
    listTopLevelDirs,
    getWorkspaceTreeSummary,
    listDir,
    readFile,
    writeFile,
    editFile,
    rollbackTask,
  };
}
