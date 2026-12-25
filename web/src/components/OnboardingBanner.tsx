import { useCallback, useState } from 'react'
import { useAutoClearNotice } from '../hooks/useAutoClearNotice'
import { AlertTriangle, LogOut, Sparkles, Settings2, Terminal, X } from 'lucide-react'
import { apiPost } from '../lib/api'
import type { OnboardingState } from '../types/warroom'

interface OnboardingBannerProps {
  onboarding?: OnboardingState
  onOpenSettings: () => void
  onRefresh: () => Promise<void>
}

const DISMISS_SETUP_KEY = 'warroom_onboarding_dismissed'
const DISMISS_ISSUE_KEY = 'warroom_config_issue_dismissed'

function readDismissedFlag(key: string): boolean {
  try {
    return window.sessionStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

export function OnboardingBanner({ onboarding, onOpenSettings, onRefresh }: OnboardingBannerProps) {
  const [setupDismissed, setSetupDismissed] = useState<boolean>(() => readDismissedFlag(DISMISS_SETUP_KEY))
  const [issueDismissed, setIssueDismissed] = useState<boolean>(() => readDismissedFlag(DISMISS_ISSUE_KEY))
  const [activating, setActivating] = useState(false)
  const [exitingDemo, setExitingDemo] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const clearNotice = useCallback(() => setNotice(null), [])
  useAutoClearNotice(notice, clearNotice)

  if (!onboarding) {
    return null
  }

  function persistDismiss(key: string, setter: (v: boolean) => void) {
    try {
      window.sessionStorage.setItem(key, '1')
    } catch {
      // sessionStorage 不可用时仅在当前组件状态关闭
    }
    setter(true)
  }

  async function handleEnableDemo() {
    setActivating(true)
    setNotice(null)
    try {
      await apiPost('/api/onboarding/demo', {})
      await onRefresh()
      setNotice({
        ok: true,
        text: '已进入离线 Demo 独立体验环境（Planner / Coder / Reviewer · 锁定 L0 沙箱），真实配置未受任何改动！',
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

  async function handleExitDemo() {
    setExitingDemo(true)
    setNotice(null)
    try {
      await apiPost('/api/onboarding/demo/exit', {})
      await onRefresh()
    } catch (err) {
      setNotice({
        ok: false,
        text: `退出离线 Demo 失败：${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setExitingDemo(false)
    }
  }

  if (onboarding.demoMode) {
    return (
      <section className="shrink-0 bg-emerald-50/95 border-b border-emerald-200/80 px-4 py-2.5 text-stone-800">
        <div className="max-w-6xl mx-auto flex flex-col md:flex-row md:items-center justify-between gap-2.5">
          <div className="flex items-start gap-2 min-w-0">
            <Sparkles className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-emerald-950">
                离线 Demo 独立体验环境运行中（Planner / Coder / Reviewer · 锁定 L0 纯文本沙箱）
              </div>
              <p className="text-[11px] text-emerald-800/90 mt-0.5">
                真实团队名册与密钥文件保持原封未动且已暂停真实调度，可随时一键退出并恢复原有配置。
              </p>
              {notice && !notice.ok && (
                <p className="text-[11px] text-rose-700 mt-1">{notice.text}</p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onOpenSettings}
              className="px-2.5 py-1 rounded-lg border border-emerald-300/80 bg-white hover:bg-emerald-50 text-emerald-900 text-xs font-medium cursor-pointer transition"
            >
              配置真实模型
            </button>
            <button
              type="button"
              disabled={exitingDemo}
              onClick={() => void handleExitDemo()}
              className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50 transition"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>{exitingDemo ? '正在恢复...' : '退出 Demo 恢复真实团队'}</span>
            </button>
          </div>
        </div>
      </section>
    )
  }

  if (!onboarding.needsSetup && onboarding.configIssue) {
    if (issueDismissed) return null
    const missing = onboarding.missingConfigMembers ?? []
    const noUsable = onboarding.hasUsableMember === false
    return (
      <section className="shrink-0 bg-sky-50/95 border-b border-sky-200/80 px-4 py-2.5 text-stone-800">
        <div className="max-w-6xl mx-auto flex flex-col md:flex-row md:items-center justify-between gap-2.5">
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-sky-600 shrink-0 mt-0.5" />
            <div className="min-w-0 space-y-1">
              <div className="text-xs font-semibold text-sky-950">
                {noUsable
                  ? '已配置的团队成员缺少必要凭据或本地运行环境'
                  : '部分已启用成员缺少必要配置（其余可用成员可正常运行）'}
              </div>
              {missing.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {missing.map((m) => (
                    <span
                      key={m.id}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-sky-200/90 text-[11px] text-stone-700"
                    >
                      <span className="font-medium text-stone-900">{m.displayName}</span>
                      <span className="text-stone-400">({m.driver})</span>
                      <span className="text-sky-700">：{m.hint}</span>
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-[11px] text-sky-900/80">
                  当前名册中的所有成员均已停用，请在设置中启用至少一位成员。
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={activating}
              onClick={() => void handleEnableDemo()}
              className="px-2.5 py-1 rounded-lg border border-sky-300/80 bg-white hover:bg-sky-50 text-sky-900 text-xs font-medium cursor-pointer disabled:opacity-50 transition"
            >
              {activating ? '切换中...' : '离线 Demo 体验'}
            </button>
            <button
              type="button"
              onClick={onOpenSettings}
              className="px-3 py-1 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-medium cursor-pointer transition"
            >
              前往设置补全配置
            </button>
            <button
              type="button"
              onClick={() => persistDismiss(DISMISS_ISSUE_KEY, setIssueDismissed)}
              className="px-2 py-1 rounded-lg border border-sky-200 bg-white/80 hover:bg-white text-[11px] text-sky-900 flex items-center gap-1 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              <span>本会话隐藏</span>
            </button>
          </div>
        </div>
      </section>
    )
  }

  if (!onboarding.needsSetup || setupDismissed) {
    return null
  }

  function handleDismiss() {
    persistDismiss(DISMISS_SETUP_KEY, setSetupDismissed)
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
