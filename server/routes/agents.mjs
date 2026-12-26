export function createAgentsRoutes(ctx) {
  const {
    sendJson,
    readJsonBody,
    db,
    registry,
    orchestrator,
    grantManager,
    configCenter,
    authenticateHumanControl,
    isTrustedLocalRequest,
    port,
    getPort,
    syncCustomAgentRuntime,
    syncRosterMemberRuntime,
    rosterService,
    memberAvailability,
    broadcastState,
  } = ctx;

  const ROSTER_DRIVERS = ['antigravity', 'codex', 'deepseek', 'demo', 'openai-compat', 'generic-cli', 'failover'];
  const LEVEL_RANK = { L0: 0, L1: 1, L2: 2, L3: 3 };

  return async function handleAgentsRoute(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/api/roster') {
      sendJson(res, 200, {
        ok: true,
        roster: rosterService.getPublicRoster({
          hasKeyFn: (id) => Boolean(configCenter.getCustomAgentApiKey(id)),
        }),
        drivers: ROSTER_DRIVERS,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roster') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const body = await readJsonBody(req);
      const driver = String(body.driver || body.type || '').trim().toLowerCase();
      if (driver === 'generic-cli' && typeof isTrustedLocalRequest === 'function' && !isTrustedLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'LOCAL_LOOPBACK_REQUIRED',
          error: '受控本地 CLI 驱动仅允许在本机回环控制台创建或修改',
        });
        return true;
      }
      const { apiKey, clearApiKey, hasApiKey: _ignoreHasKey, ...memberBody } = body || {};
      try {
        const selfPort = typeof getPort === 'function' ? getPort() : port;
        const saved = rosterService.saveMember(memberBody, { createOnly: true, selfPort });
        if (apiKey !== undefined || clearApiKey === true) {
          configCenter.setCustomAgentApiKey(saved.id, { apiKey, clearApiKey: clearApiKey === true });
        }
        if (typeof syncRosterMemberRuntime === 'function') {
          await syncRosterMemberRuntime(saved);
        }
        broadcastState();
        sendJson(res, 200, {
          ok: true,
          member: {
            ...saved,
            hasApiKey: Boolean(configCenter.getCustomAgentApiKey(saved.id)),
          },
        });
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 400, {
          ok: false,
          errorCode: err?.errorCode || 'INVALID_ROSTER_MEMBER',
          error: err?.message || String(err),
        });
      }
      return true;
    }

    const rosterItemMatch = /^\/api\/roster\/([a-z][a-z0-9_-]{0,23})$/i.exec(url.pathname);
    if (rosterItemMatch && req.method === 'PATCH') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const id = rosterItemMatch[1].toLowerCase();
      const existing = rosterService.getMember(id);
      if (!existing) {
        sendJson(res, 404, { ok: false, errorCode: 'MEMBER_NOT_FOUND', error: `成员 ${id} 不存在` });
        return true;
      }
      const body = await readJsonBody(req);
      const nextDriver = String(body.driver || body.type || existing.driver || '').trim().toLowerCase();
      if (nextDriver === 'generic-cli' && typeof isTrustedLocalRequest === 'function' && !isTrustedLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'LOCAL_LOOPBACK_REQUIRED',
          error: '受控本地 CLI 驱动仅允许在本机回环控制台创建或修改',
        });
        return true;
      }
      const { apiKey, clearApiKey, hasApiKey: _ignoreHasKey, ...patchBody } = body || {};
      try {
        const selfPort = typeof getPort === 'function' ? getPort() : port;
        const saved = rosterService.updateMember(id, patchBody, { selfPort });
        if (apiKey !== undefined || clearApiKey === true) {
          configCenter.setCustomAgentApiKey(id, { apiKey, clearApiKey: clearApiKey === true });
        }
        const prevMax = LEVEL_RANK[String(existing.maxGrantLevel || 'L1').toUpperCase()] ?? 1;
        const nextMax = LEVEL_RANK[String(saved.maxGrantLevel || 'L1').toUpperCase()] ?? 1;
        if (saved.enabled === false || nextMax < prevMax) {
          await grantManager.revokeAgent({
            agentId: id,
            reason: saved.enabled === false ? 'member_disabled' : 'max_grant_level_tightened',
            actorType: 'human',
            actorId: humanAuth.actorId,
          });
        }
        if (typeof syncRosterMemberRuntime === 'function') {
          await syncRosterMemberRuntime(saved);
        }
        broadcastState();
        sendJson(res, 200, {
          ok: true,
          member: {
            ...saved,
            hasApiKey: Boolean(configCenter.getCustomAgentApiKey(id)),
          },
        });
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 400, {
          ok: false,
          errorCode: err?.errorCode || 'INVALID_ROSTER_MEMBER',
          error: err?.message || String(err),
        });
      }
      return true;
    }

    if (rosterItemMatch && req.method === 'DELETE') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const id = rosterItemMatch[1].toLowerCase();
      const existing = rosterService.getMember(id);
      if (!existing) {
        sendJson(res, 404, { ok: false, errorCode: 'MEMBER_NOT_FOUND', error: `成员 ${id} 不存在` });
        return true;
      }
      await grantManager.revokeAgent({
        agentId: id,
        reason: 'member_deleted',
        actorType: 'human',
        actorId: humanAuth.actorId,
      });
      registry.unregister(id);
      orchestrator.unregisterAdapter(id);
      const retireLegacy = configCenter.loadCustomAgents().some((agent) => String(agent?.id || '').trim().toLowerCase() === id);
      rosterService.deleteMember(id, { retireLegacy });
      try {
        db.prepare('DELETE FROM agents WHERE id = ?').run(id);
      } catch {}
      broadcastState();
      sendJson(res, 200, { ok: true, id });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/agents/custom') {
      sendJson(res, 200, {
        ok: true,
        agents: configCenter.getPublicCustomAgents(),
        drivers: ['openai-compat', 'generic-cli'],
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/agents/custom') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const body = await readJsonBody(req);
      if (String(body.type || '').trim().toLowerCase() === 'generic-cli' && typeof isTrustedLocalRequest === 'function' && !isTrustedLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'LOCAL_LOOPBACK_REQUIRED',
          error: '受控本地 CLI 插件仅允许在本机回环控制台创建或修改',
        });
        return true;
      }
      const id = String(body.id || '').trim().toLowerCase();
      const existing = configCenter.loadCustomAgents().find((a) => a.id === id);
      if (existing) {
        sendJson(res, 409, { ok: false, errorCode: 'AGENT_EXISTS', error: `自定义成员 ${id} 已存在` });
        return true;
      }
      try {
        const selfPort = typeof getPort === 'function' ? getPort() : port;
        const saved = configCenter.saveCustomAgent(body, { apiKey: body.apiKey, selfPort });
        await syncCustomAgentRuntime(saved);
        broadcastState();
        sendJson(res, 200, { ok: true, agent: saved });
      } catch (err) {
        sendJson(res, 400, { ok: false, errorCode: 'INVALID_AGENT_CONFIG', error: err?.message || String(err) });
      }
      return true;
    }

    const patchMatch = /^\/api\/agents\/custom\/([a-z][a-z0-9_-]{1,23})$/i.exec(url.pathname);
    if (patchMatch && req.method === 'PATCH') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const id = patchMatch[1].toLowerCase();
      const existing = configCenter.loadCustomAgents().find((a) => a.id === id);
      if (!existing) {
        sendJson(res, 404, { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `自定义成员 ${id} 不存在` });
        return true;
      }
      const body = await readJsonBody(req);
      const nextType = String(body.type || existing.type || '').trim().toLowerCase();
      if (nextType === 'generic-cli' && typeof isTrustedLocalRequest === 'function' && !isTrustedLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'LOCAL_LOOPBACK_REQUIRED',
          error: '受控本地 CLI 插件仅允许在本机回环控制台创建或修改',
        });
        return true;
      }
      try {
        const selfPort = typeof getPort === 'function' ? getPort() : port;
        const saved = configCenter.saveCustomAgent({ ...existing, ...body, id }, {
          apiKey: body.apiKey,
          clearApiKey: body.clearApiKey === true,
          selfPort,
        });
        const LEVEL_RANK = { L0: 0, L1: 1, L2: 2, L3: 3 };
        const prevMax = LEVEL_RANK[String(existing.maxGrantLevel || 'L1').toUpperCase()] ?? 1;
        const nextMax = LEVEL_RANK[String(saved.maxGrantLevel || 'L1').toUpperCase()] ?? 1;
        if (saved.enabled === false || nextMax < prevMax) {
          await grantManager.revokeAgent({
            agentId: id,
            reason: saved.enabled === false ? 'agent_disabled' : 'max_grant_level_tightened',
            actorType: 'human',
            actorId: humanAuth.actorId,
          });
        }
        await syncCustomAgentRuntime(saved);
        broadcastState();
        sendJson(res, 200, { ok: true, agent: saved });
      } catch (err) {
        sendJson(res, 400, { ok: false, errorCode: 'INVALID_AGENT_CONFIG', error: err?.message || String(err) });
      }
      return true;
    }

    if (patchMatch && req.method === 'DELETE') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const id = patchMatch[1].toLowerCase();
      const existing = configCenter.loadCustomAgents().find((a) => a.id === id);
      if (!existing) {
        sendJson(res, 404, { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `自定义成员 ${id} 不存在` });
        return true;
      }
      await grantManager.revokeAgent({ agentId: id, reason: 'agent_deleted', actorType: 'human', actorId: humanAuth.actorId });
      registry.unregister(id);
      orchestrator.unregisterAdapter(id);
      configCenter.deleteCustomAgent(id);
      try {
        db.prepare('DELETE FROM agents WHERE id = ?').run(id);
      } catch {}
      broadcastState();
      sendJson(res, 200, { ok: true, id });
      return true;
    }

    const customTestMatch = /^\/api\/agents\/custom\/([a-z][a-z0-9_-]{1,23})\/test$/i.exec(url.pathname);
    const rosterTestMatch = /^\/api\/roster\/([a-z][a-z0-9_-]{0,23})\/test$/i.exec(url.pathname);
    const probeMatch = customTestMatch || rosterTestMatch;
    if (probeMatch && req.method === 'POST') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const id = probeMatch[1].toLowerCase();
      const adapter = orchestrator.getAdapter(id) || registry.get(id);
      if (!adapter) {
        sendJson(res, 404, { ok: false, errorCode: 'ADAPTER_NOT_ACTIVE', error: `成员 ${id} 当前未启用或未注册` });
        return true;
      }
      const started = Date.now();
      const health = await adapter.healthCheck();
      memberAvailability?.recordHealthSnapshot?.(id, health);
      let liveProbe = null;
      const body = await readJsonBody(req);
      if (health.ok && body.liveProbe === true) {
        const resInvoke = await adapter.invoke(
          {
            prompt: '连通性测试：请简短回复“已连通”。',
            mode: 'mention',
            topic: `dm:${id}`,
          },
          { level: 'L0' }
        );
        liveProbe = {
          ok: Boolean(resInvoke?.ok),
          errorCode: resInvoke?.errorCode || null,
          error: resInvoke?.error || null,
          preview: resInvoke?.parsed?.publicMessage?.slice(0, 120) || null,
        };
      }
      const ok = Boolean(health.ok && (liveProbe === null || liveProbe.ok));
      const failCode = liveProbe && !liveProbe.ok ? liveProbe.errorCode : health?.errorCode;
      const failErr = liveProbe && !liveProbe.ok ? liveProbe.error : health?.error;
      memberAvailability?.recordVerification?.(id, {
        ok,
        reason: ok ? null : failCode || 'probe_failed',
        error: ok ? null : failErr || '测活未通过',
        source: 'test',
      });
      await orchestrator.refreshAdapterHealth();
      broadcastState();
      sendJson(res, 200, {
        ok,
        agentId: id,
        latencyMs: Date.now() - started,
        health,
        ...(liveProbe ? { liveProbe } : {}),
        availability: memberAvailability?.evaluate?.(id) || null,
      });
      return true;
    }

    return false;
  };
}
