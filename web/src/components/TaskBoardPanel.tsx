import { useCallback, useState } from 'react'
import { useAutoClearNotice } from '../hooks/useAutoClearNotice'
import {
  KanbanSquare,
  Plus,
  CheckCircle2,
  RotateCcw,
  FileText,
  X,
  Check,
  User,
} from 'lucide-react'
import { apiGet, apiPost } from '../lib/api'
import { formatSize } from '../lib/format'
import type { RealAgent, TaskItem } from '../types/warroom'

interface TaskBoardPanelProps {
  tasks: TaskItem[]
  agents: RealAgent[]
  contextId?: string
  isDemo?: boolean
  onRefresh: () => Promise<void>
}

const STATUS_STYLE: Record<string, { label: string; cls: string }> = {
  open: { label: '待认领', cls: 'bg-stone-100 text-stone-600' },
  claimed: { label: '进行中', cls: 'bg-blue-50 text-blue-700 border border-blue-200/70' },
  in_review: { label: '待互审', cls: 'bg-amber-50 text-amber-700 border border-amber-200/70' },
  approved: { label: '已通过', cls: 'bg-emerald-50 text-emerald-700 border border-emerald-200/70' },
  done: { label: '已结案', cls: 'bg-emerald-100 text-emerald-800' },
}

export function TaskBoardPanel({ tasks, agents, contextId, isDemo, onRefresh }: TaskBoardPanelProps) {
  const [filter, setFilter] = useState<'all' | 'active' | 'done'>('all')
  const [showCreate, setShowCreate] = useState(false)

  // 新建任务表单状态
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [assignee, setAssignee] = useState('')
  const [reviewer, setReviewer] = useState('')
  const [priority, setPriority] = useState<'normal' | 'high' | 'low'>('normal')
  const [autoDispatch, setAutoDispatch] = useState(true)

  // 通用操作与产物预览状态
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const clearNotice = useCallback(() => setNotice(null), [])
  useAutoClearNotice(notice, clearNotice)
  const [artifactPreview, setArtifactPreview] = useState<{
    taskId: number
    name: string
    content: string
  } | null>(null)

  const selectableAgents = agents.filter((a) => a.id !== 'boss')

  const filteredTasks = tasks.filter((t) => {
    if (filter === 'active') return t.status !== 'done'
    if (filter === 'done') return t.status === 'done'
    return true
  })

  async function handleCreateTask(e: React.FormEvent) {
    e.preventDefault()
    if (isDemo) {
      setNotice({ ok: false, text: '离线演示模式已禁用正式任务创建，退出演示后可正常管理任务' })
      return
    }
    if (!title.trim()) {
      setNotice({ ok: false, text: '任务标题不能为空' })
      return
    }
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      const data = await apiPost<{ task?: { id?: number } }>(
        '/api/task/create',
        {
          sender: 'boss',
          title: title.trim(),
          description: description.trim(),
          assignee: assignee || undefined,
          reviewer: reviewer || undefined,
          priority,
          autoDispatch,
        },
        { contextId: actionContextId }
      )
      setTitle('')
      setDescription('')
      setAssignee('')
      setReviewer('')
      setShowCreate(false)
      setNotice({
        ok: true,
        text: `任务 #${data.task?.id ?? ''} 已创建${autoDispatch ? '并自动派发到群里' : ''}`,
      })
      await onRefresh()
    } catch (err) {
      setNotice({ ok: false, text: `创建失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleUpdateTask(
    taskId: number,
    action: 'start' | 'submit_for_review' | 'approve' | 'request_changes' | 'complete',
    extra?: { review_comment?: string; force?: boolean }
  ) {
    if (isDemo) return
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      await apiPost(
        '/api/task/update',
        {
          sender: 'boss',
          task_id: taskId,
          action,
          review_comment: extra?.review_comment,
          force: extra?.force ?? false,
        },
        { contextId: actionContextId }
      )
      const labelMap = {
        start: '已开始',
        submit_for_review: '已提交互评',
        approve: '已批准通过',
        request_changes: '已打回修改',
        complete: '已标记结案',
      }
      setNotice({ ok: true, text: `任务 #${taskId} ${labelMap[action]}` })
      await onRefresh()
    } catch (err) {
      setNotice({ ok: false, text: `操作失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handlePreviewArtifact(taskId: number, name: string) {
    try {
      const data = await apiGet<{ content?: string; lines?: string[] }>(
        `/api/task/artifact?taskId=${taskId}&name=${encodeURIComponent(name)}`
      )
      const text =
        typeof data.content === 'string'
          ? data.content
          : Array.isArray(data.lines)
            ? data.lines.join('\n')
            : JSON.stringify(data, null, 2)
      setArtifactPreview({ taskId, name, content: text })
    } catch (err) {
      setNotice({ ok: false, text: `预览产物失败：${String(err)}` })
    }
  }

  return (
    <div className="flex-1 bg-[#f7f7f6] flex flex-col min-w-0 overflow-hidden">
      {/* 顶栏 */}
      <header className="min-h-14 py-2 px-4 md:px-6 border-b border-stone-200/70 bg-white/80 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5">
          <KanbanSquare className="w-5 h-5 text-orange-500" />
          <h2 className="text-sm font-semibold text-stone-800">任务看板</h2>
          <span className="hidden sm:inline text-xs text-stone-400">共 {tasks.length} 项任务</span>
        </div>

        <div className="flex items-center gap-2">
          {/* 筛选切换 */}
          <div className="flex bg-stone-100 rounded-lg p-0.5 text-xs">
            {(
              [
                ['all', '全部'],
                ['active', '进行中'],
                ['done', '已结案'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setFilter(key)}
                className={`px-2.5 py-1 rounded-md cursor-pointer transition ${
                  filter === key
                    ? 'bg-white text-stone-800 font-medium shadow-xs'
                    : 'text-stone-500 hover:text-stone-700'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            disabled={Boolean(isDemo)}
            title={isDemo ? '离线演示模式已禁用正式任务派发' : '新建任务'}
            onClick={() => setShowCreate(!showCreate)}
            className="px-3 py-1.5 rounded-lg bg-stone-800 text-white text-xs font-medium hover:bg-stone-700 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{showCreate ? '收起表单' : '新建任务'}</span>
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 md:p-6 space-y-4 max-w-5xl w-full mx-auto">
        {isDemo && (
          <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs space-y-1">
            <div className="font-semibold">离线演示模式已隔离正式任务看板</div>
            <p className="text-emerald-800/90">
              真实工作区中的任务记录与产物已安全隐藏且不可修改。如需创建或流转真实任务，请先点击顶部「退出 Demo」恢复正式团队。
            </p>
          </div>
        )}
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

        {/* 新建任务折叠表单 */}
        {showCreate && (
          <form
            onSubmit={handleCreateTask}
            className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-4"
          >
            <div className="text-sm font-semibold text-stone-800">派发新任务</div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="md:col-span-2">
                <label className="block text-xs text-stone-500 mb-1">任务标题 *</label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="例如：优化单测覆盖率 / 重构配置页"
                  className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400"
                />
              </div>

              <div className="md:col-span-2">
                <label className="block text-xs text-stone-500 mb-1">任务说明与验收标准</label>
                <textarea
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="写清背景、边界和希望产出的结果..."
                  className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400 resize-y"
                />
              </div>

              <div>
                <label className="block text-xs text-stone-500 mb-1">指派负责人（可选）</label>
                <select
                  value={assignee}
                  onChange={(e) => setAssignee(e.target.value)}
                  className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none"
                >
                  <option value="">不指定（群里自由认领）</option>
                  {selectableAgents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.emoji} {a.display_name} (@{a.id})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs text-stone-500 mb-1">互评人（可选）</label>
                  <select
                    value={reviewer}
                    onChange={(e) => setReviewer(e.target.value)}
                    className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none"
                  >
                    <option value="">未指定</option>
                    {selectableAgents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.display_name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-stone-500 mb-1">优先级</label>
                  <select
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as 'normal' | 'high' | 'low')}
                    className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none"
                  >
                    <option value="high">高优先级</option>
                    <option value="normal">普通</option>
                    <option value="low">低优先级</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-stone-100">
              <label className="flex items-center gap-2 text-xs text-stone-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoDispatch}
                  onChange={(e) => setAutoDispatch(e.target.checked)}
                  className="rounded accent-orange-500"
                />
                <span>创建后立刻在主群播报并唤醒 AI 开始处理</span>
              </label>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 rounded-xl bg-stone-800 text-white text-xs font-semibold hover:bg-stone-700 disabled:opacity-50 cursor-pointer"
              >
                确认创建
              </button>
            </div>
          </form>
        )}

        {/* 任务卡片列表 */}
        {filteredTasks.length === 0 ? (
          <div className="py-12 text-center text-sm text-stone-400">
            当前筛选条件下暂无任务
          </div>
        ) : (
          <div className="space-y-3">
            {filteredTasks.map((task) => {
              const needsOverride = task.status !== 'approved' &&
                !(task.pipeline_template === 'fast' && task.status === 'claimed') &&
                !(task.pipeline_template === 'review_first' && task.status === 'in_review')
              const st = STATUS_STYLE[task.status] ?? {
                label: task.status,
                cls: 'bg-stone-100 text-stone-600',
              }
              return (
                <article
                  key={task.id}
                  className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-mono text-stone-400">#{task.id}</span>
                        <h3 className="text-sm font-semibold text-stone-800">{task.title}</h3>
                        <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${st.cls}`}>
                          {st.label}
                        </span>
                        {task.priority === 'high' && (
                          <span className="text-[11px] px-2 py-0.5 rounded-full bg-rose-50 text-rose-600 border border-rose-200">
                            高优
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-3 text-xs text-stone-500">
                        <span className="inline-flex items-center gap-1">
                          <User className="w-3 h-3" />
                          负责人：{task.assignee ? `@${task.assignee}` : '待认领'}
                        </span>
                        {task.reviewer && <span>互评人：@{task.reviewer}</span>}
                      </div>
                    </div>

                    {/* 快捷状态推进按钮 */}
                    {task.status !== 'done' && (
                      <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                        {task.status === 'open' && (
                          <button disabled={busy} onClick={() => handleUpdateTask(task.id, 'start')}
                            className="px-2.5 py-1 rounded-lg border border-stone-200 text-xs cursor-pointer">
                            认领并开始
                          </button>
                        )}
                        {['claimed', 'changes_requested'].includes(task.status) && (
                          <button disabled={busy} onClick={() => handleUpdateTask(task.id, 'submit_for_review')}
                            className="px-2.5 py-1 rounded-lg border border-stone-200 text-xs cursor-pointer">
                            提交互评
                          </button>
                        )}
                        {task.status === 'in_review' && (
                          <>
                            <button
                              disabled={busy}
                              onClick={() => handleUpdateTask(task.id, 'approve')}
                              className="px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs hover:bg-emerald-100 flex items-center gap-1 cursor-pointer"
                            >
                              <Check className="w-3.5 h-3.5" /> 批准
                            </button>
                            <button
                              disabled={busy}
                              onClick={() => {
                                const note = window.prompt('请输入退回修改意见（可选）：')
                                if (note === null) return
                                void handleUpdateTask(task.id, 'request_changes', {
                                  review_comment: note.trim() || '请按讨论继续完善',
                                })
                              }}
                              className="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-700 border border-amber-200 text-xs hover:bg-amber-100 flex items-center gap-1 cursor-pointer"
                            >
                              <RotateCcw className="w-3.5 h-3.5" /> 退回
                            </button>
                          </>
                        )}
                        <button
                          disabled={busy}
                          onClick={() => {
                            const action = needsOverride ? '跳过剩余流程并强制结案' : '结案'
                            if (!window.confirm(`确认将任务 #${task.id}「${task.title}」${action}？`)) return
                            void handleUpdateTask(task.id, 'complete', { force: needsOverride })
                          }}
                          className="px-2.5 py-1 rounded-lg bg-stone-800 text-white text-xs hover:bg-stone-700 flex items-center gap-1 cursor-pointer"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" /> {needsOverride ? '强制结案' : '结案'}
                        </button>
                      </div>
                    )}
                  </div>

                  {task.description && (
                    <p className="text-xs text-stone-600 leading-relaxed whitespace-pre-wrap bg-stone-50 rounded-xl p-3 border border-stone-100">
                      {task.description}
                    </p>
                  )}

                  {task.result_summary && (
                    <div className="text-xs text-emerald-800 bg-emerald-50/70 border border-emerald-200/70 rounded-xl p-3">
                      <span className="font-semibold">产出总结：</span>
                      {task.result_summary}
                    </div>
                  )}

                  {task.review_comment && (
                    <div className="text-xs text-amber-900 bg-amber-50/70 border border-amber-200/70 rounded-xl p-3">
                      <span className="font-semibold">审查意见：</span>
                      {task.review_comment}
                    </div>
                  )}

                  {/* 任务产物文件列表 */}
                  {task.artifacts && task.artifacts.length > 0 && (
                    <div className="flex items-center gap-2 flex-wrap pt-1">
                      <span className="text-[11px] text-stone-400">产物文件：</span>
                      {task.artifacts.map((art) => (
                        <button
                          key={art.relativePath}
                          onClick={() => handlePreviewArtifact(task.id, art.name)}
                          className="px-2.5 py-1 rounded-lg bg-stone-100 hover:bg-amber-50 border border-stone-200 hover:border-amber-300 text-xs text-stone-700 flex items-center gap-1.5 cursor-pointer transition"
                        >
                          <FileText className="w-3.5 h-3.5 text-amber-600" />
                          <span>{art.name}</span>
                          <span className="text-[10px] text-stone-400">{formatSize(art.size)}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        )}
      </div>

      {/* 产物内容预览弹窗 */}
      {artifactPreview && (
        <div
          className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-6"
          onClick={() => setArtifactPreview(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-xl border border-stone-200 max-w-3xl w-full max-h-[80vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-stone-200 flex items-center justify-between">
              <div className="text-sm font-semibold text-stone-800 truncate">
                任务 #{artifactPreview.taskId} 产物：{artifactPreview.name}
              </div>
              <button
                onClick={() => setArtifactPreview(null)}
                className="w-7 h-7 rounded-lg hover:bg-stone-100 flex items-center justify-center text-stone-500 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <pre className="p-5 text-xs font-mono text-stone-700 overflow-auto whitespace-pre-wrap leading-relaxed select-text">
              {artifactPreview.content}
            </pre>
          </div>
        </div>
      )}
    </div>
  )
}
