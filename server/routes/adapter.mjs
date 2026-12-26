import { parseCommanderCommand } from '../core/command-parser.mjs';
import { verifyLoopbackRequest } from '../core/control-auth.mjs';
import { handleToolCall } from '../tools.mjs';
import { listTaskArtifacts } from '../agent-tools.mjs';

export function createAdapterRoutes(ctx) {
  const {
    sendJson,
    readJsonBody,
    db,
    registry,
    orchestrator,
    controlAuth,
    grantManager,
    auditLogger,
    blackboard,
    chatHistory,
    attachmentResolver,
    inflight,
    broadcastState,
    broadcastEvent,
    broadcastLegacyState,
    syncKernelTurnToDb,
    reportOrchestrationFailure,
    getTurnEpoch,
    triggerTaskStageHandoff,
    onPullSessionChanged,
    isDemoMode = () => false,
  } = ctx;

  return async function handleAdapterRoute(req, res, url) {
    if (!url.pathname.startsWith('/api/adapter/')) return false;

    const loopCheck = verifyLoopbackRequest(req, { allowLoopbackOrigin: false });
    if (!loopCheck.ok) {
      sendJson(res, loopCheck.statusCode, { ok: false, errorCode: loopCheck.errorCode, error: loopCheck.error });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/adapter/session/open') {
      const body = await readJsonBody(req);
      const reqAgent = String(body.agent_id || '').trim().toLowerCase();
      const pullAdapter = (reqAgent && registry.get(reqAgent)) || registry.list().find((a) => a.mode === 'pull');
      if (!pullAdapter || pullAdapter.mode !== 'pull') {
        sendJson(res, 503, { ok: false, errorCode: 'ADAPTER_UNAVAILABLE', error: `Pull 适配器未启用: ${reqAgent}` });
        return true;
      }
      const opened = controlAuth.openAdapterSession({
        agentId: pullAdapter.agentId,
        pid: body.pid,
        bootstrapKey: body.bootstrap_key,
      });
      if (!opened.ok) {
        sendJson(res, opened.statusCode || 401, { ok: false, errorCode: opened.errorCode, error: opened.error });
        return true;
      }
      pullAdapter.registerSession(opened);
      if (!isDemoMode()) {
        if (typeof onPullSessionChanged === 'function') {
          await onPullSessionChanged({ agentId: pullAdapter.agentId, connected: true });
        }
        await orchestrator.refreshAdapterHealth();
        broadcastState();
      }
      sendJson(res, 200, { ...opened, ...(isDemoMode() ? { demoMode: true } : {}) });
      return true;
    }

    const sessionId = String(req.headers['x-warroom-session'] || '');
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1] || '';
    const auth = controlAuth.authenticateAdapterSession({ sessionId, bearerToken: bearer });
    if (!auth.ok) {
      sendJson(res, auth.statusCode || 401, { ok: false, errorCode: auth.errorCode, error: auth.error });
      return true;
    }
    const pullAdapter = registry.get(auth.session.agentId);
    if (!pullAdapter || pullAdapter.mode !== 'pull') {
      sendJson(res, 503, { ok: false, errorCode: 'ADAPTER_UNAVAILABLE', error: 'Pull 适配器不可用' });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/adapter/session/close') {
      const closed = await pullAdapter.handleSessionDisconnect(auth.session.sessionId, 'client_closed');
      if (!isDemoMode()) {
        if (typeof onPullSessionChanged === 'function') {
          await onPullSessionChanged({ agentId: pullAdapter.agentId, connected: false });
        }
        await orchestrator.refreshAdapterHealth();
        broadcastState();
      }
      sendJson(res, 200, closed);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/adapter/session/handoff') {
      const closed = await pullAdapter.handleSessionDisconnect(auth.session.sessionId, 'watcher_handoff');
      if (!isDemoMode()) {
        if (typeof onPullSessionChanged === 'function') {
          await onPullSessionChanged({ agentId: pullAdapter.agentId, connected: false });
        }
        await orchestrator.refreshAdapterHealth();
        broadcastState();
      }
      sendJson(res, 200, closed);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/adapter/heartbeat') {
      if (isDemoMode()) {
        pullAdapter.touchSession?.(auth.session.sessionId);
        sendJson(res, 200, {
          ok: true,
          agentId: auth.session.agentId,
          sessionId: auth.session.sessionId,
          activeInvocationIds: [],
          cancelledInvocationIds: [],
          demoMode: true,
        });
        return true;
      }
      sendJson(res, 200, pullAdapter.handleHeartbeat({ session: auth.session }));
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/adapter/poll') {
      if (isDemoMode()) {
        pullAdapter.touchSession?.(auth.session.sessionId);
        sendJson(res, 200, { ok: true, tasks: [], demoMode: true });
        return true;
      }
      const body = await readJsonBody(req);
      sendJson(res, 200, await pullAdapter.handlePoll({ session: auth.session, waitMs: body.wait_ms || 0 }));
      return true;
    }

    if (isDemoMode()) {
      sendJson(res, 403, {
        ok: false,
        errorCode: 'DEMO_OPERATION_DISABLED',
        error: '当前处于离线演示模式，已暂停真实 MCP 任务读写、状态读取与提交流程',
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/adapter/submit') {
      const body = await readJsonBody(req);
      const sub = pullAdapter.handleSubmit({
        session: auth.session,
        invocationId: body.invocation_id,
        grantId: body.grant_id || null,
        nonce: body.nonce,
        timestampMs: body.timestamp_ms,
        rawContent: body.raw_content || '',
        content: body.content || '',
        roomMeta: body.room_meta || null,
      });
      broadcastState();
      sendJson(res, sub.ok ? 200 : sub.statusCode || 400, sub);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/adapter/ack-cancel') {
      const body = await readJsonBody(req);
      sendJson(res, 200, pullAdapter.handleAckCancel({ session: auth.session, invocationId: body.invocation_id }));
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/adapter/status') {
      sendJson(res, 200, {
        ok: true,
        agent_id: auth.session.agentId,
        health: await pullAdapter.healthCheck(),
        blackboard: blackboard.getAgentView(auth.session.agentId),
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/adapter/read') {
      const limit = Number(url.searchParams.get('limit')) || 20;
      const allowedTopics = ['general', `dm:${auth.session.agentId}`];
      sendJson(res, 200, {
        ok: true,
        agent_id: auth.session.agentId,
        blackboard: blackboard.getAgentView(auth.session.agentId),
        chat: chatHistory.getRollingWindow({ limit, allowedTopics }),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/adapter/pin') {
      const body = await readJsonBody(req);
      const agentId = auth.session.agentId;
      const pinRes = blackboard.pinCard({
        text: body.text,
        sourceMessageId: body.sourceMessageId ?? null,
        taskId: body.taskId ?? null,
        actorType: 'agent',
        actorId: agentId,
      });
      if (pinRes.ok) {
        auditLogger?.record({
          eventType: 'blackboard_pin',
          actorType: 'agent',
          actorId: agentId,
          agentId,
          taskId: body.taskId ?? null,
          action: 'pin',
          details: { pinId: pinRes.pin?.id, sourceMessageId: body.sourceMessageId ?? null },
        });
        broadcastEvent('blackboard:update', { blackboard: blackboard.getSnapshot() });
        broadcastLegacyState();
      }
      sendJson(res, pinRes.ok ? 200 : 400, pinRes);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/adapter/post') {
      const body = await readJsonBody(req);
      const agentId = auth.session.agentId;
      const content = String(body.content || '').trim();
      if (!content) {
        sendJson(res, 400, { ok: false, errorCode: 'EMPTY_CONTENT', error: '汇报内容不能为空' });
        return true;
      }

      const cmdCheck = parseCommanderCommand(content, { actorType: 'agent', actorId: agentId, authenticated: false });
      if (cmdCheck.isCommand && !cmdCheck.ok) {
        sendJson(res, 403, {
          ok: false,
          errorCode: cmdCheck.errorCode || 'COMMAND_FORBIDDEN',
          error: cmdCheck.error || 'Agent 禁止通过主动发言执行特权指令',
        });
        return true;
      }

      const topic = String(body.topic || 'general').trim() || 'general';
      const intent = String(body.intent || 'report').trim() || 'report';
      const postRes = await handleToolCall(db, agentId, 'warroom_post', {
        as_agent: agentId,
        content,
        topic,
        reply_to: body.reply_to ?? null,
      });
      if (postRes?.ok && postRes?.message?.id) {
        try {
          db.prepare('UPDATE messages SET model_id = ? WHERE id = ?').run(pullAdapter.model || 'antigravity-mcp', postRes.message.id);
          postRes.message.model_id = pullAdapter.model || 'antigravity-mcp';
        } catch {}
      }

      let taskUpdateRes = null;
      let handoff = { triggered: false };
      const rawTaskId = Number(body.task_id);
      const taskAction = String(body.task_action || '').trim();
      if (Number.isInteger(rawTaskId) && rawTaskId > 0 && ['claim', 'submit_for_review', 'approve', 'request_changes', 'complete'].includes(taskAction)) {
        taskUpdateRes = await handleToolCall(db, agentId, 'warroom_task_update', {
          as_agent: agentId,
          task_id: rawTaskId,
          action: taskAction,
          result_summary: body.result_summary ? String(body.result_summary) : undefined,
          review_comment: body.review_comment ? String(body.review_comment) : undefined,
        });
        if (taskAction === 'complete' && taskUpdateRes?.ok && taskUpdateRes?.task?.status === 'done') {
          attachmentResolver.clearTaskDeliveries(rawTaskId);
          await grantManager.revokeTaskGrants({
            taskId: String(rawTaskId),
            reason: 'task_completed',
            actorType: 'system',
            actorId: 'warroom-task',
          });
        }
        if (taskUpdateRes?.ok && ['submit_for_review', 'request_changes'].includes(taskAction) && body.auto_handoff !== false) {
          handoff = await triggerTaskStageHandoff({
            actor: agentId,
            taskId: rawTaskId,
            action: taskAction,
            taskUpdateRes,
            wait: body.wait === true,
          });
        }
      }

      auditLogger?.record({
        eventType: 'adapter_proactive_post',
        actorType: 'agent',
        actorId: agentId,
        agentId,
        action: intent,
        outcome: 'ok',
        details: { topic, taskId: Number.isInteger(rawTaskId) && rawTaskId > 0 ? rawTaskId : null },
      });

      if (postRes?.ok && postRes?.message) {
        broadcastEvent('message:new', { message: postRes.message });
      }
      if (taskUpdateRes?.ok) {
        broadcastEvent('task:update', { task: { ...taskUpdateRes.task, artifacts: listTaskArtifacts(rawTaskId) } });
        if (taskUpdateRes.notice_message) broadcastEvent('message:new', { message: taskUpdateRes.notice_message });
      }

      const hasMention = /@all\b|@(全体成员|所有人|全体)|@[a-zA-Z0-9_\u4e00-\u9fa5-]+/.test(content);
      const shouldNotifyPeers = body.notify_peers !== false && hasMention;

      if (shouldNotifyPeers) {
        broadcastLegacyState();
        const epoch = getTurnEpoch();
        const peerId = `peer_${postRes?.message?.id ?? Date.now()}`;
        const linkedTask = Number.isSafeInteger(rawTaskId) && rawTaskId > 0
          ? db.prepare("SELECT id FROM tasks WHERE id = ? AND status != 'done' AND (assignee = ? OR reviewer = ?)").get(rawTaskId, agentId, agentId)
          : null;
        const peerTaskId = linkedTask ? String(linkedTask.id) : 'default';
        const runPeers = async () => {
          const ownedInflightKeys = new Set();
          try {
            const progressHook = ({ phase, target, turnRes }) => {
              const key = `${peerId}_${target}`;
              if (phase === 'starting') {
                ownedInflightKeys.add(key);
                inflight.set(key, {
                  id: key,
                  target,
                  status: '正在思考...',
                  text: '',
                  startedAt: Date.now(),
                });
                broadcastEvent('inflight:update', { inflight: Array.from(inflight.values()) });
              } else if (phase === 'finished') {
                inflight.delete(key);
                ownedInflightKeys.delete(key);
                syncKernelTurnToDb(turnRes, epoch);
                broadcastEvent('inflight:update', { inflight: Array.from(inflight.values()) });
              }
              broadcastLegacyState();
            };
            await orchestrator.runMentionTurn({
              content,
              sender: agentId,
              skipAgent: handoff.target,
              topic,
              taskId: peerTaskId,
              budgetId: peerTaskId === 'default' ? peerId : peerTaskId,
              actorType: 'agent',
              actorId: agentId,
              authenticated: false,
              onProgress: progressHook,
            });
          } finally {
            for (const key of ownedInflightKeys) inflight.delete(key);
            ownedInflightKeys.clear();
            broadcastEvent('inflight:update', { inflight: Array.from(inflight.values()) });
            broadcastLegacyState();
          }
        };
        const pending = runPeers().catch(error =>
          reportOrchestrationFailure(error, { action: 'peer', taskId: peerTaskId, topic, epoch }));
        if (body.wait === true) await pending;
      } else {
        chatHistory.appendMessage({
          sender: agentId,
          content,
          topic,
          mode: 'autonomous',
          intent,
        });
        broadcastLegacyState();
      }

      sendJson(res, 200, {
        ok: true,
        agent_id: agentId,
        message: postRes?.message || null,
        task_update: taskUpdateRes,
        handoff,
        notified_peers: shouldNotifyPeers,
      });
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'Not Found' });
    return true;
  };
}
