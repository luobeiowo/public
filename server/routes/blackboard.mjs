const BLACKBOARD_PATHS = new Set([
  '/api/blackboard/decide',
  '/api/blackboard/pin',
  '/api/blackboard/unpin',
  '/api/unverified/resolve',
  '/api/faults/dismiss',
]);

export function createBlackboardRoutes(ctx) {
  const {
    sendJson,
    readJsonBody,
    db,
    blackboard,
    chatHistory,
    orchestrator,
    auditLogger,
    authenticateHumanControl,
    broadcastState,
    broadcastEvent,
    broadcastLegacyState,
  } = ctx;

  return async function handleBlackboardRoute(req, res, url) {
    if (req.method !== 'POST' || !BLACKBOARD_PATHS.has(url.pathname)) return false;

    const humanAuth = authenticateHumanControl(req, url);
    if (!humanAuth.ok) {
      sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
      return true;
    }
    const body = await readJsonBody(req);

    if (url.pathname === '/api/blackboard/decide') {
      let resBb;
      if (body.kind === 'proposal') {
        resBb =
          body.action === 'promote'
            ? blackboard.promoteProposalToConstraint({ proposalId: body.id, actorType: 'human', actorId: humanAuth.actorId })
            : blackboard.rejectProposal({ proposalId: body.id, reason: body.reason || '', actorType: 'human', actorId: humanAuth.actorId });
      } else if (body.kind === 'conflict') {
        resBb = blackboard.resolveConflict({
          conflictId: body.id,
          resolution: body.action === 'apply' ? 'apply' : 'discard',
          actorType: 'human',
          actorId: humanAuth.actorId,
        });
      } else if (body.kind === 'goal') {
        resBb = blackboard.setGoal({ goal: body.goal, actorType: 'human', actorId: humanAuth.actorId });
      } else {
        resBb = { ok: false, errorCode: 'INVALID_BLACKBOARD_KIND', error: '未知白板裁决类型' };
      }
      broadcastEvent('blackboard:update', { blackboard: blackboard.getSnapshot() });
      broadcastLegacyState();
      sendJson(res, resBb.ok ? 200 : 400, resBb);
      return true;
    }

    if (url.pathname === '/api/blackboard/pin') {
      let pinText = String(body.text || '').trim();
      const sourceMsgId = body.messageId !== undefined && body.messageId !== null ? Number(body.messageId) : null;
      if (!pinText && Number.isInteger(sourceMsgId) && sourceMsgId > 0) {
        const msgRow = db.prepare('SELECT id, sender, content FROM messages WHERE id = ?').get(sourceMsgId);
        if (!msgRow) {
          sendJson(res, 404, { ok: false, errorCode: 'MESSAGE_NOT_FOUND', error: `消息 #${sourceMsgId} 不存在` });
          return true;
        }
        pinText = `[#${msgRow.id} ${msgRow.sender}] ${String(msgRow.content || '').replace(/\s+/g, ' ').slice(0, 220)}`;
      }
      const pinRes = blackboard.pinCard({
        text: pinText,
        sourceMessageId: sourceMsgId,
        taskId: body.taskId ?? null,
        actorType: 'human',
        actorId: humanAuth.actorId,
      });
      if (pinRes.ok) {
        auditLogger.record({
          eventType: 'blackboard_pin',
          actorType: 'human',
          actorId: humanAuth.actorId,
          taskId: body.taskId ?? null,
          action: 'pin',
          details: { pinId: pinRes.pin?.id, sourceMessageId: sourceMsgId },
        });
        broadcastEvent('blackboard:update', { blackboard: blackboard.getSnapshot() });
        broadcastLegacyState();
      }
      sendJson(res, pinRes.ok ? 200 : 400, pinRes);
      return true;
    }

    if (url.pathname === '/api/blackboard/unpin') {
      const unpinRes = blackboard.unpinCard({
        pinId: body.pinId,
        actorType: 'human',
        actorId: humanAuth.actorId,
      });
      if (unpinRes.ok) {
        auditLogger.record({
          eventType: 'blackboard_unpin',
          actorType: 'human',
          actorId: humanAuth.actorId,
          action: 'unpin',
          details: { pinId: body.pinId },
        });
        broadcastEvent('blackboard:update', { blackboard: blackboard.getSnapshot() });
        broadcastLegacyState();
      }
      sendJson(res, unpinRes.ok ? 200 : 400, unpinRes);
      return true;
    }

    if (url.pathname === '/api/unverified/resolve') {
      const resUnv = orchestrator.resolveUnverifiedOutput({
        id: body.id,
        action: body.action === 'confirm' ? 'confirm' : 'discard',
        ...humanAuth,
      });
      broadcastState();
      sendJson(res, resUnv.ok ? 200 : 400, resUnv);
      return true;
    }

    if (url.pathname === '/api/faults/dismiss') {
      const resDismiss = orchestrator.dismissChannelFault({
        id: body.id || 'all',
        ...humanAuth,
      });
      broadcastEvent('fault:update', {
        channel_faults: chatHistory.getRollingWindow({ limit: 40 }).channel_faults || [],
      });
      broadcastLegacyState();
      sendJson(res, resDismiss.ok ? 200 : 400, resDismiss);
      return true;
    }

    return false;
  };
}
