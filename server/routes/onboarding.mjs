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
        auditLogger?.record({
          eventType: 'onboarding_demo_enabled',
          actorType: 'human',
          actorId: humanAuth.actorId || 'boss',
          action: 'enable_isolated_offline_demo',
          outcome: 'ok',
          details: {
            memberIds: result.members.map((m) => m.id),
            isolatedRuntimeView: true,
          },
        });
        if (typeof broadcastState === 'function') {
          broadcastState();
        }
        sendJson(res, 200, {
          ok: true,
          demoMode: true,
          members: result.members,
          onboarding: typeof getOnboardingStatus === 'function' ? getOnboardingStatus() : null,
        });
      } catch (err) {
        auditLogger?.record({
          eventType: 'onboarding_demo_enabled',
          actorType: 'human',
          actorId: humanAuth.actorId || 'boss',
          action: 'enable_isolated_offline_demo',
          outcome: 'failed_rolled_back',
          details: { error: err?.message || String(err) },
        });
        if (typeof broadcastState === 'function') {
          broadcastState();
        }
        sendJson(res, 500, {
          ok: false,
          errorCode: 'DEMO_MOUNT_FAILED',
          error: `启用离线 Demo 失败（已自动回滚原有成员状态）：${err?.message || String(err)}`,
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
        auditLogger?.record({
          eventType: 'onboarding_demo_exited',
          actorType: 'human',
          actorId: humanAuth.actorId || 'boss',
          action: 'exit_isolated_offline_demo',
          outcome: 'ok',
          details: { restoredCount: result.restoredMemberIds?.length ?? 0 },
        });
        if (typeof broadcastState === 'function') {
          broadcastState();
        }
        sendJson(res, 200, {
          ok: true,
          demoMode: false,
          restoredMemberIds: result.restoredMemberIds || [],
          onboarding: typeof getOnboardingStatus === 'function' ? getOnboardingStatus() : null,
        });
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          errorCode: 'DEMO_EXIT_FAILED',
          error: `退出离线 Demo 失败：${err?.message || String(err)}`,
        });
      }
      return true;
    }

    return false;
  };
}
