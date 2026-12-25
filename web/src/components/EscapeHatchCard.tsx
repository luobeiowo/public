import { useCallback, useEffect, useState } from 'react'
import { LifeBuoy, RefreshCw, CheckCircle2, AlertTriangle, Pin } from 'lucide-react'
import { apiGet, apiPost } from '../lib/api'
import { useAutoClearNotice } from '../hooks/useAutoClearNotice'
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
  auto: '自动替补',
  'force-fallback': '暂时用备用',
  pinned: '固定使用',
}

const PROVIDER_DISPLAY: Record<string, string> = {
  antigravity: '主脑',
  codex: 'Codex',
  deepseek: 'DeepSeek',
}

const DEFAULT_PROVIDERS = ['antigravity', 'codex', 'deepseek']

function formatProviderName(id: string | null | undefined): string {
  if (!id) return ''
  const key = id.trim().toLowerCase()
  return PROVIDER_DISPLAY[key] || id
}

function describeProviderHealth(item: EscapeHatchProviderHealth): string {
  if (item.ok) {
    if (typeof item.onlineSessions === 'number') return item.onlineSessions > 0 ? '在线' : '未连接'
    if (item.model) return item.model
    return '可用'
  }
  return '暂不可用'
}

export function EscapeHatchCard({ summary, onRefresh }: EscapeHatchCardProps) {
  const [data, setData] = useState<EscapeHatchApiResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [switching, setSwitching] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const clearNotice = useCallback(() => setNotice(null), [])
  useAutoClearNotice(notice, clearNotice)

  const loadEscapeHatch = useCallback(async () => {
    setLoading(true)
    try {
      const res = await apiGet<EscapeHatchApiResponse>('/api/escape-hatch')
      setData(res)
    } catch (err) {
      setNotice({
        ok: false,
        text: `刷新状态失败：${err instanceof Error ? err.message : String(err)}`,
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
            text: `刷新状态失败：${err instanceof Error ? err.message : String(err)}`,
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
      const currentName = formatProviderName(res.status?.activeProvider || res.health?.activeProvider || targetProvider)
      setNotice({
        ok: true,
        text:
          nextMode === 'pinned'
            ? `已固定只用「${formatProviderName(targetProvider)}」`
            : `已切换为「${MODE_LABEL[nextMode]}」${currentName ? `，当前由 ${currentName} 接管` : ''}`,
      })
    } catch (err) {
      setNotice({
        ok: false,
        text: `切换失败：${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setSwitching(null)
    }
  }

  const healthEntries: Array<{ role: string; item: EscapeHatchProviderHealth }> = []
  if (health?.primary) {
    healthEntries.push({ role: '主力', item: health.primary })
  }
  for (const fb of health?.fallbacks ?? []) {
    healthEntries.push({ role: '备用', item: fb })
  }

  return (
    <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-3.5">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-stone-800">
            <LifeBuoy className="w-4 h-4 text-orange-500" />
            <span>断线自动替补</span>
            <span
              className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${
                fallbackActive
                  ? 'bg-amber-50 text-amber-800 border-amber-200'
                  : 'bg-emerald-50 text-emerald-700 border-emerald-200'
              }`}
            >
              {mode === 'pinned' && pinnedProvider
                ? `只用 ${formatProviderName(pinnedProvider)}`
                : MODE_LABEL[mode]}
            </span>
          </div>
          <p className="text-xs text-stone-500">
            主力掉线或没额度时，自动让备用成员顶上；点下方按钮可随时切换，不用重启。
          </p>
        </div>

        <button
          type="button"
          disabled={loading || Boolean(switching)}
          onClick={() => void loadEscapeHatch()}
          className="px-2.5 py-1.5 rounded-xl border border-stone-200 bg-white hover:bg-stone-50 text-xs text-stone-600 flex items-center gap-1 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>刷新状态</span>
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

      {/* 精简状态条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-stone-50 border border-stone-200/70 text-xs">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-stone-500">当前值班：</span>
          <span className="font-semibold text-stone-800">
            {activeProvider ? formatProviderName(activeProvider) : loading ? '检测中...' : '暂无可用成员'}
          </span>
          {fallbackActive && (
            <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800">
              备用顶班中
            </span>
          )}
          {inCooldown && (
            <span className="text-[11px] text-stone-500">· 主力休息中（{cooldownSec}s 后重连）</span>
          )}
        </div>

        {healthEntries.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {healthEntries.map(({ role, item }) => (
              <span
                key={`${role}-${item.type}`}
                title={item.ok ? `${role} ${formatProviderName(item.type)} 正常` : item.error || '暂不可用'}
                className={`px-2 py-0.5 rounded-lg border text-[11px] inline-flex items-center gap-1 ${
                  item.ok
                    ? 'bg-emerald-50/70 border-emerald-200 text-emerald-800'
                    : 'bg-stone-100 border-stone-200 text-stone-500'
                }`}
              >
                {item.ok ? (
                  <CheckCircle2 className="w-3 h-3 shrink-0" />
                ) : (
                  <AlertTriangle className="w-3 h-3 shrink-0 text-amber-500" />
                )}
                <span>{role}</span>
                <span className="font-medium">{formatProviderName(item.type)}</span>
                <span className="opacity-75">· {describeProviderHealth(item)}</span>
              </span>
            ))}
          </div>
        )}
      </div>

      {lastPrimaryError && (
        <div className="px-3 py-2 rounded-xl bg-amber-50/70 border border-amber-200/70 text-[11px] text-amber-800 flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">上次主力异常：{lastPrimaryError}</span>
        </div>
      )}

      {/* 大白话模式切换 */}
      <div className="pt-0.5 flex flex-wrap items-center gap-2">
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
          {switching === 'auto' ? '切换中...' : '自动替补（推荐）'}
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
          {switching === 'force-fallback' ? '切换中...' : '暂时用备用'}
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
              className={`px-2.5 py-1.5 rounded-xl text-xs border flex items-center gap-1 cursor-pointer transition disabled:opacity-50 ${
                isPinnedActive
                  ? 'bg-orange-500 border-orange-500 text-white'
                  : 'bg-stone-50 border-stone-200 text-stone-700 hover:bg-orange-50 hover:border-orange-300'
              }`}
            >
              <Pin className="w-3 h-3" />
              <span>{switching === key ? '切换中...' : `只用 ${formatProviderName(provider)}`}</span>
            </button>
          )
        })}
      </div>
    </section>
  )
}
