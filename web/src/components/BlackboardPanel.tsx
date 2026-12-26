import { useCallback, useState } from 'react'
import { useAutoClearNotice } from '../hooks/useAutoClearNotice'
import {
  ClipboardList,
  Pin,
  Trash2,
  Check,
  X,
  AlertTriangle,
  ShieldCheck,
  Sparkles,
  Save,
} from 'lucide-react'
import { apiPost, isContextChangedError } from '../lib/api'
import type { BlackboardSnapshot } from '../types/warroom'

interface BlackboardPanelProps {
  blackboard?: BlackboardSnapshot
  contextId?: string
  isDemo?: boolean
  onRefresh: () => Promise<void>
}

export function BlackboardPanel({ blackboard, contextId, isDemo, onRefresh }: BlackboardPanelProps) {
  const [goalDraft, setGoalDraft] = useState<string | null>(null)
  const [pinInput, setPinInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const clearNotice = useCallback(() => setNotice(null), [])
  useAutoClearNotice(notice, clearNotice)

  const goalValue = goalDraft ?? blackboard?.goal ?? ''

  async function handleSaveGoal() {
    if (!goalValue.trim()) return
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      await apiPost(
        '/api/blackboard/decide',
        { kind: 'goal', goal: goalValue.trim() },
        { contextId: actionContextId }
      )
      setGoalDraft(null)
      setNotice({ ok: true, text: isDemo ? '离线演示白板目标已更新（退出后自动丢弃）' : '公共白板目标已更新，全员下轮对话立即生效' })
      await onRefresh()
    } catch (err) {
      if (isContextChangedError(err)) {
        setNotice({ ok: false, text: '工作区模式已切换，本次修改未写入，已刷新最新白板。' })
        await onRefresh()
      } else {
        setNotice({ ok: false, text: `保存失败：${String(err)}` })
      }
    } finally {
      setBusy(false)
    }
  }

  async function handleAddPin() {
    const text = pinInput.trim()
    if (!text) return
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      await apiPost('/api/blackboard/pin', { text }, { contextId: actionContextId })
      setPinInput('')
      setNotice({ ok: true, text: '已新增一条置顶卡片' })
      await onRefresh()
    } catch (err) {
      if (isContextChangedError(err)) {
        setNotice({ ok: false, text: '工作区模式已切换，置顶操作未提交，已刷新最新白板。' })
        await onRefresh()
      } else {
        setNotice({ ok: false, text: `置顶失败：${String(err)}` })
      }
    } finally {
      setBusy(false)
    }
  }

  async function handleUnpin(pinId: string) {
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      await apiPost('/api/blackboard/unpin', { pinId }, { contextId: actionContextId })
      setNotice({ ok: true, text: '已移除该置顶卡片' })
      await onRefresh()
    } catch (err) {
      if (isContextChangedError(err)) {
        setNotice({ ok: false, text: '工作区模式已切换，移除操作未提交，已刷新最新白板。' })
        await onRefresh()
      } else {
        setNotice({ ok: false, text: `移除失败：${String(err)}` })
      }
    } finally {
      setBusy(false)
    }
  }

  async function handleDecide(
    kind: 'proposal' | 'conflict',
    id: string,
    action: 'promote' | 'reject' | 'apply' | 'discard'
  ) {
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      await apiPost('/api/blackboard/decide', { kind, id, action }, { contextId: actionContextId })
      setNotice({ ok: true, text: '白板裁决已生效' })
      await onRefresh()
    } catch (err) {
      if (isContextChangedError(err)) {
        setNotice({ ok: false, text: '工作区模式已切换，裁决未提交，已刷新最新白板。' })
        await onRefresh()
      } else {
        setNotice({ ok: false, text: `裁决失败：${String(err)}` })
      }
    } finally {
      setBusy(false)
    }
  }

  const pins = blackboard?.pinned_cards ?? []
  const constraints = blackboard?.confirmed_constraints ?? []
  const proposals = blackboard?.pending_proposals ?? []
  const risks = blackboard?.open_risks ?? []
  const conflicts = blackboard?.conflict_queue ?? []

  return (
    <div className="flex-1 bg-[#f7f7f6] flex flex-col min-w-0 overflow-hidden">
      {/* 顶栏 */}
      <header className="min-h-14 py-2 px-4 md:px-6 border-b border-stone-200/70 bg-white/80 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5">
          <ClipboardList className="w-5 h-5 text-orange-500" />
          <h2 className="text-sm font-semibold text-stone-800">公共白板（共享记忆）</h2>
          <span className="text-xs font-mono px-2 py-0.5 rounded-full bg-stone-100 text-stone-500">
            v{blackboard?.version ?? 0}
          </span>
        </div>
        <span className="hidden sm:inline text-xs text-stone-400">
          写在这里的目标、约束和置顶卡片会同步注入每位 Agent 的上下文
        </span>
      </header>

      <div className="flex-1 overflow-y-auto p-4 md:p-6 space-y-5 max-w-5xl w-full mx-auto">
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

        {/* 1. 公共目标 */}
        <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-stone-800">
            <Sparkles className="w-4 h-4 text-amber-500" />
            <span>当前总目标</span>
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={goalValue}
              onChange={(e) => setGoalDraft(e.target.value)}
              placeholder="设定本阶段团队共同目标..."
              className="flex-1 rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2 text-sm text-stone-800 outline-none focus:border-amber-400"
            />
            <button
              disabled={busy}
              onClick={handleSaveGoal}
              className="px-4 py-2 rounded-xl bg-stone-800 text-white text-xs font-semibold hover:bg-stone-700 disabled:opacity-50 flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <Save className="w-3.5 h-3.5" />
              <span>保存目标</span>
            </button>
          </div>
        </section>

        {/* 2. 置顶卡片 */}
        <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-stone-800">
            <Pin className="w-4 h-4 text-orange-500" />
            <span>置顶卡片 ({pins.length})</span>
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={pinInput}
              onChange={(e) => setPinInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleAddPin()
              }}
              placeholder="手动钉一条重要结论或规范（也可以在聊天页直接点气泡上的 Pin）..."
              className="flex-1 rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2 text-xs text-stone-800 outline-none focus:border-amber-400"
            />
            <button
              disabled={busy}
              onClick={handleAddPin}
              className="px-3.5 py-2 rounded-xl bg-amber-500 text-white text-xs font-semibold hover:bg-amber-600 disabled:opacity-50 cursor-pointer shrink-0"
            >
              置顶
            </button>
          </div>

          {pins.length === 0 ? (
            <p className="text-xs text-stone-400 py-2 text-center">暂无置顶卡片</p>
          ) : (
            <div className="space-y-2">
              {pins.map((card) => (
                <div
                  key={card.id}
                  className="flex items-start justify-between gap-3 p-3 rounded-xl bg-amber-50/60 border border-amber-200/60"
                >
                  <p className="text-xs text-stone-700 leading-relaxed whitespace-pre-wrap select-text">
                    {card.text}
                  </p>
                  <button
                    disabled={busy}
                    title="取消置顶"
                    onClick={() => handleUnpin(card.id)}
                    className="p-1 rounded-lg text-stone-400 hover:text-rose-600 hover:bg-white shrink-0 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 3. 待裁决提案 & 冲突队列（有数据才高亮展示） */}
        {(proposals.length > 0 || conflicts.length > 0) && (
          <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-3">
              <div className="text-sm font-semibold text-stone-800">
                待裁决提案 ({proposals.length})
              </div>
              {proposals.length === 0 ? (
                <p className="text-xs text-stone-400">暂无待审提案</p>
              ) : (
                <div className="space-y-2">
                  {proposals.map((p) => (
                    <div
                      key={p.id}
                      className="p-3 rounded-xl bg-stone-50 border border-stone-200/70 space-y-2"
                    >
                      <div className="text-xs text-stone-700">
                        {p.agent_id && <span className="font-semibold mr-1">@{p.agent_id}</span>}
                        {p.text || p.summary || p.id}
                      </div>
                      <div className="flex gap-1.5">
                        <button
                          disabled={busy}
                          onClick={() => handleDecide('proposal', p.id, 'promote')}
                          className="px-2 py-1 rounded-lg bg-emerald-600 text-white text-[11px] flex items-center gap-1 cursor-pointer"
                        >
                          <Check className="w-3 h-3" /> 升为约束
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => handleDecide('proposal', p.id, 'reject')}
                          className="px-2 py-1 rounded-lg bg-stone-200 text-stone-700 text-[11px] flex items-center gap-1 cursor-pointer"
                        >
                          <X className="w-3 h-3" /> 驳回
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-3">
              <div className="text-sm font-semibold text-rose-700">
                白板写入冲突 ({conflicts.length})
              </div>
              {conflicts.length === 0 ? (
                <p className="text-xs text-stone-400">暂无写入冲突</p>
              ) : (
                <div className="space-y-2">
                  {conflicts.map((c) => (
                    <div
                      key={c.id}
                      className="p-3 rounded-xl bg-rose-50/70 border border-rose-200 space-y-2"
                    >
                      <div className="text-xs text-stone-700">
                        {c.agent_id && <span className="font-semibold mr-1">@{c.agent_id}</span>}
                        {c.summary || c.reason || c.id}
                      </div>
                      <div className="flex gap-1.5">
                        <button
                          disabled={busy}
                          onClick={() => handleDecide('conflict', c.id, 'apply')}
                          className="px-2 py-1 rounded-lg bg-emerald-600 text-white text-[11px] cursor-pointer"
                        >
                          强制应用
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => handleDecide('conflict', c.id, 'discard')}
                          className="px-2 py-1 rounded-lg bg-stone-200 text-stone-700 text-[11px] cursor-pointer"
                        >
                          丢弃
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}

        {/* 4. 已确认约束 & 未关闭风险 */}
        <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-2.5">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-stone-800">
              <ShieldCheck className="w-4 h-4 text-emerald-600" />
              <span>已确认约束 ({constraints.length})</span>
            </div>
            {constraints.length === 0 ? (
              <p className="text-xs text-stone-400">暂无已确认约束</p>
            ) : (
              <ul className="space-y-1.5 text-xs text-stone-700">
                {constraints.map((c, idx) => (
                  <li
                    key={typeof c === 'string' ? idx : c.id ?? idx}
                    className="p-2.5 rounded-lg bg-emerald-50/50 border border-emerald-200/50"
                  >
                    {typeof c === 'string' ? c : c.text}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-2.5">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-stone-800">
              <AlertTriangle className="w-4 h-4 text-amber-500" />
              <span>未关闭风险 ({risks.length})</span>
            </div>
            {risks.length === 0 ? (
              <p className="text-xs text-stone-400">暂无未关闭风险</p>
            ) : (
              <ul className="space-y-1.5 text-xs text-stone-700">
                {risks.map((r, idx) => (
                  <li
                    key={typeof r === 'string' ? idx : r.id ?? idx}
                    className="p-2.5 rounded-lg bg-amber-50/50 border border-amber-200/50"
                  >
                    {typeof r === 'string' ? r : r.text}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}