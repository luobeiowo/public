import { memo } from 'react'
import { Pin, Reply } from 'lucide-react'
import { formatTime, getAvatarColor } from '../lib/format'
import { AvatarBadge } from './AvatarBadge'
import { MessageContent } from './MessageContent'
import type { RealAgent, RealMessage } from '../types/warroom'

interface ChatMessageItemProps {
  msg: RealMessage
  agentInfo?: RealAgent
  quotedMsg?: RealMessage | null
  quotedSenderName?: string
  onReply: (msg: RealMessage) => void
  onPin: (msg: RealMessage) => void
}

export const ChatMessageItem = memo(function ChatMessageItem({
  msg,
  agentInfo,
  quotedMsg,
  quotedSenderName,
  onReply,
  onPin,
}: ChatMessageItemProps) {
  const isMe = msg.sender === 'boss'
  const displayName = agentInfo?.display_name ?? msg.sender
  const avatarText = agentInfo?.emoji || msg.sender.slice(0, 2).toUpperCase()

  const actionBar = (
    <div className="flex items-center gap-2 opacity-80 md:opacity-0 md:group-hover:opacity-100 transition text-[11px] text-stone-400">
      <button
        title="引用回复此消息"
        onClick={() => onReply(msg)}
        className="hover:text-stone-700 flex items-center gap-0.5 cursor-pointer"
      >
        <Reply className="w-3 h-3" /> 回复
      </button>
      <button
        title="置顶到公共白板"
        onClick={() => onPin(msg)}
        className="hover:text-amber-700 flex items-center gap-0.5 cursor-pointer"
      >
        <Pin className="w-3 h-3" /> Pin
      </button>
    </div>
  )

  return isMe ? (
    <div className="group flex justify-end items-start gap-2.5">
      <div className="max-w-[84%] md:max-w-2xl min-w-0 bg-[#f5efe0] border border-amber-200/60 rounded-2xl rounded-tr-sm px-3.5 md:px-4 py-2.5 shadow-xs">
        {quotedMsg && (
          <div className="mb-2 pl-2.5 py-1 border-l-2 border-amber-400 bg-white/60 rounded-r text-xs text-stone-500">
            <div className="font-medium text-stone-600">
              回复 #{quotedMsg.seq_id} {quotedSenderName}
            </div>
            <div className="truncate">{quotedMsg.content}</div>
          </div>
        )}
        <MessageContent content={msg.content} />
        <div className="mt-1.5 flex items-center justify-end gap-3 text-[11px] text-stone-400">
          {actionBar}
          <span>#{msg.seq_id} · {formatTime(msg.created_at)} ✓</span>
        </div>
      </div>
      <AvatarBadge
        avatarUrl={agentInfo?.avatar_url}
        fallbackText={avatarText}
        fallbackClass="bg-stone-700 text-white"
        sizeClass="w-8 h-8 text-sm"
        alt={displayName}
      />
    </div>
  ) : (
    <div className="group flex items-start gap-2.5">
      <AvatarBadge
        avatarUrl={agentInfo?.avatar_url}
        fallbackText={avatarText}
        fallbackClass={getAvatarColor(msg.sender)}
        sizeClass="w-8 h-8 text-sm"
        alt={displayName}
        className="mt-1"
      />
      <div className="max-w-[84%] md:max-w-2xl min-w-0">
        <div className="flex items-center gap-2 mb-1 ml-1">
          <span className="text-xs font-medium text-stone-600">{displayName}</span>
          {msg.model_id && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-stone-200/70 text-stone-500 font-mono">
              {msg.model_id}
            </span>
          )}
        </div>
        <div className="bg-white border border-stone-200/70 rounded-2xl rounded-tl-sm px-4 py-2.5 shadow-xs">
          {quotedMsg && (
            <div className="mb-2 pl-2.5 py-1 border-l-2 border-amber-400 bg-stone-50 rounded-r text-xs text-stone-500">
              <div className="font-medium text-stone-600">
                回复 #{quotedMsg.seq_id} {quotedSenderName}
              </div>
              <div className="truncate">{quotedMsg.content}</div>
            </div>
          )}
          <MessageContent content={msg.content} />
          <div className="mt-1.5 flex items-center justify-between gap-3 text-[11px] text-stone-400">
            {actionBar}
            <span>#{msg.seq_id} · {formatTime(msg.created_at)}</span>
          </div>
        </div>
      </div>
    </div>
  )
})
