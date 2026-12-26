import { useState } from 'react'
import {
  MessageSquare,
  ShieldCheck,
  KanbanSquare,
  ClipboardList,
  Settings,
  OctagonX,
  RotateCw,
  Power,
} from 'lucide-react'
import { apiPost, isContextChangedError } from './lib/api'
import { useWarroomStream } from './hooks/useWarroomStream'
import { SettingsPanel } from './components/SettingsPanel'
import { AuthCenterPanel } from './components/AuthCenterPanel'
import { ChatWorkspace } from './components/ChatWorkspace'
import { TaskBoardPanel } from './components/TaskBoardPanel'
import { BlackboardPanel } from './components/BlackboardPanel'
import { AvatarBadge } from './components/AvatarBadge'
import { EditProfileModal } from './components/EditProfileModal'
import { OnboardingBanner } from './components/OnboardingBanner'

export default function App() {
  const [activeTab, setActiveTab] = useState<'chat' | 'auth' | 'tasks' | 'board' | 'settings'>('chat')
  const [editingBossOpen, setEditingBossOpen] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [shuttingDown, setShuttingDown] = useState(false)
  const [shutdownDone, setShutdownDone] = useState(false)
  const [drafts, setDrafts] = useState<{ real: string; demoContextId: string; demo: string }>({
    real: '',
    demoContextId: '',
    demo: '',
  })
  const { state, connected, snapshotFresh, activePort, errorMsg, setErrorMsg, refreshState, retryConnect } = useWarroomStream({ paused: restarting })

  const runtimeMode = state?.runtime?.mode ?? 'web'
  const contextId = state?.runtime?.contextId ?? ''
  const contextMode: 'real' | 'demo' =
    state?.runtime?.contextMode ?? (state?.onboarding?.demoMode ? 'demo' : 'real')
  const isForcedDemo = Boolean(state?.runtime?.forcedDemo || state?.onboarding?.forcedDemo)
  const isDemo = contextMode === 'demo' || Boolean(state?.onboarding?.demoMode) || isForcedDemo
  const activeDraftText =
    contextMode === 'demo'
      ? (drafts.demoContextId === contextId ? drafts.demo : '')
      : drafts.real
  const handleDraftChange = (nextText: string) => {
    if (contextMode === 'demo') {
      setDrafts((prev) => ({ ...prev, demoContextId: contextId, demo: nextText }))
    } else {
      setDrafts((prev) => ({ ...prev, real: nextText }))
    }
  }
  const portLabel = activePort ? `（端口 ${activePort}）` : ''

  const roster = state?.kernel?.adapterRoster ?? []
  const bossAgent = state?.agents?.find((a) => a.id === 'boss')
  const bossProfile = state?.settings?.agentProfiles?.boss
  const bossName = bossProfile?.displayName || bossAgent?.display_name || '老大'
  const bossEmoji = bossProfile?.emoji || bossAgent?.emoji || '👑'
  const bossAvatarUrl = bossProfile?.avatarUrl || bossAgent?.avatar_url || ''
  const bossRole = bossProfile?.role || bossAgent?.role || '最高指挥官'
  const bossPersona = bossProfile?.persona || ''
  const emergencyStopped = Boolean(state?.kernel?.circuitBreaker?.emergencyStopped)
  const pendingApprovalCount = (state?.kernel?.approvals ?? []).filter(
    (a) => !a.status || a.status === 'pending'
  ).length

  async function handleEmergencyStop() {
    const actionContextId = contextId
    const promptMsg = isDemo
      ? '确认停止当前离线演示轮次 (/stop)？（仅中止演示生成，不影响正式工作区权限）'
      : '确认触发全局急停 (/stop)？将立刻中止正在进行的回复并收回全员权限！'
    if (!window.confirm(promptMsg)) return
    try {
      await apiPost('/api/stop', {}, { contextId: actionContextId })
      await refreshState()
    } catch (err) {
      if (isContextChangedError(err)) {
        setErrorMsg('工作区模式已切换，急停未执行，已为你刷新最新状态。')
        await refreshState()
      } else {
        setErrorMsg(`急停请求失败：${String(err)}`)
      }
    }
  }

  async function handleRestartServer() {
    if (restarting) return
    if (!window.confirm(`确认重启本地后端服务${portLabel}并刷新页面？（约 2~3 秒后自动重连，不会弹出黑框）`)) return
    const prevBootId = state?.runtime?.bootId ?? null
    setRestarting(true)
    setErrorMsg(null)
    try {
      const res = await apiPost<{ ok?: boolean; mode?: 'desktop' | 'web'; bootId?: string }>('/api/restart', {})
      const effectiveMode = res?.mode ?? runtimeMode
      if (effectiveMode === 'desktop') {
        // 桌面端由 Tauri BackendManager 接管退出码 75 并导航至新动态端口，不再盲轮询旧端口
        await new Promise((r) => window.setTimeout(r, 15000))
        setErrorMsg('桌面端后端重启耗时较长，如未自动恢复请点击重试或重启桌面应用。')
        setRestarting(false)
        return
      }
      await new Promise((r) => window.setTimeout(r, 900))
      for (let i = 0; i < 24; i++) {
        try {
          const healthRes = await fetch('/api/health', { cache: 'no-store' })
          if (healthRes.ok) {
            const health = (await healthRes.json()) as { ok?: boolean; ready?: boolean; bootId?: string }
            if (health.ok && health.ready && health.bootId && (!prevBootId || health.bootId !== prevBootId)) {
              window.location.reload()
              return
            }
          }
        } catch {
          // 等待新进程完成端口监听
        }
        await new Promise((r) => window.setTimeout(r, 500))
      }
      setErrorMsg('后端服务重启耗时较长，请稍后手动刷新页面。')
      setRestarting(false)
    } catch (err) {
      setErrorMsg(`重启服务失败：${String(err)}`)
      setRestarting(false)
    }
  }

  async function handleShutdownServer() {
    if (shuttingDown || shutdownDone) return
    if (!window.confirm(`确认关闭本地后端服务${portLabel}？关闭后页面将断开连接，下次重新启动即可。`)) return
    setShuttingDown(true)
    setErrorMsg(null)
    try {
      await apiPost('/api/shutdown', {})
      setShutdownDone(true)
    } catch (err) {
      setErrorMsg(`关闭服务失败：${String(err)}`)
    } finally {
      setShuttingDown(false)
    }
  }

  return (
    <div className="h-[100dvh] w-screen overflow-hidden flex flex-col md:flex-row bg-[#f6f6f5] text-stone-800 select-none">
      {/* ================= 第 1 栏：桌面端极窄图标导航 ================= */}
      <aside className="hidden md:flex w-14 bg-[#f0efec] border-r border-stone-200/80 flex-col items-center justify-between py-4 shrink-0">
        <div className="flex flex-col items-center gap-3">
          <button
            type="button"
            title={isDemo ? `${bossName}（离线演示模式不可修改正式资料）` : `${bossName} · 我的个人资料与头像（点击编辑）`}
            onClick={() => {
              if (!isDemo) setEditingBossOpen(true)
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              if (!isDemo) setEditingBossOpen(true)
            }}
            className={`rounded-full ring-2 ring-transparent transition ${
              isDemo ? 'opacity-80 cursor-default' : 'hover:ring-orange-400 cursor-pointer'
            }`}
          >
            <AvatarBadge
              avatarUrl={bossAvatarUrl}
              fallbackText={bossEmoji}
              fallbackClass="bg-stone-700 text-white"
              sizeClass="w-9 h-9 text-base shadow-xs"
              alt={bossName}
            />
          </button>
          <div className="w-6 h-px bg-stone-300/70" />

          <button
            title="聊天"
            onClick={() => setActiveTab('chat')}
            className={`w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer transition ${
              activeTab === 'chat' ? 'bg-orange-500 text-white shadow-sm' : 'text-stone-500 hover:bg-stone-200/70'
            }`}
          >
            <MessageSquare className="w-5 h-5" />
          </button>

          <button
            title="授权中心与安全熔断"
            onClick={() => setActiveTab('auth')}
            className={`relative w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer transition ${
              activeTab === 'auth' ? 'bg-orange-500 text-white shadow-sm' : 'text-stone-500 hover:bg-stone-200/70'
            }`}
          >
            <ShieldCheck className="w-5 h-5" />
            {(pendingApprovalCount > 0 || emergencyStopped) && (
              <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-rose-500" />
            )}
          </button>

          <button
            title="任务看板"
            onClick={() => setActiveTab('tasks')}
            className={`w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer transition ${
              activeTab === 'tasks' ? 'bg-orange-500 text-white shadow-sm' : 'text-stone-500 hover:bg-stone-200/70'
            }`}
          >
            <KanbanSquare className="w-5 h-5" />
          </button>

          <button
            title="公共白板"
            onClick={() => setActiveTab('board')}
            className={`w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer transition ${
              activeTab === 'board' ? 'bg-orange-500 text-white shadow-sm' : 'text-stone-500 hover:bg-stone-200/70'
            }`}
          >
            <ClipboardList className="w-5 h-5" />
          </button>
        </div>

        <div className="flex flex-col items-center gap-2.5">
          <button
            type="button"
            disabled={restarting || shuttingDown || shutdownDone}
            title={restarting ? '正在重启后端服务，请稍候...' : '重启后端服务并刷新页面'}
            onClick={() => void handleRestartServer()}
            className={`w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer transition disabled:opacity-50 ${
              restarting
                ? 'bg-amber-100 text-amber-700'
                : 'text-stone-500 hover:bg-amber-100 hover:text-amber-700'
            }`}
          >
            <RotateCw className={`w-4 h-4 ${restarting ? 'animate-spin' : ''}`} />
          </button>

          <button
            type="button"
            disabled={shuttingDown || shutdownDone}
            title={shutdownDone ? '后端服务已关闭' : '关闭后端服务（聊完直接安全退出）'}
            onClick={() => void handleShutdownServer()}
            className={`w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer transition disabled:opacity-50 ${
              shutdownDone
                ? 'bg-stone-200 text-stone-400'
                : 'text-stone-500 hover:bg-rose-100 hover:text-rose-600'
            }`}
          >
            <Power className="w-4 h-4" />
          </button>

          <button
            title={emergencyStopped ? '已处于急停状态（点进授权中心复位）' : '全局急停 (/stop)'}
            onClick={emergencyStopped ? () => setActiveTab('auth') : handleEmergencyStop}
            className={`w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer transition ${
              emergencyStopped ? 'bg-rose-500 text-white animate-pulse' : 'text-rose-500 hover:bg-rose-100'
            }`}
          >
            <OctagonX className="w-5 h-5" />
          </button>

          <button
            title="设置"
            onClick={() => setActiveTab('settings')}
            className={`w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer transition ${
              activeTab === 'settings' ? 'bg-orange-500 text-white shadow-sm' : 'text-stone-500 hover:bg-stone-200/70'
            }`}
          >
            <Settings className="w-5 h-5" />
          </button>
        </div>
      </aside>

      {restarting && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-xl bg-amber-50 border border-amber-300 text-amber-800 text-xs font-medium shadow-md flex items-center gap-2">
          <RotateCw className="w-3.5 h-3.5 animate-spin" />
          <span>
            {runtimeMode === 'desktop'
              ? `正在重启桌面端后端服务${portLabel}，桌面宿主将自动切换到新实例...`
              : `正在重启本地后端服务${portLabel}，约 2~3 秒后自动刷新重连...`}
          </span>
        </div>
      )}

      {shutdownDone && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-xl bg-stone-900 text-white text-xs font-medium shadow-md flex items-center gap-2">
          <Power className="w-3.5 h-3.5 text-rose-400" />
          <span>后端服务已安全关闭，现在可以直接关闭此页面。</span>
        </div>
      )}

      {/* ================= 主内容区 ================= */}
      <div className="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden">
        <OnboardingBanner
          onboarding={state?.onboarding}
          demoMode={isDemo}
          forcedDemo={isForcedDemo}
          onOpenSettings={() => setActiveTab('settings')}
          onRefresh={refreshState}
        />
        <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden">
          {/* 聊天页保活，按 contextId 隔离实例防止跨环境缓存/分页/引用串写 */}
        <div className={activeTab === 'chat' ? 'flex flex-1 min-w-0 min-h-0' : 'hidden'}>
          <ChatWorkspace
            key={contextId || 'boot'}
            state={state}
            connected={connected}
            snapshotFresh={snapshotFresh}
            activePort={activePort}
            errorMsg={errorMsg}
            draftText={activeDraftText}
            onDraftChange={handleDraftChange}
            onRefresh={refreshState}
            onRetryConnect={retryConnect}
          />
        </div>

        {activeTab === 'auth' && (
          <AuthCenterPanel
            roster={roster}
            agents={state?.agents ?? []}
            grants={state?.kernel?.grants ?? []}
            approvals={state?.kernel?.approvals ?? []}
            workspaceRoot={state?.kernel?.workspaceRoot ?? ''}
            workspaceDirs={state?.kernel?.workspaceDirs ?? []}
            emergencyStopped={emergencyStopped}
            budget={state?.kernel?.circuitBreaker}
            emergencyReason={state?.kernel?.circuitBreaker?.emergencyReason ?? ''}
            contextId={contextId}
            isDemo={isDemo}
            onEmergencyStop={handleEmergencyStop}
            onRefresh={refreshState}
          />
        )}

        {activeTab === 'tasks' && (
          <TaskBoardPanel
            tasks={state?.tasks ?? []}
            agents={state?.agents ?? []}
            contextId={contextId}
            isDemo={isDemo}
            onRefresh={refreshState}
          />
        )}

        {activeTab === 'board' && (
          <BlackboardPanel
            key={contextId || 'boot'}
            blackboard={state?.kernel?.blackboard}
            contextId={contextId}
            isDemo={isDemo}
            onRefresh={refreshState}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsPanel
            settings={state?.settings}
            roster={state?.roster}
            escapeHatch={state?.escapeHatch}
            contextId={contextId}
            isDemo={isDemo}
            onRefresh={refreshState}
          />
        )}
        </div>
      </div>

      {/* ================= 移动端底部微信风 Tab 栏 ================= */}
      <nav className="md:hidden shrink-0 bg-white/95 border-t border-stone-200/80 grid grid-cols-5 px-1 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]">
        {(
          [
            { id: 'chat', label: '聊天', icon: MessageSquare },
            { id: 'auth', label: '授权', icon: ShieldCheck, dot: pendingApprovalCount > 0 || emergencyStopped },
            { id: 'tasks', label: '任务', icon: KanbanSquare },
            { id: 'board', label: '白板', icon: ClipboardList },
            { id: 'settings', label: '设置', icon: Settings },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon
          const active = activeTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`relative flex flex-col items-center justify-center gap-0.5 py-1.5 rounded-xl text-[11px] cursor-pointer transition ${
                active ? 'text-orange-600 font-semibold' : 'text-stone-500'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span>{tab.label}</span>
              {'dot' in tab && tab.dot && (
                <span className="absolute top-1.5 right-5 w-2 h-2 rounded-full bg-rose-500" />
              )}
            </button>
          )
        })}
      </nav>

      {editingBossOpen && !isDemo && (
        <EditProfileModal
          target={{
            kind: 'boss',
            targetId: 'boss',
            name: bossName,
            emoji: bossEmoji,
            avatarUrl: bossAvatarUrl,
            avatarClass: 'bg-stone-700 text-white',
            role: bossRole,
            persona: bossPersona,
          }}
          onClose={() => setEditingBossOpen(false)}
          onSave={async (patch) => {
            const actionContextId = contextId
            await apiPost(
              '/api/settings',
              {
                agentProfiles: {
                  boss: patch.reset
                    ? { reset: true }
                    : {
                        displayName: patch.displayName,
                        emoji: patch.emoji,
                        avatarUrl: patch.avatarUrl,
                        role: patch.role ?? '',
                        persona: patch.persona ?? '',
                      },
                },
              },
              { contextId: actionContextId }
            )
            await refreshState()
          }}
        />
      )}
    </div>
  )
}
