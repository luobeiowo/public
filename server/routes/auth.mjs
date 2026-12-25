import path from 'node:path';
import { parseCommanderCommand } from '../core/command-parser.mjs';
import { handleToolCall } from '../tools.mjs';

const AUTH_PATHS = new Set([
  '/api/stop',
  '/api/chat/stop',
  '/api/circuit-breaker/reset',
  '/api/command',
  '/api/grant',
  '/api/revoke',
  '/api/approval/decide',
]);

export function createAuthRoutes(ctx) {
  const {
    sendJson,
    readJsonBody,
    db,
    registry,
    circuitBreaker,
    grantManager,
    approvalGate,
    chatHistory,
    workspaceRoot,
    getWorkspaceRoot,
    authenticateHumanControl,
    executeHumanCommand,
    triggerBossOrchestration,
    broadcastState,
    setLastEmergencyStop,
    setLastConvergenceNotice,
    getActiveTurnTaskId,
    setActiveTurnTaskId,
  } = ctx;

  return async function handleAuthRoute(req, res, url) {
    if (req.method !== 'POST' || !AUTH_PATHS.has(url.pathname)) return false;

    const humanAuth = authenticateHumanControl(req, url);
    if (!humanAuth.ok) {
      sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
      return true;
    }
    const body = await readJsonBody(req);

    if (url.pathname === '/api/stop' || url.pathname === '/api/chat/stop') {
      const resStop = await executeHumanCommand({ command: 'stop', actorId: humanAuth.actorId, args: {} });
      sendJson(res, 200, resStop);
      return true;
    }

    if (url.pathname === '/api/circuit-breaker/reset') {
      const resReset = circuitBreaker.resetAll({ actorType: 'human' });
      setLastEmergencyStop(null);
      setActiveTurnTaskId('default');
      setLastConvergenceNotice({
        reason: 'breaker_reset',
        message: '✅ 已解除急停并复位熔断计数，全员恢复正常响应。',
      });
      broadcastState();
      sendJson(res, resReset.ok ? 200 : 400, {
        ...resReset,
        circuitBreaker: circuitBreaker.getStatus(getActiveTurnTaskId()),
      });
      return true;
    }

    if (url.pathname === '/api/command') {
      const parsed = parseCommanderCommand(body.text || '', humanAuth);
      if (!parsed.isCommand || !parsed.ok) {
        sendJson(res, 400, {
          ok: false,
          errorCode: parsed.errorCode || 'INVALID_COMMAND',
          error: parsed.error || '非法的快捷指令',
        });
        return true;
      }
      const topic = String(body.topic || 'general').trim() || 'general';
      const cmdRes = await executeHumanCommand(parsed, { topic, taskId: body.taskId });
      sendJson(res, cmdRes.ok ? 200 : 400, cmdRes);
      return true;
    }

    if (url.pathname === '/api/grant') {
      const targetAgent = String(body.agentId || '').trim().toLowerCase();
      const reqLevel = String(body.level || 'L1').trim().toUpperCase();
      const executionMode = body.executionMode === 'file_proxy' ? 'file_proxy' : 'native';
      const targetAdapter = registry.get(targetAgent);
      if (targetAdapter && targetAdapter.osIsolationVerified === false && reqLevel !== 'L0' && executionMode !== 'file_proxy') {
        sendJson(res, 400, {
          ok: false,
          errorCode: 'SANDBOX_ISOLATION_UNVERIFIED',
          error: `${targetAgent} 在当前 Windows 环境下因安全红线锁定原生 L0（仅提案）；如需修改白名单文件请选择 executionMode="file_proxy" 授予 L2 代理票据，或原生授权给 🐱 哈基米`,
        });
        return true;
      }
      if (executionMode === 'file_proxy' && reqLevel === 'L3') {
        sendJson(res, 400, {
          ok: false,
          errorCode: 'FILE_PROXY_MAX_L2',
          error: 'FileProxy 代理模式最高支持 L2 受控文件读写，不支持 L3 本地命令执行',
        });
        return true;
      }

      let cleanTaskId = 'default';
      if (
        body.taskId !== undefined &&
        body.taskId !== null &&
        String(body.taskId).trim() !== '' &&
        String(body.taskId).trim() !== 'default'
      ) {
        const parsedTaskId = Number(body.taskId);
        if (!Number.isInteger(parsedTaskId) || parsedTaskId <= 0) {
          sendJson(res, 400, { ok: false, errorCode: 'INVALID_TASK_ID', error: '无效的 taskId' });
          return true;
        }
        const tRow = db.prepare('SELECT id, status FROM tasks WHERE id = ?').get(parsedTaskId);
        if (!tRow) {
          sendJson(res, 404, { ok: false, errorCode: 'TASK_NOT_FOUND', error: `任务 #${parsedTaskId} 不存在` });
          return true;
        }
        if (tRow.status === 'done') {
          sendJson(res, 400, {
            ok: false,
            errorCode: 'TASK_ALREADY_DONE',
            error: `任务 #${parsedTaskId} 已完结，无法颁发任务权限票据`,
          });
          return true;
        }
        cleanTaskId = String(parsedTaskId);
      }

      const activeWsRoot = typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : workspaceRoot;
      const allowedPaths =
        Array.isArray(body.allowedPaths) && body.allowedPaths.length > 0
          ? body.allowedPaths
          : [activeWsRoot];
      const ttlMs = Number(body.ttlMs) || 600000;
      const resGrant = grantManager.issueGrant({
        agentId: targetAgent,
        taskId: cleanTaskId,
        taskBound: body.taskBound !== undefined ? Boolean(body.taskBound) : cleanTaskId !== 'default',
        executionMode,
        level: reqLevel,
        allowedPaths,
        allowExternalPaths: Boolean(body.allowExternalPaths),
        singleUse: Boolean(body.singleUse),
        ttlMs,
        actorType: 'human',
        actorId: humanAuth.actorId,
      });

      if (resGrant.ok && body.notifyChat !== false) {
        const mins = Math.max(1, Math.round(ttlMs / 60000));
        const shortDirs = (resGrant.grant.allowed_paths || []).map((p) => path.basename(p) || p).join(', ');
        const taskTag = resGrant.grant.task_bound ? `，绑定任务: #${resGrant.grant.task_id}` : '';
        const modeTag = resGrant.grant.execution_mode === 'file_proxy' ? '，模式: FileProxy 受控补丁代理' : '';
        const grantNotice = `🔑 已向 @${targetAgent} 授予 ${resGrant.grant.level} 权限（有效期 ${mins} 分钟，允许目录: ${shortDirs || '默认'}${taskTag}${modeTag}）${
          body.autoWake === true && resGrant.grant.level !== 'L0' ? '，请开始执行任务。' : '。'
        }`;
        await handleToolCall(db, 'boss', 'warroom_post', {
          as_agent: 'boss',
          content: grantNotice,
          topic: 'general',
        });
        if (body.autoWake === true && resGrant.grant.level !== 'L0') {
          broadcastState();
          const runPromise = triggerBossOrchestration({
            rawText: grantNotice,
            chatMode: 'mention',
            targetAgent,
            body: { ...body, taskId: cleanTaskId },
          });
          if (body.wait === true) await runPromise;
          else void runPromise;
        } else {
          chatHistory.appendMessage({
            sender: 'boss',
            content: grantNotice,
            topic: 'general',
            mode: 'mention',
            intent: 'directive',
          });
        }
      }
      broadcastState();
      sendJson(res, resGrant.ok ? 200 : 400, resGrant);
      return true;
    }

    if (url.pathname === '/api/revoke') {
      const resRev =
        body.agentId === 'all' || !body.agentId
          ? await grantManager.revokeAll({
              reason: body.reason || 'console_revoke',
              actorType: 'human',
              actorId: humanAuth.actorId,
            })
          : await grantManager.revokeAgent({
              agentId: body.agentId,
              reason: body.reason || 'console_revoke',
              actorType: 'human',
              actorId: humanAuth.actorId,
            });
      if (body.notifyChat === true) {
        const who = body.agentId === 'all' || !body.agentId ? '全员' : `@${body.agentId}`;
        const revNotice = `🔒 已收回 ${who} 的授权，恢复 L0 纯文本提案模式。`;
        await handleToolCall(db, 'boss', 'warroom_post', {
          as_agent: 'boss',
          content: revNotice,
          topic: 'general',
        });
        chatHistory.appendMessage({
          sender: 'boss',
          content: revNotice,
          topic: 'general',
          mode: 'mention',
          intent: 'directive',
        });
      }
      broadcastState();
      sendJson(res, 200, resRev);
      return true;
    }

    if (url.pathname === '/api/approval/decide') {
      const resApr =
        body.decision === 'approve'
          ? approvalGate.approve({
              approvalId: body.approvalId,
              mode: body.mode || 'once',
              leaseMs: Number(body.leaseMs) || 60000,
              actorType: 'human',
              actorId: humanAuth.actorId,
            })
          : approvalGate.reject({
              approvalId: body.approvalId,
              reason: body.reason || 'rejected_by_human',
              actorType: 'human',
              actorId: humanAuth.actorId,
            });
      broadcastState();
      sendJson(res, resApr.ok ? 200 : 400, resApr);
      return true;
    }

    return false;
  };
}
