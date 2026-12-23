function parseJsonSafe(rawText: string): Record<string, unknown> {
  if (!rawText) return {}
  try {
    const parsed: unknown = JSON.parse(rawText)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export async function apiGet<T = Record<string, unknown>>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-store' })
  const raw = await res.text()
  const data = parseJsonSafe(raw)
  if (!res.ok || data.ok === false) {
    throw new Error(typeof data.error === 'string' && data.error ? data.error : `HTTP ${res.status}`)
  }
  return data as T
}

export async function apiPost<T = Record<string, unknown>>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const raw = await res.text()
  const data = parseJsonSafe(raw)
  if (!res.ok || data.ok === false) {
    throw new Error(typeof data.error === 'string' && data.error ? data.error : `HTTP ${res.status}`)
  }
  return data as T
}
