import { useCallback, useState } from 'react'
import { useAutoClearNotice } from '../hooks/useAutoClearNotice'
import { Sparkles, Settings2, Terminal, X } from 'lucide-react'
import { apiPost } from '../lib/api'
import type { OnboardingState } from '../types/warroom'

interface OnboardingBannerProps {
  onboarding?: OnboardingState
  onOpenSettings: () => void
  onRefresh: () => Promise<void>
}

const DISMISS_STORAGE_KEY = 'warroom_onboarding_dismissed'

function readDismissedFlag(): boolean {
  try {
    return window.sessionStorage.getItem(DISMISS_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function OnboardingBanner({ onboarding, onOpenSettings, onRefresh }: OnboardingBannerProps) {
  const [dismissed, setDismissed] = useState<boolean>(readDismissedFlag)
  const [activating, setActivating] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const clearNotice = useCallback(() => setNotice(null), [])
  useAutoClearNotice(notice, clearNotice)

  if (!onboarding?.needsSetup || dismissed) {
    return null
  }

  function handleDismiss() {
    try {
      window.sessionStorage.setItem(DISMISS_STORAGE_KEY, '1')
    } catch {
      // sessionStorage 不可用时仅在当前组件状态关闭
    }
    setDismissed(true)
  }

  async function handleEnableDemo() {
    setActivating(true)
    setNotice(null)
    try {
      await apiPost('/api/onboarding/demo', {})
      await onRefresh()
      setNotice({
        ok: true,
        text: '已启用离线 Demo 体验团队（planner / coder / reviewer，固定锁定 L0 沙箱），现在即可在主群发消息体验接龙！',
      })
    } catch (err) {
      setNotice({
        ok: false,
        text: `启用离线 Demo 失败：${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setActivating(false)
    }
  }

  return (
    <section className="shrink-0 bg-amber-50/95 border-b border-amber-200/80 px-4 py-3.5 text-stone-800">
      <div className="max-w-6xl mx-auto space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-amber-950">欢迎来到人机工作室（首次启动向导）</h2>
            <p className="text-xs text-amber-800/90 mt-0.5">
              检测到当前为全新空环境（尚未配置 API Key 或团队名册）。请选择任一方式快速开始：
            </p>
          </div>
          <button
            type="button"
            onClick={handleDismiss}
            className="px-2.5 py-1 rounded-lg border border-amber-300/70 bg-white/80 hover:bg-white text-[11px] text-amber-900 flex items-center gap-1 shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
            <span>稍后再说</span>
          </button>
        </div>

        {notice && (
          <div
            className={`px-3 py-2 rounded-xl text-xs border ${
              notice.ok
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-rose-50 border-rose-200 text-rose-700'
            }`}
          >
            {notice.text}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          <div className="p-3 rounded-xl bg-white border border-amber-200/80 shadow-xs flex flex-col justify-between gap-2.5">
            <div className="space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-stone-800">
                <Sparkles className="w-3.5 h-3.5 text-orange-500" />
                <span>方式 A（零 Key 秒体验）</span>
              </div>
              <p className="text-[11px] text-stone-500 leading-relaxed">
                立即加载 3 位离线 Demo 演示成员（锁定 L0 纯文本沙箱），零外部请求跑通群聊接龙与白板更新。
              </p>
            </div>
            <button
              type="button"
              disabled={activating}
              onClick={() => void handleEnableDemo()}
              className="w-full px-3 py-1.5 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-xs font-medium cursor-pointer disabled:opacity-50 transition"
            >
              {activating ? '正在启用...' : '启用离线 Demo 体验'}
            </button>
          </div>

          <div className="p-3 rounded-xl bg-white border border-amber-200/80 shadow-xs flex flex-col justify-between gap-2.5">
            <div className="space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-stone-800">
                <Settings2 className="w-3.5 h-3.5 text-orange-500" />
                <span>方式 B（接入自己的模型）</span>
              </div>
              <p className="text-[11px] text-stone-500 leading-relaxed">
                前往设置面板填写 DeepSeek / OpenAI-Compat / Ollama 本地模型配置，并导入中性示例团队。
              </p>
            </div>
            <button
              type="button"
              onClick={onOpenSettings}
              className="w-full px-3 py-1.5 rounded-lg border border-stone-200 bg-stone-50 hover:bg-stone-100 text-stone-800 text-xs font-medium cursor-pointer transition"
            >
              前往设置面板
            </button>
          </div>

          <div className="p-3 rounded-xl bg-white border border-amber-200/80 shadow-xs flex flex-col justify-between gap-2.5">
            <div className="space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-stone-800">
                <Terminal className="w-3.5 h-3.5 text-orange-500" />
                <span>方式 C（命令行初始化）</span>
              </div>
              <p className="text-[11px] text-stone-500 leading-relaxed">
                使用零依赖 Node 脚本生成模板配置文件（不会覆盖已有配置）：
              </p>
            </div>
            <pre className="rounded-lg bg-stone-900 text-stone-100 px-2.5 py-1.5 text-[11px] font-mono overflow-x-auto leading-snug">
              {'npm run init\nnpm start'}
            </pre>
          </div>
        </div>
      </div>
    </section>
  )
}
