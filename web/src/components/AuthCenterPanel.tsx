import { useCallback, useEffect, useState } from 'react'
import { useAutoClearNotice } from '../hooks/useAutoClearNotice'
import {
  ShieldCheck,
  ShieldAlert,
  RotateCcw,
  KeyRound,
  Trash2,
  Check,
  X,
  OctagonX,
  FolderOpen,
  Zap,
} from 'lucide-react'
import { apiPost, isContextChangedError } from '../lib/api'
import { formatRemain, getAvatarColor, joinWorkspacePath, shortDirName } from '../lib/format'
import { AvatarBadge } from './AvatarBadge'
import { FolderBrowserModal } from './FolderBrowserModal'
import type { AdapterRosterItem, ApprovalCard, GrantItem, RealAgent, WarroomState } from '../types/warroom'

interface AuthCenterPanelProps {
  roster: AdapterRosterItem[]
  agents?: RealAgent[]
  grants: GrantItem[]
  approvals: ApprovalCard[]
  workspaceRoot: string
  workspaceDirs?: string[]
  emergencyStopped: boolean
  budget?: NonNullable<WarroomState['kernel']>['circuitBreaker']
  emergencyReason: string
  contextId?: string
  isDemo?: boolean
  onEmergencyStop: () => Promise<void>
  onRefresh: () => Promise<void>
}

const DEFAULT_DIR_OPTIONS = ['web', 'server', 'docs', 'tests']
const LEVEL_OPTIONS = ['L0', 'L1', 'L2', 'L3'] as const
const LEVEL_RANK: Record<string, number> = { L0: 0, L1: 1, L2: 2, L3: 3 }

const LEVEL_DETAILS: Record<
  (typeof LEVEL_OPTIONS)[number],
  {
    title: string
    summary: string
    allows: string[]
    denies: string[]
  }
> = {
  L0: {
    title: 'L0 · 纯文本提案（默认锁死）',
    summary: '只做分析、方案讨论与文字建议，零磁盘与命令权限。',
    allows: ['群聊发言与方案评审', '读取人类主动上传并共享的附件'],
    denies: ['读取工作区源码文件', '写入或修改任何磁盘文件', '执行本地终端命令'],
  },
  L1: {
    title: 'L1 · 受控只读审查',
    summary: '适合代码审校、问题排查，只看不改。',
    allows: ['列举白名单目录结构（list）', '只读白名单内源码片段（read，每次限 200 行）'],
    denies: ['新增、编辑或删除任何文件', '执行本地命令', '访问 .env / 密钥 / .git / node_modules'],
  },
  L2: {
    title: 'L2 · 受控读写与快照',
    summary: '允许在白名单目录写/改代码，每次修改自动留写前快照可回滚。',
    allows: ['L1 全部只读能力', '在白名单目录写入（write）与精确替换（edit）', '写入前自动备份至 memory/snapshots/'],
    denies: ['执行本地终端命令', '自动修改安全内核 server/core/security/', '越出白名单或触碰敏感红线目录'],
  },
  L3: {
    title: 'L3 · 受控命令执行（需人工二次审批）',
    summary: '最高运行级别，允许在白名单目录运行测试、构建等本机命令。',
    allows: ['L1/L2 文件权限', '在工作区白名单 cwd 下执行命令（command_exec）'],
    denies: ['每次命令均须挂起生成 SHA-256 指纹卡，经人类点「放行」后方可执行', 'FileProxy 代理模式与纯 API 模型不支持 L3'],
  },
}

export function AuthCenterPanel({
  roster,
  agents = [],
  grants,
  approvals,
  workspaceRoot,
  workspaceDirs = [],
  emergencyStopped,
  budget,
  emergencyReason,
  contextId,
  isDemo,
  onEmergencyStop,
  onRefresh,
}: AuthCenterPanelProps) {
  const dirOptions = workspaceDirs.length > 0 ? workspaceDirs : DEFAULT_DIR_OPTIONS
  const [agentId, setAgentId] = useState(roster[0]?.agentId || 'hakimi')
  const [level, setLevel] = useState<'L0' | 'L1' | 'L2' | 'L3'>('L1')
  const [executionMode, setExecutionMode] = useState<'native' | 'file_proxy'>('native')
  const [selectedDirs, setSelectedDirs] = useState<string[]>(['.'])
  const [ttlMinutes, setTtlMinutes] = useState(15)
  const [autoWake, setAutoWake] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const clearNotice = useCallback(() => setNotice(null), [])
  useAutoClearNotice(notice, clearNotice)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [folderBrowserOpen, setFolderBrowserOpen] = useState(false)
  const [pickingFolder, setPickingFolder] = useState(false)

  // 一键批量授权多模型状态
  const [batchAgents, setBatchAgents] = useState<string[]>([])
  const [batchLevel, setBatchLevel] = useState<'L0' | 'L1' | 'L2' | 'L3'>('L1')
  const [batchTtlMinutes, setBatchTtlMinutes] = useState(15)
  const [batchDirs, setBatchDirs] = useState<string[]>(['.'])
  const [batchAutoWake, setBatchAutoWake] = useState(false)

  useEffect(() => {
    if (grants.length === 0) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 30000)
    return () => window.clearInterval(timer)
  }, [grants.length])

  const selectedAdapter = roster.find((r) => r.agentId === agentId)
  const maxGrantLevel = selectedAdapter?.capabilities?.maxGrantLevel || 'L3'

  // 切换成员时，顺手按成员特性自动选最稳妥的执行模式与合规权限上限
  function handleSelectAgent(nextId: string) {
    setAgentId(nextId)
    const target = roster.find((r) => r.agentId === nextId)
    const targetMax = target?.capabilities?.maxGrantLevel || 'L3'
    if (LEVEL_RANK[level] > (LEVEL_RANK[targetMax] ?? 3)) {
      setLevel(targetMax as 'L0' | 'L1' | 'L2' | 'L3')
    }
    if (
      target?.capabilities?.defaultExecutionMode === 'file_proxy' ||
      target?.osIsolationLocked ||
      nextId === 'dafeiyu'
    ) {
      setExecutionMode('file_proxy')
      if (level === 'L3' && (LEVEL_RANK[targetMax] ?? 2) >= 2) setLevel('L2')
    } else {
      setExecutionMode('native')
    }
  }

  function toggleDir(dir: string) {
    if (dir === '.') {
      setSelectedDirs((prev) => (prev.includes('.') ? [] : ['.']))
      return
    }
    setSelectedDirs((prev) => {
      const withoutAll = prev.filter((d) => d !== '.')
      return withoutAll.includes(dir) ? withoutAll.filter((d) => d !== dir) : [...withoutAll, dir]
    })
  }

  function toggleBatchAgent(id: string) {
    setBatchAgents((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  function toggleBatchDir(dir: string) {
    if (dir === '.') {
      setBatchDirs((prev) => (prev.includes('.') ? [] : ['.']))
      return
    }
    setBatchDirs((prev) => {
      const withoutAll = prev.filter((d) => d !== '.')
      return withoutAll.includes(dir) ? withoutAll.filter((d) => d !== dir) : [...withoutAll, dir]
    })
  }

  async function handleBatchGrant() {
    if (batchAgents.length === 0) {
      setNotice({ ok: false, text: '请先在批量授权卡片中勾选至少 1 个模型成员' })
      return
    }
    if (batchLevel !== 'L0' && batchDirs.length === 0) {
      setNotice({ ok: false, text: '请至少勾选一个允许目录' })
      return
    }
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      const resolvedAllowedPaths = batchDirs.includes('.')
        ? [workspaceRoot]
        : batchDirs.map((d) => joinWorkspacePath(workspaceRoot, d))

      const results = await Promise.allSettled(
        batchAgents.map(async (targetId) => {
          if (batchLevel === 'L0') {
            await apiPost('/api/revoke', { agentId: targetId, notifyChat: false }, { contextId: actionContextId })
            return { targetId, effectiveLevel: 'L0', adjusted: false }
          }
          const target = roster.find((r) => r.agentId === targetId)
          const targetMax = (target?.capabilities?.maxGrantLevel || 'L3') as 'L0' | 'L1' | 'L2' | 'L3'
          const useProxy = Boolean(
            target?.osIsolationLocked ||
              target?.capabilities?.defaultExecutionMode === 'file_proxy' ||
              targetId === 'dafeiyu'
          )
          const mode: 'native' | 'file_proxy' = useProxy ? 'file_proxy' : 'native'
          let effectiveLevel: 'L0' | 'L1' | 'L2' | 'L3' = batchLevel
          if ((LEVEL_RANK[effectiveLevel] ?? 0) > (LEVEL_RANK[targetMax] ?? 3)) {
            effectiveLevel = targetMax
          }
          if (mode === 'file_proxy' && effectiveLevel === 'L3') {
            effectiveLevel = 'L2'
          }
          if (effectiveLevel === 'L0') {
            await apiPost('/api/revoke', { agentId: targetId, notifyChat: false }, { contextId: actionContextId })
            return { targetId, effectiveLevel: 'L0', adjusted: true }
          }
          await apiPost(
            '/api/grant',
            {
              agentId: targetId,
              level: effectiveLevel,
              executionMode: mode,
              allowedPaths: resolvedAllowedPaths,
              ttlMs: batchTtlMinutes * 60 * 1000,
              autoWake: false,
              notifyChat: false,
            },
            { contextId: actionContextId }
          )
          return { targetId, effectiveLevel, adjusted: effectiveLevel !== batchLevel }
        })
      )

      const okList: Array<{ targetId: string; effectiveLevel: string; adjusted: boolean }> = []
      const failList: string[] = []
      results.forEach((res, idx) => {
        if (res.status === 'fulfilled') okList.push(res.value)
        else failList.push(`@${batchAgents[idx]}: ${String(res.reason)}`)
      })

      let wakeSucceeded = false
      const grantedOk = okList.filter((x) => x.effectiveLevel !== 'L0')
      if (batchAutoWake && grantedOk.length > 0) {
        try {
          const summaryTags = grantedOk.map((x) => `@${x.targetId}(${x.effectiveLevel})`).join('、')
          const wakeAll = roster.length > 0 && grantedOk.length >= roster.length
          const wakeContent = wakeAll
            ? `🔑 已批量授予全员权限（${summaryTags}），@all 请继续推进当前任务。`
            : `🔑 已批量授予权限（${summaryTags}），${grantedOk.map((x) => `@${x.targetId}`).join(' ')} 请继续推进当前任务。`
          await apiPost(
            '/api/post',
            {
              sender: 'boss',
              topic: 'general',
              chatMode: wakeAll ? 'autonomous' : 'mention',
              content: wakeContent,
            },
            { contextId: actionContextId }
          )
          wakeSucceeded = true
        } catch {
          wakeSucceeded = false
        }
      }

      if (okList.length > 0 && failList.length === 0) {
        const adjustedItems = okList.filter((x) => x.adjusted)
        const summary = okList.map((x) => `@${x.targetId}(${x.effectiveLevel})`).join('、')
        const wakeSuffix = wakeSucceeded ? '，已自动在群内唤醒' : ''
        setNotice({
          ok: true,
          text:
            adjustedItems.length > 0
              ? `批量授权完成：${summary}（部分成员已按其安全上限自动适配）${wakeSuffix}`
              : `已批量授权 ${okList.length} 个成员：${summary}${wakeSuffix}`,
        })
      } else if (okList.length > 0) {
        setNotice({
          ok: false,
          text: `部分成功 (${okList.length}/${batchAgents.length})，失败：${failList[0]}`,
        })
      } else {
        setNotice({ ok: false, text: `批量授权失败：${failList[0] || '未知错误'}` })
      }
      await onRefresh()
    } finally {
      setBusy(false)
    }
  }

  async function handleIssueGrant() {
    if (selectedDirs.length === 0) {
      setNotice({ ok: false, text: '请至少勾选一个允许目录' })
      return
    }
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      const resolvedAllowedPaths = selectedDirs.includes('.')
        ? [workspaceRoot]
        : selectedDirs.map((d) => joinWorkspacePath(workspaceRoot, d))
      await apiPost(
        '/api/grant',
        {
          agentId,
          level,
          executionMode,
          allowedPaths: resolvedAllowedPaths,
          ttlMs: ttlMinutes * 60 * 1000,
          autoWake,
          notifyChat: true,
        },
        { contextId: actionContextId }
      )
      setNotice({ ok: true, text: `已向 @${agentId} 颁发 ${level} 权限票据` })
      await onRefresh()
    } catch (err) {
      setNotice({ ok: false, text: `授权失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleRevoke(targetId: string) {
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      await apiPost('/api/revoke', { agentId: targetId, notifyChat: true }, { contextId: actionContextId })
      setNotice({
        ok: true,
        text: targetId === 'all' ? '已收回全员权限，恢复 L0' : `已收回 @${targetId} 的权限`,
      })
      await onRefresh()
    } catch (err) {
      setNotice({ ok: false, text: `收票失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleResetBreaker() {
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      await apiPost('/api/circuit-breaker/reset', {}, { contextId: actionContextId })
      setNotice({ ok: true, text: isDemo ? '已复位离线演示熔断状态' : '已解除急停并复位熔断器，全员恢复正常响应' })
      await onRefresh()
    } catch (err) {
      if (isContextChangedError(err)) {
        setNotice({ ok: false, text: '工作区模式已切换，已刷新状态。' })
        await onRefresh()
      } else {
        setNotice({ ok: false, text: `复位失败：${String(err)}` })
      }
    } finally {
      setBusy(false)
    }
  }

  async function handleSwitchWorkspacePath(nextPath: string) {
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      await apiPost('/api/settings', { workspaceRoot: nextPath }, { contextId: actionContextId })
      setSelectedDirs(['.'])
      setNotice({ ok: true, text: `工作区已切换至：${nextPath}（已同步目录白名单）` })
      await onRefresh()
    } catch (err) {
      setNotice({ ok: false, text: `切换工作区失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handlePickWorkspaceQuick() {
    const actionContextId = contextId
    setPickingFolder(true)
    setNotice(null)
    try {
      const res = await apiPost<{ ok: boolean; cancelled?: boolean; path?: string }>(
        '/api/workspace/pick',
        { initialPath: workspaceRoot },
        { contextId: actionContextId }
      )
      if (!res.cancelled && res.path) {
        await handleSwitchWorkspacePath(res.path)
      }
    } catch {
      setFolderBrowserOpen(true)
    } finally {
      setPickingFolder(false)
    }
  }

  async function handleApproval(approvalId: string, decision: 'approve' | 'reject') {
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      await apiPost('/api/approval/decide', { approvalId, decision, mode: 'once' }, { contextId: actionContextId })
      setNotice({ ok: true, text: decision === 'approve' ? '已放行该审批请求' : '已驳回该审批请求' })
      await onRefresh()
    } catch (err) {
      setNotice({ ok: false, text: `审批提交失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  const pendingApprovals = approvals.filter((a) => !a.status || a.status === 'pending')

  return (
    <div className="flex-1 bg-[#f7f7f6] flex flex-col min-w-0 overflow-hidden">
      {/* 顶栏 */}
      <header className="min-h-14 py-2 px-4 md:px-6 border-b border-stone-200/70 bg-white/80 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="w-5 h-5 text-orange-500" />
          <h2 className="text-sm font-semibold text-stone-800">授权中心与安全熔断</h2>
          <span className="hidden sm:inline text-xs text-stone-400">单点集中管理 Agent 权限票据与急停</span>
        </div>
        <div className="flex items-center gap-2">
          <button
            disabled={busy}
            onClick={handleResetBreaker}
            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>熔断复位 / 解除急停</span>
          </button>
          <button
            disabled={busy}
            onClick={onEmergencyStop}
            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-rose-500 text-white hover:bg-rose-600 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <OctagonX className="w-3.5 h-3.5" />
            <span>全局急停 (/stop)</span>
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 md:p-6 space-y-5 max-w-5xl w-full mx-auto">
        {isDemo && (
          <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs space-y-1">
            <div className="font-semibold">离线演示安全隔离中 · 全员固定锁定 L0 纯文本沙箱</div>
            <p className="text-emerald-800/90">
              演示期间禁止发放/撤销正式权限或切换工作区目录，你原有的真实授权票据已安全保留（按原有效期自然生效）。仅支持演示轮次停止与熔断复位。
            </p>
          </div>
        )}
        {budget?.task && budget.task.calls > 0 && (
          <div className="rounded-xl border border-stone-200 bg-white px-4 py-3 text-xs text-stone-600 space-y-1.5">
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              <strong className="text-stone-800">
                {/^[0-9]+$/.test(budget.budgetId ?? '') ? `任务 #${budget.budgetId} 累计` : '本轮聊天'}
              </strong>
              <span>调用 {budget.task.calls} / {budget.limits?.maxCallsPerTask ?? '—'}</span>
              <span>Token {budget.task.totalTokens} / {budget.limits?.maxTotalTokens ?? '—'}</span>
              <span>已知费用 ${budget.task.costUsd.toFixed(4)} / ${budget.limits?.maxBudgetUsd ?? '—'}</span>
            </div>
            {Boolean(budget.task.unpricedCalls) && (
              <p className="text-amber-700">{budget.task.unpricedCalls} 次调用未返回美元金额，费用上限只覆盖已知费用。</p>
            )}
          </div>
        )}
        {/* 急停状态警告条 */}
        {emergencyStopped && (
          <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2.5 text-rose-700 text-sm font-medium">
              <ShieldAlert className="w-5 h-5 shrink-0" />
              <span>当前处于全局急停锁定状态（原因：{emergencyReason || '/stop'}），所有 Agent 已暂停响应。</span>
            </div>
            <button
              onClick={handleResetBreaker}
              className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-medium hover:bg-rose-700 shrink-0 cursor-pointer"
            >
              立即复位
            </button>
          </div>
        )}

        {/* 操作结果反馈条 */}
        {notice && (
          <div
            className={`px-4 py-2.5 rounded-xl text-xs border ${
              notice.ok
                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                : 'bg-rose-50 border-rose-200 text-rose-700'
            }`}
          >
            {notice.text}
          </div>
        )}

        {/* 1. 成员当前实时状态卡片（点击切换下方授权目标） */}
        <section className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {roster.map((item) => {
            const selected = item.agentId === agentId
            const ag = agents.find((a) => a.id === item.agentId)
            return (
              <button
                key={item.agentId}
                type="button"
                aria-pressed={selected}
                onClick={() => handleSelectAgent(item.agentId)}
                className={`rounded-2xl border p-4 flex flex-col gap-2 shadow-xs text-left cursor-pointer transition ${
                  selected
                    ? 'border-orange-400 ring-2 ring-orange-200/70 bg-amber-50/35'
                    : 'bg-white border-stone-200/80 hover:border-stone-300 hover:bg-stone-50/60'
                }`}
              >
                <div className="flex items-center justify-between w-full">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      title={
                        (item.availabilityStatus ?? (item.online ? 'online' : 'offline')) === 'online'
                          ? '已验证在线'
                          : item.availabilityStatus === 'unverified'
                            ? item.statusHint || '已配置 · 待测活或调用验证'
                            : item.statusHint || '离线 / 未就绪'
                      }
                      className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                        (item.availabilityStatus ?? (item.online ? 'online' : 'offline')) === 'online'
                          ? 'bg-emerald-500'
                          : item.availabilityStatus === 'unverified'
                            ? 'bg-amber-400'
                            : 'bg-stone-300'
                      }`}
                    />
                    {ag?.avatar_url && (
                      <AvatarBadge
                        avatarUrl={ag.avatar_url}
                        fallbackText={ag.emoji || item.agentId.slice(0, 2).toUpperCase()}
                        fallbackClass={getAvatarColor(item.agentId)}
                        sizeClass="w-6 h-6 text-xs"
                        alt={ag.display_name || item.displayName}
                      />
                    )}
                    <span className="text-sm font-semibold text-stone-800 truncate">
                      {ag?.display_name || item.displayName}
                    </span>
                  </div>
                  <div className="relative group/badge">
                    <span
                      className={`text-xs font-mono px-2 py-0.5 rounded-full font-semibold ${
                        item.level === 'L0'
                          ? 'bg-stone-100 text-stone-600'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {item.level}
                    </span>
                    <div className="pointer-events-none opacity-0 invisible group-hover/badge:opacity-100 group-hover/badge:visible transition-all duration-150 absolute top-full right-0 mt-2 w-60 z-40 rounded-xl bg-stone-900 text-stone-100 p-2.5 shadow-xl text-[11px] leading-relaxed">
                      <div className="font-semibold text-amber-300">
                        {LEVEL_DETAILS[(item.level as keyof typeof LEVEL_DETAILS) || 'L0']?.title ?? item.level}
                      </div>
                      <div className="text-stone-300 mt-1">
                        {LEVEL_DETAILS[(item.level as keyof typeof LEVEL_DETAILS) || 'L0']?.summary}
                      </div>
                    </div>
                  </div>
                </div>
                <div className="text-xs text-stone-500 flex items-center justify-between w-full">
                  <span>{item.mode.toUpperCase()} · {item.modelId}</span>
                  {item.osIsolationLocked && (
                    <span className="text-[11px] text-amber-600">仅 FileProxy</span>
                  )}
                </div>
              </button>
            )
          })}
        </section>

        {/* 1.5 一键批量授权多个模型卡片 */}
        <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-stone-800">
              <Zap className="w-4 h-4 text-orange-500" />
              <span>一键批量授权多个模型</span>
              <span className="text-[11px] font-normal text-stone-400">
                勾选多个成员一次颁发，自动按成员安全上限适配执行模式
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-xs">
              <button
                type="button"
                onClick={() => setBatchAgents(roster.map((r) => r.agentId))}
                className="px-2.5 py-1 rounded-lg bg-stone-100 hover:bg-stone-200/80 text-stone-600 cursor-pointer"
              >
                全选 ({roster.length})
              </button>
              <button
                type="button"
                onClick={() => setBatchAgents([])}
                className="px-2.5 py-1 rounded-lg bg-stone-100 hover:bg-stone-200/80 text-stone-500 cursor-pointer"
              >
                清空
              </button>
            </div>
          </div>

          {/* 勾选成员 */}
          <div className="flex flex-wrap gap-2">
            {roster.map((item) => {
              const checked = batchAgents.includes(item.agentId)
              const ag = agents.find((a) => a.id === item.agentId)
              const maxLv = item.capabilities?.maxGrantLevel || 'L3'
              return (
                <button
                  key={item.agentId}
                  type="button"
                  onClick={() => toggleBatchAgent(item.agentId)}
                  className={`px-3 py-2 rounded-xl border text-xs flex items-center gap-2 cursor-pointer transition ${
                    checked
                      ? 'bg-amber-50 border-amber-400 text-amber-900 font-medium shadow-xs'
                      : 'bg-stone-50 border-stone-200 text-stone-600 hover:bg-stone-100'
                  }`}
                >
                  <input
                    type="checkbox"
                    readOnly
                    checked={checked}
                    className="accent-orange-500 pointer-events-none"
                  />
                  <AvatarBadge
                    avatarUrl={ag?.avatar_url}
                    fallbackText={ag?.emoji || item.agentId.slice(0, 2).toUpperCase()}
                    fallbackClass={getAvatarColor(item.agentId)}
                    sizeClass="w-5 h-5 text-[11px]"
                    alt={ag?.display_name || item.displayName}
                  />
                  <span>{ag?.display_name || item.displayName}</span>
                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white border border-stone-200 text-stone-500">
                    当前 {item.level}
                  </span>
                  {(maxLv !== 'L3' || item.osIsolationLocked) && (
                    <span className="text-[10px] text-amber-600">
                      {item.osIsolationLocked ? '代理' : `上限 ${maxLv}`}
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          {/* 批量权限级别 + 有效期 */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="md:col-span-2">
              <label className="block text-xs text-stone-500 mb-1.5">
                目标权限级别 <span className="text-[11px] text-stone-400">（鼠标悬停查看详细权限说明）</span>
              </label>
              <div className="flex gap-2">
                {LEVEL_OPTIONS.map((lv) => {
                  const info = LEVEL_DETAILS[lv]
                  const alignClass =
                    lv === 'L0'
                      ? 'left-0'
                      : lv === 'L3'
                        ? 'right-0'
                        : 'left-1/2 -translate-x-1/2'
                  const constrainedMembers = batchAgents.filter((id) => {
                    const r = roster.find((x) => x.agentId === id)
                    const mMax = r?.capabilities?.maxGrantLevel || 'L3'
                    const isProxyOnly = Boolean(
                      r?.osIsolationLocked || r?.capabilities?.defaultExecutionMode === 'file_proxy' || id === 'dafeiyu'
                    )
                    return (LEVEL_RANK[lv] ?? 0) > (LEVEL_RANK[mMax] ?? 3) || (isProxyOnly && lv === 'L3')
                  })
                  return (
                    <div key={lv} className="relative flex-1 group">
                      <button
                        type="button"
                        onClick={() => setBatchLevel(lv)}
                        className={`w-full py-2 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                          batchLevel === lv
                            ? 'bg-stone-800 text-white border-stone-800'
                            : 'bg-stone-50 text-stone-600 border-stone-200 hover:bg-stone-100'
                        }`}
                      >
                        {lv}
                      </button>

                      {/* 悬停详细权限说明卡片 */}
                      <div
                        className={`pointer-events-none opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-150 absolute bottom-full ${alignClass} mb-2.5 w-72 z-50 rounded-2xl bg-stone-900 text-stone-100 p-3.5 shadow-xl border border-stone-700/80 text-left space-y-2`}
                      >
                        <div className="text-xs font-semibold text-amber-300">{info.title}</div>
                        <p className="text-[11px] text-stone-300 leading-relaxed">{info.summary}</p>
                        <div className="space-y-1 text-[11px]">
                          {info.allows.map((a) => (
                            <div key={a} className="text-emerald-300 leading-snug">
                              ✓ {a}
                            </div>
                          ))}
                          {info.denies.map((d) => (
                            <div key={d} className="text-stone-400 leading-snug">
                              ✕ {d}
                            </div>
                          ))}
                        </div>
                        {constrainedMembers.length > 0 && (
                          <div className="pt-1.5 border-t border-stone-700/80 text-[11px] text-amber-300 leading-snug">
                            ⚡ 已选成员 {constrainedMembers.map((x) => `@${x}`).join('、')} 不直接支持 {lv}，批量授权时将自动按其安全上限（L1/L2）适配。
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            <div>
              <label className="block text-xs text-stone-500 mb-1.5">有效期</label>
              <select
                value={batchTtlMinutes}
                onChange={(e) => setBatchTtlMinutes(Number(e.target.value))}
                className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400"
              >
                <option value={10}>10 分钟</option>
                <option value={15}>15 分钟</option>
                <option value={30}>30 分钟</option>
                <option value={60}>60 分钟</option>
              </select>
            </div>
          </div>

          {/* 目录快选 + 提交 */}
          {batchLevel !== 'L0' && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-stone-500 mr-1">白名单目录：</span>
              <button
                type="button"
                onClick={() => toggleBatchDir('.')}
                className={`px-2.5 py-1 rounded-lg text-xs border cursor-pointer transition ${
                  batchDirs.includes('.')
                    ? 'bg-amber-50 border-amber-400 text-amber-800 font-semibold'
                    : 'bg-stone-50 border-stone-200 text-stone-500 hover:bg-stone-100'
                }`}
              >
                {batchDirs.includes('.') ? '✓ ' : ''}整个当前工作区 (.)
              </button>
              {dirOptions.map((dir) => {
                const active = !batchDirs.includes('.') && batchDirs.includes(dir)
                return (
                  <button
                    key={dir}
                    type="button"
                    onClick={() => toggleBatchDir(dir)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-mono border cursor-pointer transition ${
                      active
                        ? 'bg-amber-50 border-amber-400 text-amber-800 font-medium'
                        : 'bg-stone-50 border-stone-200 text-stone-500 hover:bg-stone-100'
                    }`}
                  >
                    {active ? '✓ ' : ''}
                    {dir}/
                  </button>
                )
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-stone-100">
            <label className="flex items-center gap-2 text-xs text-stone-600 cursor-pointer">
              <input
                type="checkbox"
                checked={batchAutoWake}
                disabled={batchLevel === 'L0'}
                onChange={(e) => setBatchAutoWake(e.target.checked)}
                className="rounded border-stone-300 accent-orange-500 disabled:opacity-40"
              />
              <span>授权后立即唤醒所选成员</span>
            </label>

            <button
              type="button"
              disabled={busy || batchAgents.length === 0}
              onClick={() => void handleBatchGrant()}
              className="px-4 py-2 rounded-xl bg-orange-500 text-white text-xs font-semibold hover:bg-orange-600 disabled:opacity-45 cursor-pointer transition flex items-center gap-1.5"
            >
              <Zap className="w-3.5 h-3.5" />
              <span>
                {busy
                  ? '批量处理中...'
                  : batchLevel === 'L0'
                    ? `一键降回 L0 (${batchAgents.length})`
                    : `一键授权所选成员 (${batchAgents.length})`}
              </span>
            </button>
          </div>
        </section>

        {/* 2. 颁发新权限票据表单 */}
        <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-stone-800">
            <KeyRound className="w-4 h-4 text-amber-600" />
            <span>颁发临时权限票据</span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* 选择成员 */}
            <div>
              <label className="block text-xs text-stone-500 mb-1.5">目标成员</label>
              <select
                value={agentId}
                onChange={(e) => handleSelectAgent(e.target.value)}
                className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400"
              >
                {roster.map((r) => (
                  <option key={r.agentId} value={r.agentId}>
                    {r.displayName} ({r.agentId})
                  </option>
                ))}
              </select>
            </div>

            {/* 选择权限级别 */}
            <div>
              <label className="block text-xs text-stone-500 mb-1.5">
                权限级别 <span className="text-[11px] text-stone-400">（悬停查看详情）</span>
              </label>
              <div className="flex gap-1.5">
                {LEVEL_OPTIONS.map((lv) => {
                  const exceedsMax = LEVEL_RANK[lv] > (LEVEL_RANK[maxGrantLevel] ?? 3)
                  const proxyBlocked = executionMode === 'file_proxy' && lv === 'L3'
                  const disabled = exceedsMax || proxyBlocked
                  const info = LEVEL_DETAILS[lv]
                  const alignClass =
                    lv === 'L0'
                      ? 'left-0'
                      : lv === 'L3'
                        ? 'right-0'
                        : 'left-1/2 -translate-x-1/2'
                  return (
                    <div key={lv} className="relative flex-1 group">
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => setLevel(lv)}
                        className={`w-full py-2 rounded-xl text-xs font-semibold border transition cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
                          level === lv
                            ? 'bg-stone-800 text-white border-stone-800'
                            : 'bg-stone-50 text-stone-600 border-stone-200 hover:bg-stone-100'
                        }`}
                      >
                        {lv}
                      </button>

                      {/* 悬停详细权限说明卡片 */}
                      <div
                        className={`pointer-events-none opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-150 absolute bottom-full ${alignClass} mb-2.5 w-68 z-50 rounded-2xl bg-stone-900 text-stone-100 p-3.5 shadow-xl border border-stone-700/80 text-left space-y-2`}
                      >
                        <div className="text-xs font-semibold text-amber-300">{info.title}</div>
                        <p className="text-[11px] text-stone-300 leading-relaxed">{info.summary}</p>
                        <div className="space-y-1 text-[11px]">
                          {info.allows.map((a) => (
                            <div key={a} className="text-emerald-300 leading-snug">
                              ✓ {a}
                            </div>
                          ))}
                          {info.denies.map((d) => (
                            <div key={d} className="text-stone-400 leading-snug">
                              ✕ {d}
                            </div>
                          ))}
                        </div>
                        {disabled && (
                          <div className="pt-1.5 border-t border-stone-700/80 text-[11px] text-rose-300 font-medium">
                            {exceedsMax
                              ? `当前成员权限上限为 ${maxGrantLevel}，不可授予 ${lv}`
                              : 'FileProxy 受控补丁代理模式不支持 L3 本地命令'}
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* 有效期 */}
            <div>
              <label className="block text-xs text-stone-500 mb-1.5">有效期</label>
              <select
                value={ttlMinutes}
                onChange={(e) => setTtlMinutes(Number(e.target.value))}
                className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400"
              >
                <option value={10}>10 分钟</option>
                <option value={15}>15 分钟</option>
                <option value={30}>30 分钟</option>
                <option value={60}>60 分钟</option>
              </select>
            </div>
          </div>

          {/* 执行模式 */}
          <div>
            <label className="block text-xs text-stone-500 mb-1.5">执行模式</label>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={Boolean(selectedAdapter?.osIsolationLocked)}
                onClick={() => setExecutionMode('native')}
                className={`px-3 py-1.5 rounded-xl text-xs font-medium border cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  executionMode === 'native'
                    ? 'bg-amber-50 border-amber-400 text-amber-800'
                    : 'bg-stone-50 border-stone-200 text-stone-600'
                }`}
              >
                原生执行（支持 L1~L3）
              </button>
              <button
                type="button"
                onClick={() => {
                  setExecutionMode('file_proxy')
                  if (level === 'L3') setLevel('L2')
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-medium border cursor-pointer ${
                  executionMode === 'file_proxy'
                    ? 'bg-amber-50 border-amber-400 text-amber-800'
                    : 'bg-stone-50 border-stone-200 text-stone-600'
                }`}
              >
                FileProxy 受控补丁代理（推荐给 Codex / 大肥鱼，最高 L2）
              </button>
            </div>
          </div>

          {/* 允许目录多选 */}
          <div>
            <div className="flex items-center justify-between gap-2 mb-1.5 flex-wrap">
              <label className="block text-xs text-stone-500">白名单目录</label>
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[11px] text-stone-400 font-mono truncate max-w-md" title={workspaceRoot}>
                  当前工作区：{workspaceRoot || '(默认)'}
                </span>
                <button
                  type="button"
                  disabled={busy || pickingFolder}
                  onClick={() => void handlePickWorkspaceQuick()}
                  className="px-2 py-0.5 rounded-lg border border-stone-200 bg-stone-50 hover:bg-amber-50 hover:border-amber-300 text-[11px] text-stone-600 flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <FolderOpen className="w-3 h-3 text-orange-500" />
                  <span>{pickingFolder ? '选择中...' : '切换目录'}</span>
                </button>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => toggleDir('.')}
                className={`px-3 py-1.5 rounded-lg text-xs border cursor-pointer transition ${
                  selectedDirs.includes('.')
                    ? 'bg-amber-50 border-amber-400 text-amber-800 font-semibold'
                    : 'bg-stone-50 border-stone-200 text-stone-500 hover:bg-stone-100'
                }`}
              >
                {selectedDirs.includes('.') ? '✓ ' : ''}整个工作区 (.)
              </button>
              {dirOptions.map((dir) => {
                const checked = selectedDirs.includes(dir)
                return (
                  <button
                    key={dir}
                    type="button"
                    onClick={() => toggleDir(dir)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-mono border cursor-pointer transition ${
                      checked
                        ? 'bg-emerald-50 border-emerald-400 text-emerald-800 font-semibold'
                        : 'bg-stone-50 border-stone-200 text-stone-500 hover:bg-stone-100'
                    }`}
                  >
                    {checked ? '✓ ' : ''}{dir}/
                  </button>
                )
              })}
            </div>
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-stone-100">
            <label className="flex items-center gap-2 text-xs text-stone-600 cursor-pointer">
              <input
                type="checkbox"
                checked={autoWake}
                onChange={(e) => setAutoWake(e.target.checked)}
                className="rounded accent-orange-500"
              />
              <span>发完票据后立刻自动 @ 它开始干活</span>
            </label>
            <button
              disabled={busy}
              onClick={handleIssueGrant}
              className="px-4 py-2 rounded-xl bg-stone-800 text-white text-xs font-semibold hover:bg-stone-700 disabled:opacity-50 cursor-pointer"
            >
              确认颁发票据
            </button>
          </div>
        </section>

        {/* 3. 当前生效中的票据列表 */}
        <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-stone-800">
              生效中的票据 ({grants.length})
            </span>
            {grants.length > 0 && (
              <button
                disabled={busy}
                onClick={() => handleRevoke('all')}
                className="px-2.5 py-1 rounded-lg text-xs text-rose-600 bg-rose-50 hover:bg-rose-100 border border-rose-200 flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>一键收回全员</span>
              </button>
            )}
          </div>

          {grants.length === 0 ? (
            <p className="text-xs text-stone-400 py-3 text-center">
              当前全员均为安全只读提案模式（L0），暂无临时写票据。
            </p>
          ) : (
            <div className="space-y-2">
              {grants.map((g) => (
                <div
                  key={g.grant_id}
                  className="flex items-center justify-between gap-3 p-3 rounded-xl bg-stone-50 border border-stone-200/70"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-semibold text-stone-800">@{g.agent_id}</span>
                      <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-mono font-semibold">
                        {g.level}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-white border border-stone-200 text-stone-500">
                        {g.execution_mode === 'file_proxy' ? 'FileProxy' : '原生'}
                      </span>
                      <span className="text-stone-400">{formatRemain(g.expires_at, nowMs)}</span>
                    </div>
                    <div className="text-[11px] text-stone-500 font-mono truncate">
                      目录：{(g.allowed_paths || []).map(shortDirName).join(', ')}
                    </div>
                  </div>
                  <button
                    disabled={busy}
                    onClick={() => handleRevoke(g.agent_id)}
                    className="px-2.5 py-1.5 rounded-lg text-xs text-rose-600 hover:bg-rose-100 border border-rose-200 shrink-0 cursor-pointer"
                  >
                    收票
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 4. 待处理的高危审批卡 */}
        {pendingApprovals.length > 0 && (
          <section className="bg-amber-50/70 rounded-2xl border border-amber-200 p-5 space-y-3">
            <div className="text-sm font-semibold text-amber-900">
              待裁决高危审批 ({pendingApprovals.length})
            </div>
            <div className="space-y-2">
              {pendingApprovals.map((card, idx) => {
                const aid = card.approval_id || card.id || String(idx)
                return (
                  <div
                    key={aid}
                    className="bg-white rounded-xl border border-amber-200/80 p-3 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-stone-800">
                        @{card.agent_id || 'agent'} 请求：{card.action || card.action_type || '高危操作'}
                      </div>
                      {(card.command || card.target_path || card.reason) && (
                        <div className="text-[11px] text-stone-500 mt-0.5 font-mono truncate">
                          {[card.command, ...(card.args || []), card.target_path, card.reason]
                            .filter(Boolean)
                            .join(' ')}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        disabled={busy}
                        onClick={() => handleApproval(aid, 'approve')}
                        className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white text-xs flex items-center gap-1 hover:bg-emerald-700 cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" /> 放行
                      </button>
                      <button
                        disabled={busy}
                        onClick={() => handleApproval(aid, 'reject')}
                        className="px-2.5 py-1.5 rounded-lg bg-rose-100 text-rose-700 text-xs flex items-center gap-1 hover:bg-rose-200 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" /> 拒绝
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )}
      </div>

      {folderBrowserOpen && (
        <FolderBrowserModal
          initialPath={workspaceRoot}
          onClose={() => setFolderBrowserOpen(false)}
          onSelect={(selectedPath) => {
            setFolderBrowserOpen(false)
            void handleSwitchWorkspacePath(selectedPath)
          }}
        />
      )}
    </div>
  )
}
