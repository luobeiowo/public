import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, RefreshCw } from 'lucide-react'
import { fetchAuthorizedModels, type FetchModelsParams } from '../lib/models'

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
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)

  const hasFetchedList = models.length > 0
  const trimmedValue = value.trim()
  const isExactMatch = models.includes(trimmedValue)
  const filteredModels =
    !trimmedValue || isExactMatch
      ? models
      : models.filter((m) => m.toLowerCase().includes(trimmedValue.toLowerCase()))

  useEffect(() => {
    if (!open) return
    function handleOutsideClick(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutsideClick)
    return () => document.removeEventListener('mousedown', handleOutsideClick)
  }, [open])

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
        if (!trimmedValue) {
          onChange(list[0])
        }
        setOpen(true)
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
    <div ref={containerRef} className={`space-y-1.5 ${className}`}>
      <div className="flex items-center gap-1.5">
        <div className="relative flex-1 min-w-0">
          <input
            type="text"
            value={value}
            disabled={disabled}
            onFocus={() => {
              if (hasFetchedList) setOpen(true)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setOpen(false)
            }}
            onChange={(e) => {
              onChange(e.target.value)
              if (hasFetchedList) setOpen(true)
            }}
            placeholder={placeholder}
            className={`w-full rounded-lg border border-stone-200 bg-white py-1.5 text-xs font-mono outline-none focus:border-amber-400 disabled:bg-stone-100 disabled:opacity-60 ${
              hasFetchedList ? 'pl-3 pr-7' : 'px-3'
            }`}
          />

          {hasFetchedList && (
            <button
              type="button"
              disabled={disabled}
              tabIndex={-1}
              title={open ? '收起模型列表' : '展开已拉取的模型列表'}
              onClick={() => setOpen((prev) => !prev)}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded text-stone-400 hover:text-stone-700 cursor-pointer disabled:opacity-40"
            >
              <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
            </button>
          )}

          {hasFetchedList && open && !disabled && (
            <div className="absolute left-0 right-0 top-full mt-1 z-30 max-h-56 overflow-y-auto rounded-xl border border-stone-200 bg-white shadow-lg py-1">
              {filteredModels.length === 0 ? (
                <div className="px-3 py-2 text-[11px] text-stone-400">
                  未匹配到包含「{trimmedValue}」的型号，可直接保留当前手动输入
                </div>
              ) : (
                filteredModels.map((m) => {
                  const selected = m === trimmedValue
                  return (
                    <button
                      key={m}
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        onChange(m)
                        setOpen(false)
                      }}
                      className={`w-full px-3 py-1.5 text-left text-xs font-mono flex items-center justify-between gap-2 cursor-pointer transition ${
                        selected
                          ? 'bg-amber-50 text-amber-900 font-semibold'
                          : 'text-stone-700 hover:bg-stone-50'
                      }`}
                    >
                      <span className="truncate">{m}</span>
                      {selected && <Check className="w-3.5 h-3.5 text-orange-500 shrink-0" />}
                    </button>
                  )
                })
              )}
            </div>
          )}
        </div>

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

      {fetchHint && (
        <p className={`text-[11px] ${fetchHint.ok ? 'text-emerald-700' : 'text-rose-600'}`}>
          {fetchHint.text}
        </p>
      )}
    </div>
  )
}
