import { useEffect } from 'react'

export function useAutoClearNotice(
  notice: { ok: boolean; text: string } | null,
  clear: () => void,
  { successMs = 4000, errorMs = 8000 } = {}
) {
  useEffect(() => {
    if (!notice) return
    const ms = notice.ok ? successMs : errorMs
    if (ms <= 0) return
    const timer = window.setTimeout(clear, ms)
    return () => window.clearTimeout(timer)
  }, [notice, clear, successMs, errorMs])
}
