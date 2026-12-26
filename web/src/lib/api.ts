export class ApiError extends Error {
  status: number
  errorCode?: string
  data: Record<string, unknown>

  constructor(message: string, status: number, errorCode?: string, data: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.errorCode = errorCode
    this.data = data
  }
}

export function isContextChangedError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 409 || err.errorCode === 'CONTEXT_CHANGED')
}

export interface ApiRequestOptions {
  /**
   * Caller MUST capture and pass the UI's contextId at the exact moment of user action.
   * Never read a module-global latest context here.
   */
  contextId?: string | null
  headers?: Record<string, string>
}

function parseJsonSafe(rawText: string): Record<string, unknown> {
  if (!rawText) return {}
  try {
    const parsed: unknown = JSON.parse(rawText)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function requestJson<T>(
  url: string,
  method: string,
  body?: unknown,
  options?: ApiRequestOptions
): Promise<T> {
  const headers: Record<string, string> = { ...(options?.headers ?? {}) }
  const ctxId = typeof options?.contextId === 'string' ? options.contextId.trim() : ''
  if (ctxId) {
    headers['X-Warroom-Context'] = ctxId
  }
  const init: RequestInit = {
    method,
    cache: 'no-store',
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  if (Object.keys(headers).length > 0) {
    init.headers = headers
  }
  const res = await fetch(url, init)
  const raw = await res.text()
  const data = parseJsonSafe(raw)
  if (!res.ok || data.ok === false) {
    const msg = typeof data.error === 'string' && data.error ? data.error : `HTTP ${res.status}`
    const errorCode = typeof data.errorCode === 'string' ? data.errorCode : undefined
    throw new ApiError(msg, res.status, errorCode, data)
  }
  return data as T
}

export async function apiGet<T = Record<string, unknown>>(
  url: string,
  options?: ApiRequestOptions
): Promise<T> {
  return requestJson<T>(url, 'GET', undefined, options)
}

export async function apiPost<T = Record<string, unknown>>(
  url: string,
  body?: unknown,
  options?: ApiRequestOptions
): Promise<T> {
  return requestJson<T>(url, 'POST', body, options)
}

export async function apiPatch<T = Record<string, unknown>>(
  url: string,
  body?: unknown,
  options?: ApiRequestOptions
): Promise<T> {
  return requestJson<T>(url, 'PATCH', body, options)
}

export async function apiDelete<T = Record<string, unknown>>(
  url: string,
  body?: unknown,
  options?: ApiRequestOptions
): Promise<T> {
  return requestJson<T>(url, 'DELETE', body, options)
}
