import fs from 'node:fs';
import { createAntigravityAdapter } from './antigravity-adapter.mjs';
import { createCodexAdapter } from './codex-adapter.mjs';
import { createDeepSeekAdapter } from './deepseek-adapter.mjs';
import { createDemoAdapter } from './demo-adapter.mjs';
import { createFailoverAdapter } from './failover-adapter.mjs';
import { createGenericCliPlugin } from './plugins/generic-cli.mjs';
import { createOpenAiCompatPlugin } from './plugins/openai-compat.mjs';

/**
 * Standardized Adapter Bus registry supporting built-in adapters and JSON-configured plugins.
 */
export function createAdapterRegistry() {
  const factories = new Map([
    ['codex', createCodexAdapter],
    ['antigravity', createAntigravityAdapter],
    ['deepseek', createDeepSeekAdapter],
    ['demo', createDemoAdapter],
    ['failover', createFailoverAdapter],
    ['openai-compat', createOpenAiCompatPlugin],
    ['generic-cli', createGenericCliPlugin],
  ]);
  const instances = new Map();

  const registerFactory = (type, factoryFn) => {
    factories.set(String(type).toLowerCase(), factoryFn);
  };

  const register = (adapter) => {
    if (!adapter?.agentId) throw new Error('Adapter must define agentId');
    instances.set(adapter.agentId.toLowerCase(), adapter);
    return adapter;
  };

  const get = (agentId) => instances.get(String(agentId || '').toLowerCase()) || null;
  const unregister = (agentId) => instances.delete(String(agentId || '').toLowerCase());
  const create = (type, options = {}) => {
    const factory = factories.get(String(type || '').toLowerCase());
    return factory ? factory(options) : null;
  };
  const list = () => Array.from(instances.values());

  const loadFromConfig = (configPath, sharedDeps = {}) => {
    if (!configPath || !fs.existsSync(configPath)) return [];
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const loaded = [];
    for (const entry of cfg.adapters || []) {
      if (entry.enabled === false) continue;
      const factory = factories.get(String(entry.type || '').toLowerCase());
      if (!factory) continue;
      const inst = factory({ ...sharedDeps, ...entry });
      register(inst);
      loaded.push(inst);
    }
    return loaded;
  };

  const healthCheckAll = async () => {
    const out = {};
    for (const adapter of instances.values()) {
      try {
        out[adapter.agentId] = await adapter.healthCheck();
      } catch (err) {
        out[adapter.agentId] = { ok: false, agentId: adapter.agentId, error: err?.message || String(err) };
      }
    }
    return out;
  };

  const abortAll = async (invocationIds = []) => {
    const reports = [];
    for (const adapter of instances.values()) {
      for (const id of invocationIds) {
        try {
          reports.push(await adapter.abort(id));
        } catch {}
      }
    }
    return reports;
  };

  return {
    registerFactory,
    register,
    unregister,
    create,
    get,
    list,
    loadFromConfig,
    healthCheckAll,
    abortAll,
  };
}
