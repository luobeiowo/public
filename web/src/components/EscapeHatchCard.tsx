import { useCallback, useEffect, useState } from 'react'
import { LifeBuoy, RefreshCw, CheckCircle2, AlertTriangle, Pin } from 'lucide-react'
import { apiGet, apiPost } from '../lib/api'
import type {
  EscapeHatchApiResponse,
  EscapeHatchMode,
  EscapeHatchProviderHealth,
  EscapeHatchState,
} from '../types/warroom'

interface EscapeHatchCardProps {
  summary?: EscapeHatchState
  onRefresh?: () => Promise<void>
}

const MODE_LABEL: Record<EscapeHatchMode, string> = {
  auto: '自动降级',
  'force-fallback': '强制备用',
  pinned: '锁定指定后端',
}

const DEFAULT_PROVIDERS = ['antigravity', 'codex', 'deepseek']

function describeProviderHealth(item: EscapeHatchProviderHealth): string {
  if (item.ok) {
    if (typeof item.onlineSessions === 'number') return `在线会话 ${item.onlineSessions}`
    if (item.model) return item.model
    return '就绪'
  }
  return item.error || item.errorCode || '不可用'
}

export function EscapeHatchCard({ summary, onRefresh }: EscapeHatchCardProps) {
  const [data, setData] = useState<EscapeHatchApiResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [switching, setSwitching] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const loadEscapeHatch = useCallback(async () => {
    setLoading(true)
    try {
      const res = await apiGet<EscapeHatchApiResponse>('/api/escape-hatch')
      setData(res)
    } catch (err) {
      setNotice({
        ok: false,
        text: `读取逃生舱状态失败：${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    apiGet<EscapeHatchApiResponse>('/api/escape-hatch')
      .then((res) => {
        if (!cancelled) setData(res)
      })
      .catch((err) => {
        if (!cancelled) {
          setNotice({
            ok: false,
            text: `读取逃生舱状态失败：${err instanceof Error ? err.message : String(err)}`,
          })
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const status = data?.status ?? summary
  const health = data?.health ?? null
  const mode: EscapeHatchMode = status?.mode ?? data?.config?.mode ?? 'auto'
  const pinnedProvider = status?.pinnedProvider ?? (data?.config?.pinnedProvider || null)
  const activeProvider = health?.activeProvider ?? status?.activeProvider ?? null
  const fallbackActive = Boolean(health?.fallbackActive ?? status?.fallbackActive)
  const inCooldown = Boolean(health?.inCooldown ?? status?.inCooldown)
  const cooldownSec = Math.ceil((health?.cooldownRemainingMs ?? status?.cooldownRemainingMs ?? 0) / 1000)
  const lastPrimaryError = health?.lastPrimaryError ?? status?.lastPrimaryError ?? null
  const fallbackOrder = status?.fallbackOrder ?? data?.config?.fallbackOrder ?? []

  const availableProviders = Array.from(
    new Set(
      [
        health?.primary?.type,
        ...(health?.fallbacks ?? []).map((f) => f.type),
        ...(status?.availableProviders ?? []),
        ...fallbackOrder,
      ].filter((p): p is string => Boolean(p && p.trim()))
    )
  )
  const providerButtons = availableProviders.length > 0 ? availableProviders : DEFAULT_PROVIDERS

  async function handleSwitchMode(nextMode: EscapeHatchMode, targetProvider?: string) {
    const actionKey = nextMode === 'pinned' ? `pinned:${targetProvider}` : nextMode
    setSwitching(actionKey)
    setNotice(null)
    try {
      const payload =
        nextMode === 'pinned'
          ? { mode: 'pinned', pinnedProvider: targetProvider }
          : { mode: nextMode }
      const res = await apiPost<EscapeHatchApiResponse>('/api/escape-hatch', payload)
      setData(res)
      if (onRefresh) await onRefresh()
      setNotice({
        ok: true,
        text:
          nextMode === 'pinned'
            ? `已热切换至锁定后端：${targetProvider}（当前生效：${res.status?.activeProvider || res.health?.activeProvider || targetProvider}）`
            : `已热切换至${MODE_LABEL[nextMode]}（当前生效：${res.status?.activeProvider || res.health?.activeProvider || '探测中'}）`,
      })
    } catch (err) {
      setNotice({
        ok: false,
        text: `切换逃生模式失败：${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setSwitching(null)
    }
  }

  const healthEntries: Array<{ role: string; item: EscapeHatchProviderHealth }> = []
  if (health?.primary) {
    healthEntries.push({ role: '主后端', item: health.primary })
  }
  for (const fb of health?.fallbacks ?? []) {
    healthEntries.push({ role: '备用', item: fb })
  }

  return (
    <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-stone-800">
            <LifeBuoy className="w-4 h-4 text-orange-500" />
            <span>防掉线逃生舱（Escape Hatch）</span>
            <span
              className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${
                fallbackActive
                  ? 'bg-amber-50 text-amber-800 border-amber-200'
                  : 'bg-emerald-50 text-emerald-700 border-emerald-200'
              }`}
            >
              {mode === 'pinned' && pinnedProvider
                ? `${MODE_LABEL.pinned}: ${pinnedProvider}`
                : MODE_LABEL[mode]}
            </span>
          </div>
          <p className="text-xs text-stone-500">
            主通道异常或额度耗尽时可自动降级或手动热切后端，立即生效无需重启。
          </p>
        </div>

        <button
          type="button"
          disabled={loading || Boolean(switching)}
          onClick={() => void loadEscapeHatch()}
          className="px-2.5 py-1.5 rounded-xl border border-stone-200 bg-white hover:bg-stone-50 text-xs text-stone-600 flex items-center gap-1 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>刷新探测</span>
        </button>
      </div>

      {notice && (
        <div
          className={`px-3.5 py-2 rounded-xl text-xs border ${
            notice.ok
              ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
              : 'bg-rose-50 border-rose-200 text-rose-700'
          }`}
        >
          {notice.text}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
        <div className="p-3 rounded-xl bg-stone-50 border border-stone-200/70">
          <div className="text-[11px] text-stone-400 mb-0.5">当前生效后端</div>
          <div className="font-mono font-semibold text-stone-800">
            {activeProvider || (loading ? '探测中...' : '暂无可用后端')}
            {fallbackActive && (
              <span className="ml-1.5 font-sans font-normal text-[10px] px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800">
                降级中
              </span>
            )}
          </div>
        </div>

        <div className="p-3 rounded-xl bg-stone-50 border border-stone-200/70">
          <div className="text-[11px] text-stone-400 mb-0.5">冷却状态</div>
          <div className="font-medium text-stone-700">
            {inCooldown ? `主通道冷却中（剩余 ${cooldownSec}s）` : '正常（无冷却）'}
          </div>
        </div>

        <div className="p-3 rounded-xl bg-stone-50 border border-stone-200/70">
          <div className="text-[11px] text-stone-400 mb-0.5">降级顺位</div>
          <div className="font-mono text-stone-700 truncate">
            {fallbackOrder.length > 0 ? fallbackOrder.join(' → ') : '默认顺位'}
          </div>
        </div>
      </div>

      {lastPrimaryError && (
        <div className="px-3 py-2 rounded-xl bg-amber-50/70 border border-amber-200/70 text-[11px] text-amber-800 flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">最近主通道异常：{lastPrimaryError}</span>
        </div>
      )}

      {healthEntries.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {healthEntries.map(({ role, item }) => (
            <div
              key={`${role}-${item.type}`}
              className={`px-2.5 py-1.5 rounded-xl border text-[11px] flex items-center gap-1.5 ${
                item.ok
                  ? 'bg-emerald-50/70 border-emerald-200 text-emerald-800'
                  : 'bg-rose-50/70 border-rose-200 text-rose-700'
              }`}
            >
              {item.ok ? (
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="text-stone-500">{role}</span>
              <span className="font-mono font-semibold">{item.type}</span>
              <span className="max-w-44 truncate">· {describeProviderHealth(item)}</span>
            </div>
          ))}
        </div>
      )}

      <div className="pt-1 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={Boolean(switching)}
          onClick={() => void handleSwitchMode('auto')}
          className={`px-3 py-1.5 rounded-xl text-xs font-medium border cursor-pointer transition disabled:opacity-50 ${
            mode === 'auto'
              ? 'bg-stone-900 border-stone-900 text-white'
              : 'bg-white border-stone-200 text-stone-700 hover:bg-stone-50'
          }`}
        >
          {switching === 'auto' ? '切换中...' : 'auto（自动降级）'}
        </button>

        <button
          type="button"
          disabled={Boolean(switching)}
          onClick={() => void handleSwitchMode('force-fallback')}
          className={`px-3 py-1.5 rounded-xl text-xs font-medium border cursor-pointer transition disabled:opacity-50 ${
            mode === 'force-fallback'
              ? 'bg-amber-600 border-amber-600 text-white'
              : 'bg-white border-stone-200 text-stone-700 hover:bg-amber-50 hover:border-amber-300'
          }`}
        >
          {switching === 'force-fallback' ? '切换中...' : 'force-fallback（强制备用）'}
        </button>

        <span className="text-stone-300 text-xs select-none">|</span>

        {providerButtons.map((provider) => {
          const isPinnedActive = mode === 'pinned' && pinnedProvider === provider
          const key = `pinned:${provider}`
          return (
            <button
              key={provider}
              type="button"
              disabled={Boolean(switching)}
              onClick={() => void handleSwitchMode('pinned', provider)}
              className={`px-2.5 py-1.5 rounded-xl text-xs font-mono border flex items-center gap-1 cursor-pointer transition disabled:opacity-50 ${
                isPinnedActive
                  ? 'bg-orange-500 border-orange-500 text-white'
                  : 'bg-stone-50 border-stone-200 text-stone-700 hover:bg-orange-50 hover:border-orange-300'
              }`}
            >
              <Pin className="w-3 h-3" />
              <span>{switching === key ? '切换中...' : `pinned:${provider}`}</span>
            </button>
          )
        })}
      </div>
    </section>
  )
}
