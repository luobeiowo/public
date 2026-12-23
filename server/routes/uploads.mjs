import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { preprocessUploadedFile } from '../core/attachment-context.mjs';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

const MIME_EXT_FALLBACK = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'text/plain': '.txt',
  'application/pdf': '.pdf',
};

function detectAvatarImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: '.png', mimeType: 'image/png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mimeType: 'image/jpeg' };
  }
  const head6 = buf.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') {
    return { ext: '.gif', mimeType: 'image/gif' };
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: '.webp', mimeType: 'image/webp' };
  }
  return null;
}

const AVATAR_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export function createUploadsRoutes(ctx) {
  const {
    sendJson,
    readJsonBody,
    db,
    outputDir,
    avatarsDir,
    auditLogger,
    attachmentResolver,
    authenticateHumanControl,
    broadcastState,
  } = ctx;

  return async function handleUploadsRoute(req, res, url) {
    if (req.method === 'POST' && url.pathname === '/api/avatar/upload') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const body = await readJsonBody(req, 4 * 1024 * 1024);
      let rawB64 = String(body.dataBase64 || '').trim();
      const dataUrlMatch = /^data:([^;,]+)?;base64,([\s\S]+)$/i.exec(rawB64);
      if (dataUrlMatch) rawB64 = dataUrlMatch[2];
      if (!rawB64 || !/^[A-Za-z0-9+/=\s]+$/.test(rawB64)) {
        sendJson(res, 400, { ok: false, errorCode: 'INVALID_UPLOAD_DATA', error: '头像文件内容不能为空或格式无效' });
        return true;
      }
      const buf = Buffer.from(rawB64.replace(/\s+/g, ''), 'base64');
      if (buf.length === 0) {
        sendJson(res, 400, { ok: false, errorCode: 'EMPTY_UPLOAD', error: '头像文件为空' });
        return true;
      }
      if (buf.length > MAX_AVATAR_BYTES) {
        sendJson(res, 413, { ok: false, errorCode: 'AVATAR_TOO_LARGE', error: '头像图片不能超过 2MB' });
        return true;
      }
      const detected = detectAvatarImage(buf);
      if (!detected) {
        sendJson(res, 400, {
          ok: false,
          errorCode: 'UNSUPPORTED_AVATAR_TYPE',
          error: '仅支持 PNG、JPG、WebP、GIF 静态或动图头像（已拦截非标准图片格式）',
        });
        return true;
      }

      fs.mkdirSync(avatarsDir, { recursive: true });
      const realAvatarsDir = fs.realpathSync(avatarsDir);
      const targetSlug =
        String(body.targetId || 'avatar')
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 24) || 'avatar';
      const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
      const storedName = `av-${targetSlug}-${hash}${detected.ext}`;
      const destPath = path.resolve(realAvatarsDir, storedName);
      const prefix = realAvatarsDir.endsWith(path.sep) ? realAvatarsDir : realAvatarsDir + path.sep;
      if (!destPath.startsWith(prefix)) {
        sendJson(res, 403, { ok: false, errorCode: 'PATH_TRAVERSAL_BLOCKED', error: '非法头像落盘路径' });
        return true;
      }
      fs.writeFileSync(destPath, buf);
      auditLogger.record({
        eventType: 'human_avatar_upload',
        actorType: 'human',
        actorId: humanAuth.actorId || 'boss',
        action: `/api/avatars/${storedName}`,
        details: { targetId: targetSlug, sizeBytes: buf.length, mimeType: detected.mimeType },
      });
      sendJson(res, 200, {
        ok: true,
        avatarUrl: `/api/avatars/${storedName}`,
        mimeType: detected.mimeType,
        sizeBytes: buf.length,
      });
      return true;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/api/avatars/')) {
      const filename = url.pathname.slice('/api/avatars/'.length);
      if (!/^[a-z0-9_-]{4,80}\.(png|jpe?g|webp|gif)$/i.test(filename)) {
        sendJson(res, 400, { ok: false, errorCode: 'INVALID_AVATAR_NAME', error: '无效的头像文件名' });
        return true;
      }
      if (!fs.existsSync(avatarsDir)) {
        sendJson(res, 404, { ok: false, errorCode: 'AVATAR_NOT_FOUND', error: '头像不存在' });
        return true;
      }
      const realAvatarsDir = fs.realpathSync(avatarsDir);
      const candidate = path.resolve(realAvatarsDir, filename);
      if (!fs.existsSync(candidate)) {
        sendJson(res, 404, { ok: false, errorCode: 'AVATAR_NOT_FOUND', error: '头像不存在' });
        return true;
      }
      const realFile = fs.realpathSync(candidate);
      const prefix = realAvatarsDir.endsWith(path.sep) ? realAvatarsDir : realAvatarsDir + path.sep;
      if (!realFile.startsWith(prefix)) {
        sendJson(res, 403, { ok: false, errorCode: 'PATH_TRAVERSAL_BLOCKED', error: '头像路径越界' });
        return true;
      }
      const ext = path.extname(realFile).toLowerCase();
      res.writeHead(200, {
        'Content-Type': AVATAR_MIME_BY_EXT[ext] || 'application/octet-stream',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      if (req.method === 'HEAD') {
        res.end();
        return true;
      }
      fs.createReadStream(realFile).pipe(res);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/upload') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const body = await readJsonBody(req, 16 * 1024 * 1024);
      const rawFilename = path.basename(String(body.filename || 'file').replace(/\0/g, '').trim()) || 'file';
      let rawB64 = String(body.dataBase64 || '').trim();
      const dataUrlMatch = /^data:([^;,]+)?;base64,([\s\S]+)$/i.exec(rawB64);
      const mimeType = String(body.mimeType || (dataUrlMatch?.[1] || '') || 'application/octet-stream').trim().slice(0, 100);
      const extMatch = /\.[a-zA-Z0-9]{1,12}$/.exec(rawFilename);
      const safeExt = extMatch ? extMatch[0].toLowerCase() : (MIME_EXT_FALLBACK[mimeType.toLowerCase()] || '');
      let safeOriginalName = rawFilename.replace(/[\r\n<>:"/\\|?*]+/g, '_').slice(0, 120) || 'file';
      if (!extMatch && safeExt && !/\.[a-zA-Z0-9]{1,12}$/.test(safeOriginalName)) {
        safeOriginalName = `${safeOriginalName.slice(0, 120 - safeExt.length)}${safeExt}`;
      }
      if (dataUrlMatch) rawB64 = dataUrlMatch[2];
      if (!rawB64 || !/^[A-Za-z0-9+/=\s]+$/.test(rawB64)) {
        sendJson(res, 400, { ok: false, errorCode: 'INVALID_UPLOAD_DATA', error: '上传文件内容不能为空或格式无效' });
        return true;
      }
      const buf = Buffer.from(rawB64.replace(/\s+/g, ''), 'base64');
      if (buf.length === 0) {
        sendJson(res, 400, { ok: false, errorCode: 'EMPTY_UPLOAD', error: '上传文件为空' });
        return true;
      }
      if (buf.length > MAX_UPLOAD_BYTES) {
        sendJson(res, 413, { ok: false, errorCode: 'FILE_TOO_LARGE', error: '上传文件超过 10MB 限制' });
        return true;
      }

      let validTaskId = null;
      if (body.taskId !== undefined && body.taskId !== null && String(body.taskId).trim() !== '') {
        const parsedTaskId = Number(body.taskId);
        if (!Number.isInteger(parsedTaskId) || parsedTaskId <= 0) {
          sendJson(res, 400, { ok: false, errorCode: 'INVALID_TASK_ID', error: '无效的 taskId' });
          return true;
        }
        const taskRow = db.prepare('SELECT id FROM tasks WHERE id = ?').get(parsedTaskId);
        if (!taskRow) {
          sendJson(res, 404, { ok: false, errorCode: 'TASK_NOT_FOUND', error: `任务 #${parsedTaskId} 不存在` });
          return true;
        }
        validTaskId = parsedTaskId;
      }

      fs.mkdirSync(outputDir, { recursive: true });
      const realOutputBase = fs.realpathSync(outputDir);
      const subDir = validTaskId ? path.join(realOutputBase, `task-${validTaskId}`) : path.join(realOutputBase, 'uploads');
      fs.mkdirSync(subDir, { recursive: true });
      const realSubDir = fs.realpathSync(subDir);
      const outputPrefix = realOutputBase.endsWith(path.sep) ? realOutputBase : realOutputBase + path.sep;
      if (!realSubDir.startsWith(outputPrefix)) {
        sendJson(res, 403, { ok: false, errorCode: 'PATH_TRAVERSAL_BLOCKED', error: '上传目标目录超出白名单范围' });
        return true;
      }

      const uploadId = crypto.randomBytes(8).toString('hex');
      const storedName = `upload-${uploadId}${safeExt}`;
      const destPath = path.resolve(realSubDir, storedName);
      if (!destPath.startsWith(realSubDir + path.sep)) {
        sendJson(res, 403, { ok: false, errorCode: 'PATH_TRAVERSAL_BLOCKED', error: '非法落盘路径' });
        return true;
      }

      fs.writeFileSync(destPath, buf);
      const relativeBaseDir = validTaskId ? `output/task-${validTaskId}` : 'output/uploads';
      const relativePath = `${relativeBaseDir}/${storedName}`;
      const preprocessed = preprocessUploadedFile({
        buf,
        ext: safeExt,
        mimeType,
        outputDir,
        subDirPath: realSubDir,
        relativeBaseDir,
        uploadId,
      });
      const createdAt = new Date().toISOString();
      db.prepare(
        `INSERT INTO uploads (
          id, original_name, stored_name, relative_path, mime_type, size_bytes, task_id, uploaded_by, created_at,
          version, revoked_at, revoked_by, revoke_reason, content_kind, extracted_text_path, extract_status, extract_note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, ?, ?, ?, ?)`
      ).run(
        uploadId,
        safeOriginalName,
        storedName,
        relativePath,
        mimeType,
        buf.length,
        validTaskId,
        humanAuth.actorId || 'boss',
        createdAt,
        preprocessed.contentKind,
        preprocessed.extractedTextPath,
        preprocessed.extractStatus,
        preprocessed.extractNote
      );

      auditLogger.record({
        eventType: 'human_file_upload',
        actorType: 'human',
        actorId: humanAuth.actorId || 'boss',
        taskId: validTaskId,
        action: relativePath,
        details: {
          uploadId,
          sizeBytes: buf.length,
          contentKind: preprocessed.contentKind,
          extractStatus: preprocessed.extractStatus,
        },
      });
      broadcastState();
      sendJson(res, 200, {
        ok: true,
        id: uploadId,
        originalName: safeOriginalName,
        storedName,
        relativePath,
        mimeType,
        sizeBytes: buf.length,
        taskId: validTaskId,
        version: 1,
        contentKind: preprocessed.contentKind,
        extractStatus: preprocessed.extractStatus,
        extractNote: preprocessed.extractNote,
        url: `/api/upload/file?id=${uploadId}`,
        chunkUrl: `/api/upload/chunk?id=${uploadId}`,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/upload/revoke') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const body = await readJsonBody(req);
      const uploadId = String(body.id || '').trim().toLowerCase();
      if (!/^[a-f0-9]{16}$/.test(uploadId)) {
        sendJson(res, 400, { ok: false, errorCode: 'INVALID_UPLOAD_ID', error: '无效的文件 ID' });
        return true;
      }
      const row = db.prepare('SELECT * FROM uploads WHERE id = ?').get(uploadId);
      if (!row) {
        sendJson(res, 404, { ok: false, errorCode: 'UPLOAD_NOT_FOUND', error: '文件不存在' });
        return true;
      }
      const mode = body.mode === 'unbind' ? 'unbind' : 'revoke';
      const reason = String(body.reason || (mode === 'unbind' ? '移出任务并取消共享' : '人类取消共享')).trim().slice(0, 200);
      const revokedAt = new Date().toISOString();
      const revokedBy = humanAuth.actorId || 'boss';
      const prevTaskId = row.task_id ?? null;
      const nextTaskId = mode === 'unbind' ? null : prevTaskId;

      db.prepare('UPDATE uploads SET revoked_at = ?, revoked_by = ?, revoke_reason = ?, task_id = ? WHERE id = ?').run(
        revokedAt,
        revokedBy,
        reason,
        nextTaskId,
        uploadId
      );
      if (prevTaskId) {
        attachmentResolver.clearTaskDeliveries(prevTaskId);
      }

      auditLogger.record({
        eventType: 'human_file_revoke',
        actorType: 'human',
        actorId: revokedBy,
        taskId: prevTaskId,
        action: `${mode}:${row.relative_path}`,
        details: { uploadId, reason, prevTaskId },
      });
      broadcastState();
      sendJson(res, 200, {
        ok: true,
        id: uploadId,
        mode,
        revokedAt,
        revokedBy,
        reason,
        prevTaskId,
        taskId: nextTaskId,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/upload/restore') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const body = await readJsonBody(req);
      const uploadId = String(body.id || '').trim().toLowerCase();
      if (!/^[a-f0-9]{16}$/.test(uploadId)) {
        sendJson(res, 400, { ok: false, errorCode: 'INVALID_UPLOAD_ID', error: '无效的文件 ID' });
        return true;
      }
      const row = db.prepare('SELECT * FROM uploads WHERE id = ?').get(uploadId);
      if (!row) {
        sendJson(res, 404, { ok: false, errorCode: 'UPLOAD_NOT_FOUND', error: '文件不存在' });
        return true;
      }
      let targetTaskId = row.task_id ?? null;
      if (body.taskId !== undefined && body.taskId !== null && String(body.taskId).trim() !== '') {
        const parsedTid = Number(body.taskId);
        if (!Number.isInteger(parsedTid) || parsedTid <= 0 || !db.prepare('SELECT id FROM tasks WHERE id = ?').get(parsedTid)) {
          sendJson(res, 400, { ok: false, errorCode: 'INVALID_TASK_ID', error: '无效的目标任务 ID' });
          return true;
        }
        targetTaskId = parsedTid;
      }
      const nextVersion = (Number(row.version) || 1) + 1;
      db.prepare('UPDATE uploads SET revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL, task_id = ?, version = ? WHERE id = ?').run(
        targetTaskId,
        nextVersion,
        uploadId
      );
      auditLogger.record({
        eventType: 'human_file_restore',
        actorType: 'human',
        actorId: humanAuth.actorId || 'boss',
        taskId: targetTaskId,
        action: row.relative_path,
        details: { uploadId, version: nextVersion },
      });
      broadcastState();
      sendJson(res, 200, { ok: true, id: uploadId, version: nextVersion, taskId: targetTaskId });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/upload/chunk') {
      const chunkRes = attachmentResolver.readUploadChunk({
        id: url.searchParams.get('id'),
        offset: url.searchParams.get('offset'),
        limit: url.searchParams.get('limit'),
        taskId: url.searchParams.get('taskId'),
      });
      sendJson(res, chunkRes.ok ? 200 : chunkRes.status || 400, chunkRes);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/upload/file') {
      const uploadId = String(url.searchParams.get('id') || '').trim().toLowerCase();
      if (!/^[a-f0-9]{16}$/.test(uploadId)) {
        sendJson(res, 400, { ok: false, errorCode: 'INVALID_UPLOAD_ID', error: '无效的文件 ID' });
        return true;
      }
      const row = db.prepare('SELECT * FROM uploads WHERE id = ?').get(uploadId);
      if (!row) {
        sendJson(res, 404, { ok: false, errorCode: 'UPLOAD_NOT_FOUND', error: '文件不存在' });
        return true;
      }
      if (row.revoked_at) {
        sendJson(res, 403, { ok: false, errorCode: 'UPLOAD_REVOKED', error: '附件已取消共享/解绑' });
        return true;
      }
      const scopeTask = url.searchParams.get('taskId');
      if (scopeTask !== null && String(scopeTask).trim() !== '' && Number(scopeTask) !== Number(row.task_id)) {
        sendJson(res, 403, { ok: false, errorCode: 'UPLOAD_SCOPE_MISMATCH', error: '文件归属任务不匹配' });
        return true;
      }
      const resolved = attachmentResolver.resolveOutputFile(row.relative_path);
      if (!resolved.ok) {
        const st = resolved.errorCode === 'FILE_MISSING' ? 404 : 403;
        sendJson(res, st, { ok: false, errorCode: resolved.errorCode, error: resolved.error });
        return true;
      }
      const realFile = resolved.realFile;
      const safePreviewTypes = new Set([
        'text/plain',
        'application/json',
        'image/png',
        'image/jpeg',
        'image/webp',
        'image/gif',
        'application/pdf',
      ]);
      const isSafePreview = safePreviewTypes.has(String(row.mime_type || '').toLowerCase());
      const contentType = isSafePreview ? row.mime_type : 'application/octet-stream';
      const dispType = isSafePreview ? 'inline' : 'attachment';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Disposition': `${dispType}; filename*=UTF-8''${encodeURIComponent(row.original_name)}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(realFile).pipe(res);
      return true;
    }

    return false;
  };
}
