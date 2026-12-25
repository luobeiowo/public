import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { fetchAuthorizedModels, type FetchModelsParams } from '../lib/models'

const CUSTOM_SENTINEL = '__custom__'

interface ModelSelectInputProps {
  value: string
  onChange: (nextModel: string) => void
  placeholder?: string
  disabled?: boolean
  className?: string
  fetchConfig?: FetchModelsParams
  canFetch?: boolean
  disabledFetchHint?: string
}

export function ModelSelectInput({
  value,
  onChange,
  placeholder = '输入模型型号',
  disabled = false,
  className = '',
  fetchConfig,
  canFetch = false,
  disabledFetchHint = '需先配置 API Key 才能拉取',
}: ModelSelectInputProps) {
  const [models, setModels] = useState<string[]>([])
  const [fetching, setFetching] = useState(false)
  const [fetchHint, setFetchHint] = useState<{ ok: boolean; text: string } | null>(null)
  const [forceCustom, setForceCustom] = useState(false)

  const hasFetchedList = models.length > 0
  const isInList = models.includes(value)
  const showManualInput = !hasFetchedList || forceCustom || (Boolean(value.trim()) && !isInList)

  async function handleFetch() {
    if (!fetchConfig || !canFetch || fetching) return
    setFetching(true)
    setFetchHint(null)
    try {
      const list = await fetchAuthorizedModels(fetchConfig)
      if (list.length === 0) {
        setFetchHint({ ok: false, text: '接口返回了空的模型列表，请手动填写' })
      } else {
        setModels(list)
        setForceCustom(false)
        setFetchHint({ ok: true, text: `已拉取 ${list.length} 个可用模型` })
      }
    } catch (err) {
      setFetchHint({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setFetching(false)
    }
  }

  return (
    <div className={`space-y-1.5 ${className}`}>
      <div className="flex items-center gap-1.5">
        {hasFetchedList ? (
          <select
            value={showManualInput ? CUSTOM_SENTINEL : value}
            disabled={disabled}
            onChange={(e) => {
              const next = e.target.value
              if (next === CUSTOM_SENTINEL) {
                setForceCustom(true)
              } else {
                setForceCustom(false)
                onChange(next)
              }
            }}
            className="flex-1 min-w-0 rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs font-mono outline-none focus:border-amber-400 disabled:bg-stone-100 disabled:opacity-60"
          >
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
            <option value={CUSTOM_SENTINEL}>手动填写其他型号...</option>
          </select>
        ) : (
          <input
            type="text"
            value={value}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            className="flex-1 min-w-0 rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400 disabled:opacity-50"
          />
        )}

        {fetchConfig && (
          <button
            type="button"
            disabled={disabled || !canFetch || fetching}
            title={canFetch ? '从已授权接口拉取可用模型列表' : disabledFetchHint}
            onClick={() => void handleFetch()}
            className="px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-[11px] text-stone-700 inline-flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
          >
            <RefreshCw className={`w-3 h-3 ${fetching ? 'animate-spin' : ''}`} />
            <span>{fetching ? '拉取中' : '拉取模型'}</span>
          </button>
        )}
      </div>

      {hasFetchedList && showManualInput && (
        <input
          type="text"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400 disabled:opacity-50"
        />
      )}

      {fetchHint && (
        <p className={`text-[11px] ${fetchHint.ok ? 'text-emerald-700' : 'text-rose-600'}`}>
          {fetchHint.text}
        </p>
      )}
    </div>
  )
}
