export function createOnboardingRoutes(ctx) {
  const {
    sendJson,
    authenticateHumanControl,
    enterDemoMode,
    exitDemoMode,
    getOnboardingStatus,
    auditLogger,
    broadcastState,
  } = ctx;

  return async function handleOnboardingRoute(req, res, url) {
    if (req.method === 'POST' && url.pathname === '/api/onboarding/demo') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }

      try {
        const result = await enterDemoMode({ actorId: humanAuth.actorId || 'boss' });
        if (!result.forcedDemo && !result.alreadyActive) {
          auditLogger?.record({
            eventType: 'onboarding_demo_enabled',
            actorType: 'human',
            actorId: humanAuth.actorId || 'boss',
            action: 'enable_isolated_offline_demo',
            outcome: 'ok',
            details: {
              mode: 'demo',
              contextId: result.contextId || null,
              memberCount: result.members?.length ?? 0,
              isolatedRuntimeView: true,
            },
          });
        }
        sendJson(res, 200, {
          ok: true,
          demoMode: true,
          forcedDemo: Boolean(result.forcedDemo),
          alreadyActive: Boolean(result.alreadyActive),
          contextId: result.contextId || null,
          members: result.members || [],
          onboarding: result.onboarding || (typeof getOnboardingStatus === 'function' ? getOnboardingStatus() : null),
        });
      } catch (err) {
        const statusCode = Number(err?.statusCode) || 500;
        const errorCode = err?.errorCode || 'DEMO_MOUNT_FAILED';
        if (errorCode !== 'REAL_BUSY' && errorCode !== 'MODE_TRANSITION_IN_PROGRESS') {
          auditLogger?.record({
            eventType: 'onboarding_demo_enabled',
            actorType: 'human',
            actorId: humanAuth.actorId || 'boss',
            action: 'enable_isolated_offline_demo',
            outcome: 'failed_rolled_back',
            details: { mode: 'demo', errorCode, error: err?.message || String(err) },
          });
        }
        sendJson(res, statusCode, {
          ok: false,
          errorCode,
          ...(Array.isArray(err?.reasons) ? { reasons: err.reasons } : {}),
          error: err?.message || `启用离线 Demo 失败（已自动回滚原有成员状态）：${String(err)}`,
        });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onboarding/demo/exit') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }

      try {
        const result = await exitDemoMode({ actorId: humanAuth.actorId || 'boss' });
        if (!result.alreadyReal) {
          auditLogger?.record({
            eventType: 'onboarding_demo_exited',
            actorType: 'human',
            actorId: humanAuth.actorId || 'boss',
            action: 'exit_isolated_offline_demo',
            outcome: 'ok',
            details: {
              mode: 'real',
              contextId: result.contextId || null,
              restoredCount: result.restoredMemberIds?.length ?? 0,
            },
          });
        }
        sendJson(res, 200, {
          ok: true,
          demoMode: false,
          alreadyReal: Boolean(result.alreadyReal),
          contextId: result.contextId || null,
          restoredMemberIds: result.restoredMemberIds || [],
          onboarding: result.onboarding || (typeof getOnboardingStatus === 'function' ? getOnboardingStatus() : null),
        });
      } catch (err) {
        const statusCode = Number(err?.statusCode) || 500;
        const errorCode = err?.errorCode || 'DEMO_EXIT_FAILED';
        if (errorCode !== 'FORCED_DEMO_MODE' && errorCode !== 'MODE_TRANSITION_IN_PROGRESS') {
          auditLogger?.record({
            eventType: 'onboarding_demo_exited',
            actorType: 'human',
            actorId: humanAuth.actorId || 'boss',
            action: 'exit_isolated_offline_demo',
            outcome: 'failed',
            details: { mode: 'real', errorCode, error: err?.message || String(err) },
          });
        }
        sendJson(res, statusCode, {
          ok: false,
          errorCode,
          error: err?.message || `退出离线 Demo 失败：${String(err)}`,
        });
      }
      return true;
    }

    return false;
  };
}
