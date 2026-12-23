function parseJsonSafe(rawText: string): Record<string, unknown> {
  if (!rawText) return {}
  try {
    const parsed: unknown = JSON.parse(rawText)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function requestJson<T>(url: string, method: string, body?: unknown): Promise<T> {
  const init: RequestInit = {
    method,
    cache: 'no-store',
  }
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  const res = await fetch(url, init)
  const raw = await res.text()
  const data = parseJsonSafe(raw)
  if (!res.ok || data.ok === false) {
    throw new Error(typeof data.error === 'string' && data.error ? data.error : `HTTP ${res.status}`)
  }
  return data as T
}

export async function apiGet<T = Record<string, unknown>>(url: string): Promise<T> {
  return requestJson<T>(url, 'GET')
}

export async function apiPost<T = Record<string, unknown>>(url: string, body?: unknown): Promise<T> {
  return requestJson<T>(url, 'POST', body)
}

export async function apiPatch<T = Record<string, unknown>>(url: string, body?: unknown): Promise<T> {
  return requestJson<T>(url, 'PATCH', body)
}

export async function apiDelete<T = Record<string, unknown>>(url: string, body?: unknown): Promise<T> {
  return requestJson<T>(url, 'DELETE', body)
}
