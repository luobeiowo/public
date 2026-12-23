export const ADAPTER_MODES = Object.freeze({
  PUSH: 'push',
  PULL: 'pull',
});

/**
 * Copy only explicitly allowlisted environment variables (case-insensitive on Windows),
 * apply forced defaults, and inject proxy settings only when explicitly configured.
 */
export function sanitizeSubprocessEnv(sourceEnv = process.env, allowlist = [], { force = {}, optionalProxy = null } = {}) {
  const allowMap = new Map();
  for (const key of allowlist) {
    allowMap.set(String(key).toLowerCase(), String(key));
  }

  const out = {};
  for (const [k, v] of Object.entries(sourceEnv || {})) {
    if (v === undefined || v === null) continue;
    const canonical = allowMap.get(k.toLowerCase());
    if (canonical) {
      out[canonical] = String(v);
    }
  }

  for (const [k, v] of Object.entries(force || {})) {
    if (v !== undefined && v !== null) {
      out[k] = String(v);
    }
  }

  if (optionalProxy && typeof optionalProxy === 'object') {
    if (optionalProxy.httpProxy) out.HTTP_PROXY = String(optionalProxy.httpProxy);
    if (optionalProxy.httpsProxy) out.HTTPS_PROXY = String(optionalProxy.httpsProxy);
    if (optionalProxy.noProxy) out.NO_PROXY = String(optionalProxy.noProxy);
  }

  return out;
}

/**
 * Standard adapter base class for Push and Pull model runners.
 */
export class BaseAgentAdapter {
  constructor({ agentId, mode, displayName = '' } = {}) {
    if (!agentId || typeof agentId !== 'string') {
      throw new Error('BaseAgentAdapter requires a non-empty agentId');
    }
    if (mode !== ADAPTER_MODES.PUSH && mode !== ADAPTER_MODES.PULL) {
      throw new Error(`Invalid adapter mode: ${mode}`);
    }
    this.agentId = agentId.trim().toLowerCase();
    this.mode = mode;
    this.displayName = displayName || this.agentId;
  }

  async invoke(_context, _grant, _abortSignal) {
    throw new Error('Not implemented: invoke()');
  }

  async abort(_invocationId) {
    throw new Error('Not implemented: abort()');
  }

  async healthCheck() {
    throw new Error('Not implemented: healthCheck()');
  }
}
