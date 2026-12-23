import { validateCustomBaseUrl } from '../../config/index.mjs';
import { DeepSeekAdapter } from '../deepseek-adapter.mjs';

/**
 * Generic OpenAI-Compatible API plugin template (e.g. Ollama, vLLM, Qwen, OpenRouter).
 * Enforces strict per-adapter API key isolation (never falls back to deepseekApiKey).
 */
export class OpenAiCompatAdapter extends DeepSeekAdapter {
  constructor(options = {}) {
    const baseUrl = validateCustomBaseUrl(options.baseUrl || 'http://127.0.0.1:11434/v1', {
      selfPort: options.selfPort,
    });
    const isLocalLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//i.test(`${baseUrl}/`);
    const requireApiKey = options.requireApiKey !== undefined ? Boolean(options.requireApiKey) : !isLocalLoopback;
    super({
      agentId: options.agentId || 'openai-compat',
      displayName: options.displayName || options.agentId || 'OpenAI-Compat',
      endpoint: options.endpoint || `${baseUrl}/chat/completions`,
      model: options.model || 'llama3',
      persona: options.persona || '',
      apiKey: options.apiKey || '',
      extraHeaders: options.extraHeaders || null,
      proxyConfig: options.proxyConfig || null,
      timeoutMs: options.timeoutMs ?? 30000,
      requestFn: options.requestFn,
    });
    this.adapterType = 'openai-compat';
    this.baseUrl = baseUrl;
    this.requireApiKey = requireApiKey;
    this._apiKeyResolver = typeof options.apiKeyResolver === 'function' ? options.apiKeyResolver : null;
    this.isCustom = Boolean(options.isCustom);
    this.aliases = Array.isArray(options.aliases) ? options.aliases : [];
    this.autoJoinAutonomous = options.autoJoinAutonomous !== false;
    this.autoReadInWorkMode = Boolean(options.autoReadInWorkMode);
    const defaultMaxLv = this.isCustom ? 'L1' : 'L2';
    const rawMax = String(options.maxGrantLevel || defaultMaxLv).toUpperCase();
    const maxGrantLevel = ['L0', 'L1', 'L2', 'L3'].includes(rawMax) ? rawMax : defaultMaxLv;
    this.capabilities = Object.freeze({
      nativeExec: false,
      fileProxy: true,
      maxGrantLevel,
      defaultExecutionMode: 'file_proxy',
    });
  }

  _resolveApiKey() {
    const resolved = this._apiKeyResolver ? String(this._apiKeyResolver() || '').trim() : this._explicitApiKey;
    if (resolved) return resolved;
    return this.requireApiKey ? '' : 'local-no-key';
  }

  async healthCheck() {
    const hasKey = !this.requireApiKey || Boolean(this._resolveApiKey());
    return {
      ok: hasKey,
      agentId: this.agentId,
      mode: this.mode,
      model: this.model,
      endpoint: this.endpoint,
      ...(hasKey ? {} : { error: `${this.agentId} 未配置 API Key` }),
    };
  }
}

export function createOpenAiCompatPlugin(options = {}) {
  return new OpenAiCompatAdapter(options);
}
