export function createEscapeHatchRoutes(ctx) {
  const {
    sendJson,
    readJsonBody,
    escapeHatchService,
    getEscapeHatchAdapter,
    authenticateHumanControl,
    orchestrator,
    auditLogger,
    broadcastState,
  } = ctx;

  return async function handleEscapeHatchRoute(req, res, url) {
    if (url.pathname !== '/api/escape-hatch') return false;

    const humanAuth = authenticateHumanControl(req, url);
    if (!humanAuth.ok) {
      sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
      return true;
    }

    const adapter = typeof getEscapeHatchAdapter === 'function' ? getEscapeHatchAdapter() : null;

    if (req.method === 'GET') {
      const config = escapeHatchService.getConfig();
      const health = adapter?.healthCheck ? await adapter.healthCheck() : null;
      const status = escapeHatchService.getSummary(adapter);
      sendJson(res, 200, { ok: true, config, status, health });
      return true;
    }

    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      let config;
      try {
        config = escapeHatchService.updateConfig(body || {});
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 400, {
          ok: false,
          errorCode: err?.errorCode || 'INVALID_ESCAPE_HATCH_CONFIG',
          error: err?.message || String(err),
        });
        return true;
      }

      if (
        adapter?.resetCooldown &&
        (config.mode === 'auto' || (config.mode === 'pinned' && config.pinnedProvider === adapter.primaryType))
      ) {
        adapter.resetCooldown();
      }

      auditLogger?.record({
        eventType: 'escape_hatch_updated',
        actorType: 'human',
        actorId: humanAuth.actorId || 'boss',
        action: config.mode === 'pinned' ? `pinned:${config.pinnedProvider}` : config.mode,
        outcome: 'ok',
        details: {
          mode: config.mode,
          pinnedProvider: config.pinnedProvider || null,
          fallbackOrder: config.fallbackOrder,
          cooldownMs: config.cooldownMs,
        },
      });

      if (orchestrator?.refreshAdapterHealth) {
        await orchestrator.refreshAdapterHealth();
      }
      const health = adapter?.healthCheck ? await adapter.healthCheck() : null;
      const status = escapeHatchService.getSummary(adapter);
      if (typeof broadcastState === 'function') broadcastState();
      sendJson(res, 200, { ok: true, config, status, health });
      return true;
    }

    return false;
  };
}
