import { useEffect, useState } from 'react'
import { Folder, ArrowUp, X, Check, Search, HardDrive } from 'lucide-react'
import { apiGet } from '../lib/api'

interface BrowseResponse {
  ok: boolean
  currentPath: string
  parentPath: string | null
  drives: string[]
  shortcuts: Array<{ label: string; path: string }>
  dirs: Array<{ name: string; path: string }>
  error?: string
}

interface FolderBrowserModalProps {
  initialPath?: string
  onClose: () => void
  onSelect: (selectedPath: string) => void
}

export function FolderBrowserModal({
  initialPath,
  onClose,
  onSelect,
}: FolderBrowserModalProps) {
  const [currentPath, setCurrentPath] = useState(initialPath || '')
  const [parentPath, setParentPath] = useState<string | null>(null)
  const [drives, setDrives] = useState<string[]>([])
  const [shortcuts, setShortcuts] = useState<Array<{ label: string; path: string }>>([])
  const [dirs, setDirs] = useState<Array<{ name: string; path: string }>>([])
  const [filterText, setFilterText] = useState('')
  const [loading, setLoading] = useState(true)
  const [errorText, setErrorText] = useState<string | null>(null)

  async function loadDir(targetPath = '') {
    setLoading(true)
    setErrorText(null)
    try {
      const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : ''
      const res = await apiGet<BrowseResponse>(`/api/workspace/browse${qs}`)
      setCurrentPath(res.currentPath)
      setParentPath(res.parentPath)
      setDrives(res.drives ?? [])
      setShortcuts(res.shortcuts ?? [])
      setDirs(res.dirs ?? [])
      setFilterText('')
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    const qs = initialPath ? `?path=${encodeURIComponent(initialPath)}` : ''
    apiGet<BrowseResponse>(`/api/workspace/browse${qs}`)
      .then((res) => {
        if (cancelled) return
        setCurrentPath(res.currentPath)
        setParentPath(res.parentPath)
        setDrives(res.drives ?? [])
        setShortcuts(res.shortcuts ?? [])
        setDirs(res.dirs ?? [])
        setErrorText(null)
      })
      .catch((err) => {
        if (cancelled) return
        setErrorText(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [initialPath])

  const kw = filterText.trim().toLowerCase()
  const visibleDirs = kw
    ? dirs.filter((d) => d.name.toLowerCase().includes(kw))
    : dirs

  return (
    <div className="fixed inset-0 z-50 bg-stone-900/35 backdrop-blur-[1px] flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl border border-stone-200 shadow-xl w-full max-w-xl max-h-[85vh] flex flex-col overflow-hidden">
        <header className="px-5 py-3.5 border-b border-stone-200/80 flex items-center justify-between bg-[#fafaf9]">
          <div>
            <h3 className="text-sm font-semibold text-stone-800">选择目标工作区文件夹</h3>
            <p className="text-[11px] text-stone-500 mt-0.5">
              双击或点击进入子文件夹，确定后点右下角「选择此目录」
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-lg hover:bg-stone-200/70 flex items-center justify-center text-stone-500 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        <div className="p-4 space-y-3 border-b border-stone-100 bg-stone-50/50">
          {/* 快捷入口与盘符 */}
          <div className="flex flex-wrap items-center gap-1.5">
            {shortcuts.map((s) => (
              <button
                key={s.path}
                type="button"
                onClick={() => void loadDir(s.path)}
                className="px-2.5 py-1 rounded-full text-[11px] bg-amber-50 text-amber-800 border border-amber-200/80 hover:bg-amber-100 cursor-pointer transition"
              >
                {s.label}
              </button>
            ))}
            {drives.map((drv) => (
              <button
                key={drv}
                type="button"
                onClick={() => void loadDir(drv)}
                className="px-2 py-1 rounded-full text-[11px] font-mono bg-white text-stone-600 border border-stone-200 hover:border-amber-300 flex items-center gap-1 cursor-pointer transition"
              >
                <HardDrive className="w-3 h-3 text-stone-400" />
                <span>{drv}</span>
              </button>
            ))}
          </div>

          {/* 当前路径与上一级 */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!parentPath || loading}
              onClick={() => parentPath && void loadDir(parentPath)}
              title="返回上一级目录"
              className="px-2.5 py-1.5 rounded-xl border border-stone-200 bg-white hover:bg-stone-100 text-xs text-stone-700 flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-40"
            >
              <ArrowUp className="w-3.5 h-3.5" />
              <span>上一级</span>
            </button>
            <div
              title={currentPath}
              className="flex-1 min-w-0 rounded-xl border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono text-stone-700 truncate"
            >
              {currentPath || '读取中...'}
            </div>
          </div>

          {/* 子目录过滤 */}
          <div className="flex items-center gap-2 rounded-xl border border-stone-200 bg-white px-3 py-1.5 text-xs text-stone-500">
            <Search className="w-3.5 h-3.5 shrink-0" />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="筛选当前目录下的子文件夹..."
              className="w-full bg-transparent outline-none text-stone-700 placeholder:text-stone-400"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-1 min-h-[220px]">
          {errorText && (
            <div className="px-3 py-2 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700">
              {errorText}
            </div>
          )}
          {loading ? (
            <div className="py-10 text-center text-xs text-stone-400">正在读取目录...</div>
          ) : visibleDirs.length === 0 ? (
            <div className="py-10 text-center text-xs text-stone-400">
              {dirs.length === 0 ? '该目录下没有可展示的子文件夹（可直接选择当前目录）' : '没有匹配的子文件夹'}
            </div>
          ) : (
            visibleDirs.map((d) => (
              <button
                key={d.path}
                type="button"
                onClick={() => void loadDir(d.path)}
                className="w-full px-3 py-2 rounded-xl hover:bg-amber-50/70 border border-transparent hover:border-amber-200/70 flex items-center gap-2.5 text-left text-xs text-stone-700 cursor-pointer transition"
              >
                <Folder className="w-4 h-4 text-amber-500 shrink-0" />
                <span className="font-mono truncate">{d.name}</span>
              </button>
            ))
          )}
        </div>

        <footer className="px-5 py-3 border-t border-stone-200/80 bg-[#fafaf9] flex items-center justify-between gap-3">
          <span className="text-[11px] text-stone-500 truncate font-mono" title={currentPath}>
            将设为：{currentPath}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-xl text-xs text-stone-600 bg-stone-100 hover:bg-stone-200/80 cursor-pointer"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!currentPath || loading}
              onClick={() => onSelect(currentPath)}
              className="px-4 py-1.5 rounded-xl text-xs font-semibold bg-stone-800 text-white hover:bg-stone-700 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Check className="w-3.5 h-3.5" />
              <span>选择此目录</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
