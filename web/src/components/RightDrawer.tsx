import { X, Shield, ClipboardList, KanbanSquare } from 'lucide-react'
import { getAvatarColor } from '../lib/format'
import { AvatarBadge } from './AvatarBadge'
import type { AdapterRosterItem, RealAgent, TaskItem } from '../types/warroom'

interface RightDrawerProps {
  sessionName: string
  blackboardGoal: string
  roster: AdapterRosterItem[]
  agents?: RealAgent[]
  tasks: TaskItem[]
  onClose: () => void
}

export function RightDrawer({
  sessionName,
  blackboardGoal,
  roster,
  agents = [],
  tasks,
  onClose,
}: RightDrawerProps) {
  return (
    <>
      <div
        onClick={onClose}
        className="lg:hidden fixed inset-0 z-30 bg-black/25"
      />
      <aside className="fixed inset-y-0 right-0 z-40 w-[85vw] max-w-80 lg:static lg:w-80 bg-white border-l border-stone-200/80 p-4 shrink-0 flex flex-col gap-4 overflow-y-auto shadow-xl lg:shadow-none">
      {/* 顶栏 */}
      <div className="flex items-center justify-between border-b border-stone-100 pb-2.5 shrink-0">
        <div>
          <div className="text-sm font-semibold text-stone-800">工作区抽屉</div>
          <div className="text-[11px] text-stone-400">{sessionName}</div>
        </div>
        <button
          onClick={onClose}
          title="收起抽屉"
          className="w-7 h-7 rounded-lg hover:bg-stone-100 flex items-center justify-center text-stone-500 cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* 1. 公共白板目标 */}
      <section className="rounded-xl bg-amber-50/70 border border-amber-200/60 p-3">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-800 mb-1">
          <ClipboardList className="w-3.5 h-3.5" />
          <span>公共白板目标</span>
        </div>
        <p className="text-xs text-stone-700 leading-relaxed">
          {blackboardGoal || '暂未设置白板目标'}
        </p>
      </section>

      {/* 2. 成员在线与权限状态 */}
      <section>
        <div className="flex items-center gap-1.5 text-xs font-semibold text-stone-500 mb-2">
          <Shield className="w-3.5 h-3.5" />
          <span>成员状态与权限</span>
        </div>
        <div className="space-y-1.5">
          {roster.map((item) => {
            const ag = agents.find((a) => a.id === item.agentId)
            return (
              <div
                key={item.agentId}
                className="flex items-center justify-between px-2.5 py-2 rounded-lg bg-stone-50 border border-stone-200/60"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    title={
                      (item.availabilityStatus ?? (item.online ? 'online' : 'offline')) === 'online'
                        ? '已验证在线'
                        : item.availabilityStatus === 'unverified'
                          ? item.statusHint || '已配置 · 待测活或调用验证'
                          : item.statusHint || '离线 / 未就绪'
                    }
                    className={`w-2 h-2 rounded-full shrink-0 ${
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
                      sizeClass="w-5 h-5 text-[11px]"
                      alt={ag.display_name || item.displayName}
                    />
                  )}
                  <span className="text-xs font-medium text-stone-700 truncate">
                    {ag?.display_name || item.displayName}
                  </span>
                </div>
                <span className="text-[11px] px-1.5 py-0.5 rounded bg-white border border-stone-200 text-stone-600 font-mono shrink-0">
                  {item.level}
                </span>
              </div>
            )
          })}
        </div>
      </section>

      {/* 3. 最近任务列表 */}
      <section>
        <div className="flex items-center gap-1.5 text-xs font-semibold text-stone-500 mb-2">
          <KanbanSquare className="w-3.5 h-3.5" />
          <span>任务看板 ({tasks.length})</span>
        </div>
        <div className="space-y-2">
          {tasks.map((task) => (
            <div
              key={task.id}
              className="p-2.5 rounded-lg bg-stone-50 border border-stone-200/60"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-stone-800 truncate">
                  #{task.id} {task.title}
                </span>
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded-full shrink-0 ${
                    task.status === 'done'
                      ? 'bg-emerald-100 text-emerald-700'
                      : 'bg-amber-100 text-amber-700'
                  }`}
                >
                  {task.status}
                </span>
              </div>
              {task.result_summary && (
                <p className="text-[11px] text-stone-500 mt-1 line-clamp-2">
                  {task.result_summary}
                </p>
              )}
            </div>
          ))}
        </div>
      </section>
    </aside>
    </>
  )
}