import path from 'node:path';
import { listTaskArtifacts, safeReadProjectFile } from '../agent-tools.mjs';
import { handleToolCall } from '../tools.mjs';

export function createTasksRoutes(ctx) {
  const {
    sendJson,
    readJsonBody,
    db,
    orchestrator,
    grantManager,
    chatHistory,
    attachmentResolver,
    triggerBossOrchestration,
    triggerTaskStageHandoff,
    broadcastEvent,
    broadcastLegacyState,
    getLastConvergenceNotice,
  } = ctx;

  return async function handleTasksRoute(req, res, url) {
    if (req.method === 'POST' && url.pathname === '/api/task/create') {
      const body = await readJsonBody(req);
      const result = await handleToolCall(db, body.sender || 'boss', 'warroom_task_create', {
        as_agent: body.sender || 'boss',
        title: body.title,
        description: body.description,
        assignee: body.assignee || undefined,
        reviewer: body.reviewer || undefined,
        priority: body.priority || 'normal',
        pipeline_template: body.pipeline_template || 'standard',
        stage_plan: Array.isArray(body.stage_plan) ? body.stage_plan : undefined,
      });
      if (result?.ok && result?.task?.id) {
        attachmentResolver.bindUploadsInTextToTask(body.description, result.task.id);
        broadcastEvent('task:update', {
          task: { ...result.task, artifacts: listTaskArtifacts(result.task.id) },
        });
      }
      if (result?.ok && result?.notice_message) {
        broadcastEvent('message:new', { message: result.notice_message });
      }
      broadcastLegacyState();

      if (result?.ok && result?.notice_message?.content && body.autoDispatch !== false) {
        const hasExplicitAssignee = Boolean(body.assignee && String(body.assignee).trim().toLowerCase() !== 'boss');
        const dispatchMode = hasExplicitAssignee ? 'mention' : 'autonomous';
        const runPromise = triggerBossOrchestration({
          rawText: result.notice_message.content,
          chatMode: dispatchMode,
          body,
        });
        if (body.wait === true) {
          await runPromise;
          sendJson(res, 200, {
            ...result,
            orchestrated: true,
            dispatchMode,
            kernel: orchestrator.getRoomSnapshot('default'),
            convergenceNotice: getLastConvergenceNotice(),
          });
          return true;
        }
        void runPromise;
        sendJson(res, 200, { ...result, orchestrated: true, dispatchMode });
        return true;
      }

      sendJson(res, 200, result);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/task/artifact') {
      const taskId = Number(url.searchParams.get('taskId'));
      const name = String(url.searchParams.get('name') || '').trim();
      if (!Number.isInteger(taskId) || taskId <= 0 || !name) {
        sendJson(res, 400, { ok: false, error: 'taskId 和 name 必填' });
        return true;
      }
      const readRes = safeReadProjectFile(`output/task-${taskId}/${path.basename(name)}`, { startLine: 1, endLine: 200 });
      sendJson(res, readRes.ok ? 200 : 404, readRes);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/task/update') {
      const body = await readJsonBody(req);
      const result = await handleToolCall(db, body.sender || 'boss', 'warroom_task_update', {
        as_agent: body.sender || 'boss',
        task_id: body.task_id,
        action: body.action,
        result_summary: body.result_summary,
        review_comment: body.review_comment,
        active_writer: body.active_writer,
        force: Boolean(body.force),
      });
      if (body.action === 'complete' && result?.ok && result?.task?.status === 'done') {
        attachmentResolver.clearTaskDeliveries(body.task_id);
        await grantManager.revokeTaskGrants({
          taskId: String(body.task_id),
          reason: 'task_completed',
          actorType: 'system',
          actorId: 'warroom-task',
        });
      }
      if (result?.ok && result?.notice_message?.content) {
        chatHistory.appendMessage({
          sender: body.sender || 'boss',
          content: result.notice_message.content,
          topic: 'tasks',
          mode: 'mention',
          intent: 'directive',
        });
      }
      let handoff = { triggered: false };
      if (body.autoHandoff !== false && ['submit_for_review', 'request_changes'].includes(body.action)) {
        handoff = await triggerTaskStageHandoff({
          actor: body.sender || 'boss',
          taskId: body.task_id,
          action: body.action,
          taskUpdateRes: result,
          wait: body.wait === true,
        });
      }
      if (result?.ok && result?.task?.id) {
        broadcastEvent('task:update', {
          task: { ...result.task, artifacts: listTaskArtifacts(result.task.id) },
        });
      }
      if (result?.ok && result?.notice_message) {
        broadcastEvent('message:new', { message: result.notice_message });
      }
      broadcastLegacyState();
      sendJson(res, 200, { ...result, handoff });
      return true;
    }

    return false;
  };
}
