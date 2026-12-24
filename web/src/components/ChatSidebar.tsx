import { memo, useEffect, useState } from 'react'
import { Search, Plus, Wifi, WifiOff, Pencil, Trash2 } from 'lucide-react'
import { formatTime } from '../lib/format'
import { AvatarBadge } from './AvatarBadge'
import type { RealMessage } from '../types/warroom'

export interface SessionItem {
  id: string
  kind: 'room' | 'agent' | 'custom-agent'
  targetId: string
  name: string
  avatarText: string
  avatarUrl?: string | null
  avatarClass: string
  subtitle: string
}

interface ChatSidebarProps {
  className?: string
  connected: boolean
  sessions: SessionItem[]
  activeSessionId: string
  searchText: string
  messagesByTopic: Record<string, RealMessage[]>
  onSearchChange: (value: string) => void
  onSelectSession: (sessionId: string) => void
  onAddAgent?: () => void
  onEditSession?: (session: SessionItem) => void
  onClearSessionAvatar?: (session: SessionItem) => void
}

export const ChatSidebar = memo(function ChatSidebar({
  className = 'w-72',
  connected,
  sessions,
  activeSessionId,
  searchText,
  messagesByTopic,
  onSearchChange,
  onSelectSession,
  onAddAgent,
  onEditSession,
  onClearSessionAvatar,
}: ChatSidebarProps) {
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    session: SessionItem
  } | null>(null)

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [contextMenu])

  function handleContextMenu(e: React.MouseEvent, session: SessionItem) {
    if (!onEditSession) return
    e.preventDefault()
    const menuWidth = 196
    const menuHeight = session.avatarUrl ? 116 : 78
    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 8)
    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 8)
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), session })
  }

  return (
    <section className={`bg-[#fafaf9] border-r border-stone-200/80 flex-col shrink-0 ${className}`}>
      <div className="h-14 px-4 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2">
          <h1 className="text-base font-semibold tracking-tight">聊天</h1>
          <span
            title={connected ? 'SSE 实时连接中' : '未连接'}
            className={`inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded-full ${
              connected ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-600'
            }`}
          >
            {connected ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
            {connected ? '实时' : '离线'}
          </span>
        </div>
        <button
          title={onAddAgent ? '添加新协作 Agent' : '跳到我的小记'}
          onClick={() => (onAddAgent ? onAddAgent() : onSelectSession('note:self'))}
          className="w-7 h-7 rounded-lg hover:bg-stone-200/70 flex items-center justify-center text-stone-600 cursor-pointer"
        >
          <Plus className="w-4 h-4" />
        </button>
      </div>

      <div className="px-3 pb-3 shrink-0">
        <div className="flex items-center gap-2 bg-stone-200/60 rounded-lg px-3 py-1.5 text-sm text-stone-500">
          <Search className="w-4 h-4 shrink-0" />
          <input
            type="text"
            value={searchText}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜索会话"
            className="bg-transparent outline-none w-full text-stone-700 placeholder:text-stone-400"
          />
        </div>
      </div>

      <div
        onScroll={() => setContextMenu(null)}
        className="flex-1 overflow-y-auto px-2 py-1 space-y-1"
      >
        {sessions.map((session) => {
          const isActive = session.id === activeSessionId
          const list = messagesByTopic[session.id] ?? []
          const lastMsg = list[list.length - 1]

          return (
            <div
              key={session.id}
              onClick={() => onSelectSession(session.id)}
              onContextMenu={(e) => handleContextMenu(e, session)}
              title="右键可修改名称与头像"
              className={`flex items-center gap-3 px-2.5 py-2.5 rounded-xl cursor-pointer transition ${
                isActive ? 'bg-[#f1ece1]' : 'hover:bg-stone-200/50'
              }`}
            >
              <AvatarBadge
                avatarUrl={session.avatarUrl}
                fallbackText={session.avatarText}
                fallbackClass={session.avatarClass}
                sizeClass="w-10 h-10 text-sm font-semibold"
                alt={session.name}
              />
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-1">
                  <span className="text-sm font-semibold truncate">{session.name}</span>
                  <span className="text-[11px] text-stone-400 shrink-0">
                    {lastMsg ? formatTime(lastMsg.created_at) : ''}
                  </span>
                </div>
                <p className="text-xs text-stone-500 truncate mt-0.5">
                  {lastMsg ? lastMsg.content.replace(/\n/g, ' ') : session.subtitle}
                </p>
              </div>
              {onEditSession && (
                <button
                  type="button"
                  title="修改名称与头像"
                  onClick={(e) => {
                    e.stopPropagation()
                    onEditSession(session)
                  }}
                  className="md:hidden p-1.5 rounded-lg text-stone-400 hover:text-stone-700 hover:bg-stone-200/60 shrink-0 cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )
        })}
      </div>

      {contextMenu && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="fixed z-50 w-48 bg-white rounded-xl border border-stone-200/90 shadow-lg py-1.5 text-xs text-stone-700"
        >
          <div className="px-3 py-1.5 border-b border-stone-100 flex items-center gap-2 text-[11px] text-stone-500">
            <AvatarBadge
              avatarUrl={contextMenu.session.avatarUrl}
              fallbackText={contextMenu.session.avatarText}
              fallbackClass={contextMenu.session.avatarClass}
              sizeClass="w-5 h-5 text-[11px]"
              alt={contextMenu.session.name}
            />
            <span className="truncate font-medium text-stone-700">{contextMenu.session.name}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              const target = contextMenu.session
              setContextMenu(null)
              onEditSession?.(target)
            }}
            className="w-full px-3 py-2 text-left hover:bg-amber-50 hover:text-amber-900 flex items-center gap-2 cursor-pointer"
          >
            <Pencil className="w-3.5 h-3.5 text-orange-500" />
            <span>修改名称与头像</span>
          </button>
          {contextMenu.session.avatarUrl && onClearSessionAvatar && (
            <button
              type="button"
              onClick={() => {
                const target = contextMenu.session
                setContextMenu(null)
                onClearSessionAvatar(target)
              }}
              className="w-full px-3 py-2 text-left hover:bg-rose-50 hover:text-rose-700 flex items-center gap-2 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5 text-rose-500" />
              <span>清除图片头像</span>
            </button>
          )}
        </div>
      )}
    </section>
  )
})
