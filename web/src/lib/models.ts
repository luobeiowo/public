import { apiPost } from './api'

export interface FetchModelsParams {
  provider: 'deepseek' | 'openai' | 'openai-compat' | 'gemini'
  baseUrl?: string
  apiKey?: string
  agentId?: string
  requireApiKey?: boolean
}

export async function fetchAuthorizedModels(params: FetchModelsParams): Promise<string[]> {
  const res = await apiPost<{ ok: boolean; models?: string[]; error?: string }>('/api/models/fetch', params)
  if (!res.ok) {
    throw new Error(res.error || '拉取模型列表失败')
  }
  return Array.isArray(res.models) ? res.models : []
}
