import { DEFAULT_DEMO_MEMBERS } from '../adapters/demo-adapter.mjs';

export function createOnboardingRoutes(ctx) {
  const {
    sendJson,
    readJsonBody,
    authenticateHumanControl,
    rosterService,
    syncRosterMemberRuntime,
    getOnboardingStatus,
    auditLogger,
    broadcastState,
    port,
    getPort,
  } = ctx;

  return async function handleOnboardingRoute(req, res, url) {
    if (req.method !== 'POST' || url.pathname !== '/api/onboarding/demo') {
      return false;
    }

    const humanAuth = authenticateHumanControl(req, url);
    if (!humanAuth.ok) {
      sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
      return true;
    }

    const body = await readJsonBody(req);
    const confirmOverwrite = body?.confirmOverwrite === true;
    const existing = rosterService.listMembers({ includeDisabled: true });

    if (existing.length > 0 && !confirmOverwrite) {
      sendJson(res, 409, {
        ok: false,
        errorCode: 'ROSTER_NOT_EMPTY',
        error: '当前团队名册已有成员，为避免误覆盖请先清空或显式确认后再启用离线 Demo 成员',
        existingCount: existing.length,
      });
      return true;
    }

    const selfPort = typeof getPort === 'function' ? getPort() : port;
    const members = [];
    for (const tpl of DEFAULT_DEMO_MEMBERS) {
      const saved = rosterService.saveMember(tpl, { createOnly: false, selfPort });
      if (typeof syncRosterMemberRuntime === 'function') {
        await syncRosterMemberRuntime(saved);
      }
      members.push(saved);
    }

    auditLogger?.record({
      eventType: 'onboarding_demo_enabled',
      actorType: 'human',
      actorId: humanAuth.actorId || 'boss',
      action: 'enable_offline_demo',
      outcome: 'ok',
      details: {
        memberIds: members.map((m) => m.id),
        confirmOverwrite,
      },
    });

    if (typeof broadcastState === 'function') {
      broadcastState();
    }

    sendJson(res, 200, {
      ok: true,
      demoMode: true,
      members,
      onboarding: typeof getOnboardingStatus === 'function' ? getOnboardingStatus() : null,
    });
    return true;
  };
}
