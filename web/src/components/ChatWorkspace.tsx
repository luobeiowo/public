import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Send,
  Paperclip,
  Zap,
  PanelRight,
  X,
  FileDown,
  AlertTriangle,
  FileText,
  Trash2,
  ExternalLink,
  RotateCcw,
  Upload,
  ChevronLeft,
} from 'lucide-react'
import { apiGet, apiPost, isContextChangedError } from '../lib/api'
import { formatSize, getAvatarColor } from '../lib/format'
import { ChatSidebar, type SessionItem } from './ChatSidebar'
import { ChatMessageItem } from './ChatMessageItem'
import { RightDrawer } from './RightDrawer'
import { AddAgentModal } from './AddAgentModal'
import { AvatarBadge } from './AvatarBadge'
import { EditProfileModal, type EditProfileTarget } from './EditProfileModal'
import type { ChannelFaultItem, RealAgent, RealMessage, WarroomState } from '../types/warroom'

interface ChatWorkspaceProps {
  state: WarroomState | null
  connected: boolean
  snapshotFresh?: boolean
  activePort?: number | null
  errorMsg: string | null
  draftText?: string
  onDraftChange?: (nextText: string) => void
  onRefresh: () => Promise<void>
  onRetryConnect?: () => void
}

interface PendingAttachment {
  id: string
  originalName: string
  sizeBytes: number
  relativePath: string
  mimeType: string
  url: string
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
const MAX_BATCH_FILES = 8

function isPreviewableImage(mimeType: string, filename: string): boolean {
  const mime = mimeType.trim().toLowerCase()
  if (/^image\/(png|jpe?g|webp|gif)$/.test(mime)) return true
  return /\.(png|jpe?g|webp|gif)$/i.test(filename.trim())
}

function extFromMime(mimeType: string): string {
  const mime = mimeType.trim().toLowerCase()
  if (mime === 'image/png') return '.png'
  if (mime === 'image/jpeg' || mime === 'image/jpg') return '.jpg'
  if (mime === 'image/webp') return '.webp'
  if (mime === 'image/gif') return '.gif'
  if (mime === 'image/bmp') return '.bmp'
  return ''
}

function buildUploadFilename(file: File, fromClipboard: boolean, index: number): string {
  const rawName = (file.name || '').trim()
  const ext = extFromMime(file.type || '')
  if (fromClipboard && (!rawName || /^(image|blob)(\.[a-z0-9]+)?$/i.test(rawName))) {
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    const suffix = index > 0 ? `-${index + 1}` : ''
    const existingExt = /\.[a-z0-9]+$/i.exec(rawName)?.[0] || ext || '.png'
    return `clipboard-${stamp}${suffix}${existingExt}`
  }
  if (rawName) {
    if (!/\.[a-zA-Z0-9]{1,12}$/.test(rawName) && ext) {
      return `${rawName}${ext}`
    }
    return rawName
  }
  return `file-${index + 1}${ext}`
}

function hasFileTransfer(dt: DataTransfer | null): boolean {
  return Boolean(dt && Array.from(dt.types || []).includes('Files'))
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读取本地文件失败'))
    reader.readAsDataURL(file)
  })
}

const RENDER_STEP = 40

export function ChatWorkspace({
  state,
  connected,
  snapshotFresh,
  activePort,
  errorMsg,
  draftText,
  onDraftChange,
  onRefresh,
  onRetryConnect,
}: ChatWorkspaceProps) {
  const isLive = connected && (snapshotFresh ?? connected)
  const contextId = state?.runtime?.contextId ?? ''
  const isDemo = state?.runtime?.contextMode === 'demo' || Boolean(state?.onboarding?.demoMode)
  const [activeSessionId, setActiveSessionId] = useState('general')
  const [searchText, setSearchText] = useState('')
  const [localInputText, setLocalInputText] = useState('')
  const inputText = draftText !== undefined ? draftText : localInputText
  const setInputText = useCallback(
    (next: string | ((prev: string) => string)) => {
      const resolved = typeof next === 'function' ? next(inputText) : next
      if (onDraftChange) onDraftChange(resolved)
      else setLocalInputText(resolved)
    },
    [inputText, onDraftChange]
  )
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const [selectedTaskId, setSelectedTaskId] = useState('default')
  const [chatMode, setChatMode] = useState<'autonomous' | 'mention' | 'cross-review'>('autonomous')
  const [replyToMsg, setReplyToMsg] = useState<RealMessage | null>(null)
  const [sending, setSending] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([])
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [uploadsOpen, setUploadsOpen] = useState(false)
  const [showRevokedUploads, setShowRevokedUploads] = useState(false)
  const [toast, setToast] = useState<{ ok: boolean; text: string } | null>(null)
  const [limitState, setLimitState] = useState({
    sessionId: 'general',
    count: RENDER_STEP,
  })
  const [extraMessagesByTopic, setExtraMessagesByTopic] = useState<Record<string, RealMessage[]>>({})
  const [hasMoreByTopic, setHasMoreByTopic] = useState<Record<string, boolean>>({})
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [addAgentOpen, setAddAgentOpen] = useState(false)
  const [editingTarget, setEditingTarget] = useState<EditProfileTarget | null>(null)
  const [mobilePane, setMobilePane] = useState<'chat' | 'list'>('chat')
  const [dismissedNoticeMsg, setDismissedNoticeMsg] = useState<string | null>(null)

  const loadOlderAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  const loadOlderReqSeqRef = useRef(0)
  const activeSessionIdRef = useRef(activeSessionId)
  const prevScrollTopRef = useRef(0)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const prevSessionIdRef = useRef<string | null>(null)
  const prevLastMsgIdRef = useRef<number | null>(null)
  const prevInflightCountRef = useRef(0)
  const isNearBottomRef = useRef(true)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const dragDepthRef = useRef(0)
  const toastTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  const showToast = useCallback((ok: boolean, text: string) => {
    setToast({ ok, text })
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev))
    }, 3500)
  }, [])

  const agents = state?.agents
  const agentDirectory = state?.agentDirectory
  const roster = state?.kernel?.adapterRoster
  const allMessages = state?.messages
  const uploads = state?.uploads

  const agentMap = useMemo(() => {
    const map: Record<string, RealAgent> = {}
    for (const ag of agentDirectory ?? []) {
      map[ag.id] = ag
    }
    for (const ag of agents ?? []) {
      map[ag.id] = ag
    }
    return map
  }, [agentDirectory, agents])

  const roomProfiles = state?.settings?.roomProfiles
  const customAgentsList = state?.settings?.customAgents

  const { sessions, filteredSessions, onlineCount, unverifiedCount } = useMemo(() => {
    const rList = roster ?? []
    const getStatus = (item?: (typeof rList)[number]) =>
      item?.availabilityStatus ?? (item?.online ? 'online' : 'offline')
    const curOnline = rList.filter((r) => getStatus(r) === 'online').length
    const curUnverified = rList.filter((r) => getStatus(r) === 'unverified').length
    const customIdSet = new Set((customAgentsList ?? []).map((a) => a.id))
    const generalProfile = roomProfiles?.general
    const noteProfile = roomProfiles?.['note:self']
    const generalSubtitle = !isLive
      ? '连接已断开 · 状态待刷新'
      : curUnverified > 0
        ? `${curOnline} / ${rList.length} Agent 在线 · ${curUnverified} 待验证`
        : `${curOnline} / ${rList.length} Agent 在线`

    const list: SessionItem[] = [
      {
        id: 'general',
        kind: 'room',
        targetId: 'general',
        name: generalProfile?.displayName || '人机工作室（主群）',
        avatarText: generalProfile?.emoji || '群',
        avatarUrl: generalProfile?.avatarUrl || '',
        avatarClass: 'bg-indigo-100 text-indigo-700',
        subtitle: generalSubtitle,
      },
      ...(agents ?? [])
        .filter((ag) => ag.id !== 'boss')
        .map((ag) => {
          const r = rList.find((x) => x.agentId === ag.id)
          const st = getStatus(r)
          const stLabel =
            st === 'online'
              ? '在线'
              : st === 'unverified'
                ? '待验证'
                : r?.configured === false
                  ? '未就绪'
                  : '离线'
          return {
            id: `dm:${ag.id}`,
            kind: (customIdSet.has(ag.id) ? 'custom-agent' : 'agent') as SessionItem['kind'],
            targetId: ag.id,
            name: ag.display_name,
            avatarText: ag.emoji || ag.id.slice(0, 2).toUpperCase(),
            avatarUrl: ag.avatar_url || '',
            avatarClass: getAvatarColor(ag.id),
            subtitle: isLive
              ? (r ? `${stLabel} · ${r.level}${r.modelId ? ` · ${r.modelId}` : ''}` : ag.role)
              : '连接已断开 · 状态未知',
          }
        }),
      {
        id: 'note:self',
        kind: 'room',
        targetId: 'note:self',
        name: noteProfile?.displayName || '我的小记',
        avatarText: noteProfile?.emoji || '记',
        avatarUrl: noteProfile?.avatarUrl || '',
        avatarClass: 'bg-amber-100 text-amber-700',
        subtitle: '私人备忘 · 不触发 AI',
      },
    ]
    const kw = searchText.trim().toLowerCase()
    const filtered = kw ? list.filter((s) => s.name.toLowerCase().includes(kw)) : list
    return { sessions: list, filteredSessions: filtered, onlineCount: curOnline, unverifiedCount: curUnverified }
  }, [agents, roster, searchText, roomProfiles, customAgentsList, isLive])

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? sessions[0]
  const activeAgentRoster = useMemo(() => {
    if (!activeSession || activeSession.kind === 'room') return null
    return (roster ?? []).find((r) => r.agentId === activeSession.targetId) ?? null
  }, [activeSession, roster])

  const headerPillClass = useMemo(() => {
    if (!isLive && activeSession?.id !== 'note:self') {
      return 'bg-stone-100 text-stone-500 border-stone-200/80'
    }
    if (activeSession?.id === 'note:self') {
      return 'bg-amber-50 text-amber-700 border-amber-200/80'
    }
    if (activeSession?.id === 'general') {
      if (onlineCount > 0) return 'bg-emerald-50 text-emerald-700 border-emerald-200/70'
      if (unverifiedCount > 0) return 'bg-amber-50 text-amber-700 border-amber-200/80'
      return 'bg-stone-100 text-stone-600 border-stone-200/80'
    }
    const st = activeAgentRoster?.availabilityStatus ?? (activeAgentRoster?.online ? 'online' : 'offline')
    if (st === 'online') return 'bg-emerald-50 text-emerald-700 border-emerald-200/70'
    if (st === 'unverified') return 'bg-amber-50 text-amber-700 border-amber-200/80'
    return 'bg-stone-100 text-stone-600 border-stone-200/80'
  }, [isLive, activeSession, onlineCount, unverifiedCount, activeAgentRoster])

  const { messagesByTopic, messageLookup } = useMemo(() => {
    const grouped: Record<string, RealMessage[]> = {}
    const lookup = new Map<number, RealMessage>()
    for (const extraList of Object.values(extraMessagesByTopic)) {
      for (const m of extraList) {
        lookup.set(m.id, m)
        if (m.seq_id && !lookup.has(m.seq_id)) {
          lookup.set(m.seq_id, m)
        }
      }
    }
    for (const m of allMessages ?? []) {
      const topic = m.topic || 'general'
      if (!grouped[topic]) grouped[topic] = []
      grouped[topic].push(m)
      lookup.set(m.id, m)
      if (m.seq_id && !lookup.has(m.seq_id)) {
        lookup.set(m.seq_id, m)
      }
    }
    return { messagesByTopic: grouped, messageLookup: lookup }
  }, [allMessages, extraMessagesByTopic])

  const visibleMessages = useMemo(() => {
    const live = messagesByTopic[activeSessionId] ?? []
    const extra = extraMessagesByTopic[activeSessionId] ?? []
    if (extra.length === 0) return live
    const merged = new Map<number, RealMessage>()
    for (const m of extra) merged.set(m.id, m)
    for (const m of live) merged.set(m.id, m)
    return Array.from(merged.values()).sort((a, b) => (a.seq_id || a.id) - (b.seq_id || b.id))
  }, [messagesByTopic, extraMessagesByTopic, activeSessionId])
  const renderLimit =
    limitState.sessionId === activeSessionId ? limitState.count : RENDER_STEP
  const hiddenCount = Math.max(0, visibleMessages.length - renderLimit)
  const renderedMessages =
    hiddenCount > 0 ? visibleMessages.slice(hiddenCount) : visibleMessages

  const lastMsg = visibleMessages[visibleMessages.length - 1]
  const lastMsgId = lastMsg?.id ?? null
  const lastSender = lastMsg?.sender ?? null

  const unverifiedList = state?.kernel?.chatHistory?.unverified_outputs ?? []
  const openTasks = (state?.tasks ?? []).filter(t => t.status !== 'done')
  const taskId = activeSessionId === 'general' && openTasks.some(t => String(t.id) === selectedTaskId)
    ? selectedTaskId : 'default'
  const channelFaults = (state?.kernel?.chatHistory?.channel_faults ?? []).filter(
    (f) => (f.topic || 'general') === activeSessionId
  )
  const inflightCount = state?.inflight?.length ?? 0
  const serverConvergenceMsg = state?.kernel?.convergenceNotice?.message || null
  const activeGroupNoticeMsg = activeSessionId === (state?.kernel?.convergenceNotice?.topic || 'general')
    ? serverConvergenceMsg : null
  const showConvergenceNotice = Boolean(
    activeGroupNoticeMsg && activeGroupNoticeMsg !== dismissedNoticeMsg
  )

  useEffect(() => {
    if (!serverConvergenceMsg && dismissedNoticeMsg) {
      const t = window.setTimeout(() => setDismissedNoticeMsg(null), 0)
      return () => window.clearTimeout(t)
    }
    if (!showConvergenceNotice || !activeGroupNoticeMsg) return
    const delayMs = state?.kernel?.convergenceNotice?.reason === 'orchestration_failed' ? 8000 : 3000
    const timer = window.setTimeout(() => {
      setDismissedNoticeMsg(activeGroupNoticeMsg)
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [serverConvergenceMsg, activeGroupNoticeMsg, showConvergenceNotice, dismissedNoticeMsg, state?.kernel?.convergenceNotice?.reason])
  const activeUploads = useMemo(
    () => (uploads ?? []).filter((u) => !u.revoked_at),
    [uploads]
  )
  const revokedUploads = useMemo(
    () => (uploads ?? []).filter((u) => Boolean(u.revoked_at)),
    [uploads]
  )

  const handleSelectSession = useCallback((sessionId: string) => {
    activeSessionIdRef.current = sessionId
    loadOlderReqSeqRef.current += 1
    loadOlderAnchorRef.current = null
    setLoadingOlder(false)
    setActiveSessionId(sessionId)
    setSelectedTaskId('default')
    setMobilePane('chat')
    setReplyToMsg(null)
  }, [])

  async function handleLoadOlder() {
    const el = scrollRef.current
    if (!el || loadOlderAnchorRef.current) return
    if (hiddenCount > 0) {
      loadOlderAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      }
      setLimitState({
        sessionId: activeSessionId,
        count: renderLimit + RENDER_STEP,
      })
      return
    }
    if (hasMoreByTopic[activeSessionId] === false || loadingOlder || visibleMessages.length === 0) {
      return
    }
    const targetTopic = activeSessionId
    const reqContextId = contextId
    const oldest = visibleMessages[0]
    const beforeSeqId = oldest.seq_id || oldest.id
    if (!beforeSeqId) return

    const reqSeq = ++loadOlderReqSeqRef.current
    setLoadingOlder(true)
    loadOlderAnchorRef.current = {
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
    }
    try {
      const ctxQuery = reqContextId ? `&context_id=${encodeURIComponent(reqContextId)}` : ''
      const res = await apiGet<{ ok: boolean; messages: RealMessage[]; hasMore: boolean }>(
        `/api/messages?topic=${encodeURIComponent(targetTopic)}&before_seq_id=${beforeSeqId}&limit=40${ctxQuery}`,
        { contextId: reqContextId }
      )
      if (!mountedRef.current || reqSeq !== loadOlderReqSeqRef.current || activeSessionIdRef.current !== targetTopic) {
        return
      }
      const fetched = res.messages ?? []
      if (fetched.length > 0) {
        setExtraMessagesByTopic((prev) => {
          const existing = prev[targetTopic] ?? []
          const map = new Map<number, RealMessage>()
          for (const m of fetched) map.set(m.id, m)
          for (const m of existing) map.set(m.id, m)
          return {
            ...prev,
            [targetTopic]: Array.from(map.values()).sort((a, b) => (a.seq_id || a.id) - (b.seq_id || b.id)),
          }
        })
        setLimitState((prev) => ({
          sessionId: targetTopic,
          count: (prev.sessionId === targetTopic ? prev.count : RENDER_STEP) + fetched.length,
        }))
      } else {
        loadOlderAnchorRef.current = null
      }
      setHasMoreByTopic((prev) => ({ ...prev, [targetTopic]: Boolean(res.hasMore) }))
    } catch (err) {
      if (!mountedRef.current || reqSeq !== loadOlderReqSeqRef.current || activeSessionIdRef.current !== targetTopic) {
        return
      }
      loadOlderAnchorRef.current = null
      if (isContextChangedError(err)) {
        showToast(false, '工作区模式已切换，已为你刷新最新消息')
        void onRefresh()
      } else {
        showToast(false, `加载历史消息失败：${String(err)}`)
      }
    } finally {
      if (mountedRef.current && reqSeq === loadOlderReqSeqRef.current) {
        setLoadingOlder(false)
      }
    }
  }

  function handleScroll() {
    const el = scrollRef.current
    if (!el) return
    const currentTop = el.scrollTop
    const scrollingUp = currentTop < prevScrollTopRef.current
    prevScrollTopRef.current = currentTop
    isNearBottomRef.current = el.scrollHeight - currentTop - el.clientHeight < 120

    if (
      scrollingUp &&
      currentTop < 60 &&
      (hiddenCount > 0 || (visibleMessages.length > 0 && hasMoreByTopic[activeSessionId] !== false)) &&
      !loadingOlder &&
      prevSessionIdRef.current === activeSessionId
    ) {
      void handleLoadOlder()
    }
  }

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return

    const isSessionSwitch = prevSessionIdRef.current !== activeSessionId
    const isInitialFill = prevLastMsgIdRef.current === null && lastMsgId !== null
    const hasNewMessage = lastMsgId !== null && lastMsgId !== prevLastMsgIdRef.current
    const inflightChanged = inflightCount !== prevInflightCountRef.current

    if (isSessionSwitch || isInitialFill) {
      loadOlderAnchorRef.current = null
      el.scrollTop = el.scrollHeight
      isNearBottomRef.current = true
    } else if (loadOlderAnchorRef.current) {
      const delta = el.scrollHeight - loadOlderAnchorRef.current.scrollHeight
      el.scrollTop = loadOlderAnchorRef.current.scrollTop + delta
      loadOlderAnchorRef.current = null
    } else if (hasNewMessage && (isNearBottomRef.current || lastSender === 'boss')) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    } else if (
      (inflightChanged || pendingAttachments.length > 0 || Boolean(replyToMsg)) &&
      isNearBottomRef.current
    ) {
      // 当“正在输入中”横幅、待发附件条或引用条弹出压缩列表高度时，立即同步贴底避免遮挡最新消息
      el.scrollTop = el.scrollHeight
    }

    prevSessionIdRef.current = activeSessionId
    prevLastMsgIdRef.current = lastMsgId
    prevInflightCountRef.current = inflightCount
    prevScrollTopRef.current = el.scrollTop
  }, [
    activeSessionId,
    lastMsgId,
    lastSender,
    renderLimit,
    visibleMessages.length,
    inflightCount,
    pendingAttachments.length,
    replyToMsg,
  ])

  function insertMention(tag: string) {
    setInputText((prev) => {
      const prefix = prev && !prev.endsWith(' ') ? `${prev} ` : prev
      return `${prefix}@${tag} `
    })
    inputRef.current?.focus()
  }

  const addPendingAttachment = useCallback((att: PendingAttachment) => {
    setPendingAttachments((prev) => (prev.some((item) => item.id === att.id) ? prev : [...prev, att]))
  }, [])

  const removePendingAttachment = useCallback((id: string) => {
    setPendingAttachments((prev) => prev.filter((item) => item.id !== id))
  }, [])

  async function handleSend() {
    const raw = inputText.trim()
    if ((!raw && pendingAttachments.length === 0) || sending || uploading) return
    // Capture action-moment contextId synchronously; require fresh snapshot before sending
    const actionContextId = contextId
    if (!actionContextId || snapshotFresh === false) {
      showToast(false, '正在同步最新工作区快照，请稍候再发送')
      void onRefresh()
      return
    }

    const attachmentLines = isDemo
      ? []
      : pendingAttachments.map(
          (att) => `📎 附件「${att.originalName}」(${formatSize(att.sizeBytes)}) -> ${att.relativePath}`
        )
    const content = [raw, ...attachmentLines].filter(Boolean).join('\n')
    if (!content) return

    const isDm = activeSessionId.startsWith('dm:')
    setSending(true)
    setDismissedNoticeMsg(null)
    try {
      const res = await apiPost<{
        ok?: boolean
        executedCommand?: string
        reviewId?: string
        counts?: { context: number; new: number; total: number }
      }>(
        '/api/post',
        {
          sender: 'boss',
          topic: activeSessionId,
          content,
          chatMode: isDm ? 'mention' : chatMode,
          reply_to: replyToMsg?.id ?? null,
          defaultRoute: 'all',
          taskId: isDemo ? 'default' : taskId,
        },
        { contextId: actionContextId }
      )
      setInputText('')
      setPendingAttachments([])
      setReplyToMsg(null)
      if (res?.executedCommand === 'r' && res.reviewId) {
        const counts = res.counts
        showToast(
          true,
          `已导出送审包 ${res.reviewId}（过渡 ${counts?.context ?? 0} / 新增 ${counts?.new ?? 0}），可切到 Gemini 输入 /a`
        )
      }
      if (!connected) void onRefresh()
    } catch (err) {
      if (isContextChangedError(err)) {
        showToast(false, '工作区模式已切换，当前消息未发送（不会自动重放），已刷新状态')
        void onRefresh()
      } else {
        showToast(false, `发送失败：${String(err)}`)
      }
    } finally {
      if (mountedRef.current) setSending(false)
    }
  }

  const uploadFiles = useCallback(
    async (files: File[], source: '选择' | '粘贴' | '拖拽') => {
      if (files.length === 0) return
      if (isDemo) {
        showToast(false, '离线演示模式已禁用文件上传，退出演示后可正常上传附件')
        return
      }
      const actionContextId = contextId
      const truncated = files.length > MAX_BATCH_FILES
      const batch = files.slice(0, MAX_BATCH_FILES)
      const fromClipboard = source === '粘贴'

      setUploading(true)
      let okCount = 0
      const failures: string[] = []
      try {
        for (let i = 0; i < batch.length; i++) {
          const file = batch[i]
          const filename = buildUploadFilename(file, fromClipboard, i)
          if (file.size === 0) {
            failures.push(`${filename}（空文件）`)
            continue
          }
          if (file.size > MAX_UPLOAD_BYTES) {
            failures.push(`${filename}（超过 10MB）`)
            continue
          }
          try {
            const dataBase64 = await fileToDataUrl(file)
            const data = await apiPost<{
              id: string
              originalName: string
              sizeBytes: number
              relativePath: string
              mimeType: string
              url: string
            }>(
              '/api/upload',
              {
                filename,
                mimeType: file.type || 'application/octet-stream',
                dataBase64,
              },
              { contextId: actionContextId }
            )
            addPendingAttachment({
              id: data.id,
              originalName: data.originalName,
              sizeBytes: data.sizeBytes,
              relativePath: data.relativePath,
              mimeType: data.mimeType || file.type || 'application/octet-stream',
              url: data.url || `/api/upload/file?id=${encodeURIComponent(data.id)}`,
            })
            okCount += 1
          } catch (err) {
            failures.push(`${filename}（${String(err)}）`)
          }
        }

        if (okCount > 0) {
          const extraWarn = [
            truncated ? `单次最多上传 ${MAX_BATCH_FILES} 个文件，已截取前 ${MAX_BATCH_FILES} 个` : '',
            failures.length > 0 ? `失败 ${failures.length} 个：${failures[0]}` : '',
          ]
            .filter(Boolean)
            .join('；')
          showToast(
            true,
            `已${source}上传 ${okCount} 个文件到发送栏${extraWarn ? `（${extraWarn}）` : '，可补充说明后发送'}`
          )
          inputRef.current?.focus()
          await onRefresh()
        } else if (failures.length > 0) {
          showToast(false, `${source}上传失败：${failures[0]}`)
        }
      } finally {
        setUploading(false)
      }
    },
    [addPendingAttachment, contextId, isDemo, onRefresh, showToast]
  )

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (files.length === 0) return
    await uploadFiles(files, '选择')
  }

  function handlePaste(e: React.ClipboardEvent) {
    const dt = e.clipboardData
    if (!dt) return
    const itemFiles: File[] = []
    if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile()
          if (f) itemFiles.push(f)
        }
      }
    }
    const files = itemFiles.length > 0 ? itemFiles : Array.from(dt.files ?? [])
    if (files.length === 0) return

    const plainText = (dt.getData('text/plain') || '').trim()
    if (!plainText) {
      e.preventDefault()
    }
    void uploadFiles(files, '粘贴')
  }

  function handleDragEnter(e: React.DragEvent) {
    if (!hasFileTransfer(e.dataTransfer)) return
    e.preventDefault()
    dragDepthRef.current += 1
    setIsDraggingFiles(true)
  }

  function handleDragOver(e: React.DragEvent) {
    if (!hasFileTransfer(e.dataTransfer)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }

  function handleDragLeave(e: React.DragEvent) {
    if (!hasFileTransfer(e.dataTransfer)) return
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setIsDraggingFiles(false)
    }
  }

  function handleDrop(e: React.DragEvent) {
    if (!hasFileTransfer(e.dataTransfer)) return
    e.preventDefault()
    dragDepthRef.current = 0
    setIsDraggingFiles(false)

    const dt = e.dataTransfer
    const validFiles: File[] = []
    let dirCount = 0
    if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item.kind !== 'file') continue
        const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry?.()
        if (entry?.isDirectory) {
          dirCount += 1
          continue
        }
        const f = item.getAsFile()
        if (f) validFiles.push(f)
      }
    } else if (dt.files && dt.files.length > 0) {
      validFiles.push(...Array.from(dt.files))
    }

    if (validFiles.length === 0) {
      if (dirCount > 0) {
        showToast(false, '暂不支持直接拖入文件夹，请拖入具体图片或文件')
      }
      return
    }
    if (dirCount > 0) {
      showToast(true, `已自动跳过 ${dirCount} 个文件夹，正在上传其余文件...`)
    }
    void uploadFiles(validFiles, '拖拽')
  }

  async function handleRevokeUpload(uploadId: string, name: string) {
    const actionContextId = contextId
    try {
      await apiPost('/api/upload/revoke', { id: uploadId, mode: 'revoke' }, { contextId: actionContextId })
      showToast(true, `已取消共享附件「${name}」`)
      await onRefresh()
    } catch (err) {
      showToast(false, `撤销失败：${String(err)}`)
    }
  }

  async function handleRestoreUpload(uploadId: string, name: string) {
    const actionContextId = contextId
    try {
      await apiPost('/api/upload/restore', { id: uploadId }, { contextId: actionContextId })
      showToast(true, `已恢复共享附件「${name}」`)
      await onRefresh()
    } catch (err) {
      showToast(false, `恢复失败：${String(err)}`)
    }
  }

  const handleReplyMsg = useCallback((msg: RealMessage) => {
    setReplyToMsg(msg)
    inputRef.current?.focus()
  }, [])

  const handlePinMessage = useCallback(
    async (msg: RealMessage) => {
      const actionContextId = contextId
      try {
        await apiPost('/api/blackboard/pin', { messageId: msg.id }, { contextId: actionContextId })
        showToast(true, `已把 #${msg.seq_id} 置顶到公共白板`)
        await onRefresh()
      } catch (err) {
        if (isContextChangedError(err)) {
          showToast(false, '工作区模式已切换，Pin 未执行，已刷新状态')
          void onRefresh()
        } else {
          showToast(false, `Pin 失败：${String(err)}`)
        }
      }
    },
    [contextId, onRefresh, showToast]
  )

  async function handleResolveUnverified(id: string, action: 'confirm' | 'discard') {
    const actionContextId = contextId
    try {
      await apiPost('/api/unverified/resolve', { id, action }, { contextId: actionContextId })
      showToast(true, action === 'confirm' ? '已人工确认并释放该输出' : '已丢弃异常输出')
      await onRefresh()
    } catch (err) {
      showToast(false, `裁决失败：${String(err)}`)
    }
  }

  async function handleDismissFault(id: string) {
    const actionContextId = contextId
    try {
      await apiPost('/api/faults/dismiss', { id }, { contextId: actionContextId })
    } catch (err) {
      showToast(false, `关闭提示失败：${String(err)}`)
    }
  }

  async function handleRetryFault(fault: ChannelFaultItem) {
    const actionContextId = contextId
    try {
      const basePrompt = fault.retry_prompt?.trim() || '请继续回复刚才的讨论'
      const mentionPrefix = `@${fault.agent_id}`
      const content = basePrompt.includes(mentionPrefix) ? basePrompt : `${mentionPrefix} ${basePrompt}`
      await apiPost(
        '/api/post',
        {
          sender: 'boss',
          topic: fault.topic || activeSessionId,
          taskId: isDemo ? 'default' : fault.task_id || 'default',
          chatMode: 'mention',
          content,
        },
        { contextId: actionContextId }
      )
      await apiPost('/api/faults/dismiss', { id: fault.id }, { contextId: actionContextId })
      showToast(true, `已重新点名 @${fault.agent_id} 重试`)
    } catch (err) {
      showToast(false, `重试失败：${String(err)}`)
    }
  }

  async function handleExportSummary() {
    if (isDemo) {
      showToast(false, '离线演示模式已禁用导出整理，退出演示后可使用')
      return
    }
    const actionContextId = contextId
    setExporting(true)
    try {
      const data = await apiPost<{ relativePath: string; usedFallback?: boolean; fallbackReason?: string }>(
        '/api/export-summary',
        {
          topic: activeSessionId,
        },
        { contextId: actionContextId }
      )
      showToast(
        true,
        data.usedFallback
          ? `已导出原始会话记录（AI 摘要降级）：${data.relativePath}`
          : `已导出会话整理：${data.relativePath}`
      )
    } catch (err) {
      showToast(false, `导出失败：${String(err)}`)
    } finally {
      setExporting(false)
    }
  }

  async function handleSaveSessionProfile(
    target: EditProfileTarget,
    patch: { displayName: string; emoji: string; avatarUrl: string; reset?: boolean }
  ) {
    if (isDemo) {
      throw new Error('离线演示模式不可修改成员或群组资料')
    }
    const actionContextId = contextId
    if (target.kind === 'room') {
      await apiPost(
        '/api/settings',
        {
          roomProfiles: {
            [target.targetId]: patch.reset
              ? { reset: true }
              : { displayName: patch.displayName, emoji: patch.emoji, avatarUrl: patch.avatarUrl },
          },
        },
        { contextId: actionContextId }
      )
    } else if (target.kind === 'agent') {
      await apiPost(
        '/api/settings',
        {
          agentProfiles: {
            [target.targetId]: patch.reset
              ? { reset: true }
              : { displayName: patch.displayName, emoji: patch.emoji, avatarUrl: patch.avatarUrl },
          },
        },
        { contextId: actionContextId }
      )
    } else {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (actionContextId) headers['X-Warroom-Context'] = actionContextId
      const res = await fetch(`/api/agents/custom/${encodeURIComponent(target.targetId)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          displayName: patch.displayName,
          emoji: patch.emoji,
          avatarUrl: patch.avatarUrl,
        }),
      })
      const data = (await res.json()) as { ok?: boolean; error?: string }
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`)
      }
    }
    await onRefresh()
    showToast(true, patch.reset ? '已恢复默认名称与头像' : `已更新「${patch.displayName}」的名称与头像`)
  }

  async function handleClearSessionAvatar(session: SessionItem) {
    try {
      await handleSaveSessionProfile(
        {
          kind: session.kind,
          targetId: session.targetId,
          name: session.name,
          emoji: session.avatarText,
          avatarUrl: session.avatarUrl || '',
          avatarClass: session.avatarClass,
        },
        {
          displayName: session.name,
          emoji: session.avatarText,
          avatarUrl: '',
        }
      )
    } catch (err) {
      showToast(false, `清除头像失败：${String(err)}`)
    }
  }

  return (
    <>
      <ChatSidebar
        className={mobilePane === 'list' ? 'flex w-full md:w-72' : 'hidden md:flex w-72'}
        connected={connected}
        sessions={filteredSessions}
        activeSessionId={activeSessionId}
        searchText={searchText}
        messagesByTopic={messagesByTopic}
        onSearchChange={setSearchText}
        onSelectSession={handleSelectSession}
        onAddAgent={() => {
          if (isDemo) {
            showToast(false, '离线演示模式不可新增成员，退出演示后可添加真实模型')
            return
          }
          setAddAgentOpen(true)
        }}
        onEditSession={(session) => {
          if (isDemo) {
            showToast(false, '离线演示模式不可修改群组或成员资料')
            return
          }
          setEditingTarget({
            kind: session.kind,
            targetId: session.targetId,
            name: session.name,
            emoji: session.avatarText,
            avatarUrl: session.avatarUrl || '',
            avatarClass: session.avatarClass,
          })
        }}
        onClearSessionAvatar={(session) => void handleClearSessionAvatar(session)}
      />

      {/* ================= 第 3 栏：右侧主聊天区 ================= */}
      <main
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`relative flex-1 bg-[#f7f7f6] flex-col min-w-0 min-h-0 ${
          mobilePane === 'chat' ? 'flex' : 'hidden md:flex'
        }`}
      >
        {isDraggingFiles && (
          <div className="pointer-events-none absolute inset-3 z-40 rounded-2xl border-2 border-dashed border-amber-400 bg-amber-50/85 flex flex-col items-center justify-center gap-2 shadow-sm">
            <div className="w-12 h-12 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center">
              <Upload className="w-6 h-6" />
            </div>
            <div className="text-sm font-semibold text-amber-900">松开鼠标即可上传到发送栏</div>
            <div className="text-xs text-amber-700">支持图片、文档与代码文件（单文件最大 10MB，最多 8 个）</div>
          </div>
        )}
        <header className="h-14 px-3 md:px-5 border-b border-stone-200/70 bg-white/95 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              title="返回会话列表"
              onClick={() => setMobilePane('list')}
              className="md:hidden p-1.5 -ml-1 rounded-lg hover:bg-stone-100 text-stone-600 cursor-pointer shrink-0"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
            {activeSession && (
              <AvatarBadge
                avatarUrl={activeSession.avatarUrl}
                fallbackText={activeSession.avatarText}
                fallbackClass={activeSession.avatarClass}
                sizeClass="w-7 h-7 text-xs font-semibold"
                alt={activeSession.name}
              />
            )}
            <h2 className="text-sm font-semibold text-stone-800 truncate">{activeSession?.name}</h2>
            <span
              className={`hidden sm:inline text-[11px] px-2 py-0.5 rounded-full border shrink-0 ${headerPillClass}`}
            >
              {activeSession?.subtitle}
            </span>
          </div>

          <div className="flex items-center gap-1 md:gap-1.5 shrink-0">
            <button
              title={isDemo ? '离线演示模式已禁用共享附件库' : '查看与管理已上传附件'}
              disabled={isDemo}
              onClick={() => setUploadsOpen(!uploadsOpen)}
              className={`px-2 md:px-2.5 py-1.5 rounded-lg text-xs flex items-center gap-1.5 cursor-pointer transition disabled:opacity-40 disabled:cursor-not-allowed ${
                uploadsOpen
                  ? 'bg-amber-100 text-amber-800'
                  : 'text-stone-600 hover:bg-stone-200/70'
              }`}
            >
              <FileText className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">附件 ({activeUploads.length})</span>
              <span className="sm:hidden">{activeUploads.length}</span>
            </button>

            <button
              title={isDemo ? '离线演示模式已禁用导出整理' : '导出当前会话整理到 output/ 目录'}
              disabled={exporting || isDemo}
              onClick={handleExportSummary}
              className="px-2 md:px-2.5 py-1.5 rounded-lg text-xs text-stone-600 hover:bg-stone-200/70 flex items-center gap-1.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <FileDown className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{exporting ? '导出中...' : '导出整理'}</span>
            </button>

            <button
              title="展开右侧白板与任务抽屉"
              onClick={() => setDrawerOpen(!drawerOpen)}
              className="w-8 h-8 rounded-lg hover:bg-stone-200/70 flex items-center justify-center text-stone-500 cursor-pointer"
            >
              <PanelRight className="w-4 h-4" />
            </button>
          </div>
        </header>

        {uploadsOpen && (
          <div className="px-6 py-3 bg-white border-b border-stone-200/80 space-y-2 shrink-0">
            <div className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-stone-700">共享附件库（点击可插入引用、预览下载或撤销/恢复）</span>
                {revokedUploads.length > 0 && (
                  <button
                    onClick={() => setShowRevokedUploads((v) => !v)}
                    className="px-2 py-0.5 rounded-full text-[11px] bg-stone-100 text-stone-600 hover:bg-stone-200/80 cursor-pointer transition"
                  >
                    {showRevokedUploads ? `隐藏已撤销 (${revokedUploads.length})` : `已撤销 (${revokedUploads.length})`}
                  </button>
                )}
              </div>
              <button
                onClick={() => setUploadsOpen(false)}
                className="text-stone-400 hover:text-stone-600 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {activeUploads.length === 0 ? (
              <div className="text-xs text-stone-400 py-1">暂无有效共享附件，点击底部回形针即可上传。</div>
            ) : (
              <div className="flex flex-wrap gap-2 max-h-28 overflow-y-auto">
                {activeUploads.slice(0, 12).map((u) => (
                  <div
                    key={u.id}
                    className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-stone-50 border border-stone-200 text-xs"
                  >
                    <button
                      title="点击添加到发送栏"
                      onClick={() => {
                        addPendingAttachment({
                          id: u.id,
                          originalName: u.original_name,
                          sizeBytes: u.size_bytes,
                          relativePath: u.relative_path,
                          mimeType: u.mime_type || 'application/octet-stream',
                          url: `/api/upload/file?id=${encodeURIComponent(u.id)}`,
                        })
                        showToast(true, `已将「${u.original_name}」添加到发送栏`)
                        inputRef.current?.focus()
                      }}
                      className="text-stone-700 hover:text-amber-700 truncate max-w-44 cursor-pointer"
                    >
                      📎 {u.original_name} ({formatSize(u.size_bytes)})
                    </button>
                    <a
                      href={`/api/upload/file?id=${encodeURIComponent(u.id)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="预览或下载附件"
                      className="text-stone-400 hover:text-amber-700"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                    <button
                      title="取消共享"
                      onClick={() => handleRevokeUpload(u.id, u.original_name)}
                      className="text-stone-400 hover:text-rose-600 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {showRevokedUploads && revokedUploads.length > 0 && (
              <div className="pt-2 border-t border-stone-100 space-y-1.5">
                <div className="text-[11px] text-stone-400">已撤销共享的附件（可一键恢复）：</div>
                <div className="flex flex-wrap gap-2 max-h-24 overflow-y-auto">
                  {revokedUploads.slice(0, 12).map((u) => (
                    <div
                      key={u.id}
                      className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-stone-100/70 border border-stone-200/70 text-xs"
                    >
                      <span className="line-through text-stone-400 truncate max-w-44">
                        📎 {u.original_name} ({formatSize(u.size_bytes)})
                      </span>
                      <button
                        title="恢复共享"
                        onClick={() => handleRestoreUpload(u.id, u.original_name)}
                        className="flex items-center gap-1 text-emerald-700 hover:text-emerald-800 cursor-pointer font-medium"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>恢复</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {(errorMsg || !connected) && (
          <div className="mx-6 mt-3 px-4 py-2 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 flex items-center justify-between gap-3 shrink-0">
            <span className="min-w-0 break-words">
              {errorMsg ||
                `与本地后端${activePort ? `（端口 ${activePort}）` : ''}的实时连接已断开，正在自动重连...`}
            </span>
            <button
              type="button"
              onClick={() => (onRetryConnect ? onRetryConnect() : void onRefresh())}
              className="px-2.5 py-1 rounded-lg bg-rose-600 text-white text-[11px] font-medium hover:bg-rose-700 cursor-pointer shrink-0"
            >
              立即重试
            </button>
          </div>
        )}
        {toast && (
          <div
            className={`absolute top-16 left-1/2 -translate-x-1/2 z-30 px-4 py-2 rounded-xl text-xs border shadow-md pointer-events-none ${
              toast.ok
                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                : 'bg-rose-50 border-rose-200 text-rose-700'
            }`}
          >
            {toast.text}
          </div>
        )}
        {showConvergenceNotice && activeGroupNoticeMsg && (
          <div className="mx-3 md:mx-6 mt-3 px-4 py-2 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 flex items-center justify-between gap-2 shrink-0">
            <span>{activeGroupNoticeMsg}</span>
            <button
              type="button"
              title="关闭"
              onClick={() => setDismissedNoticeMsg(activeGroupNoticeMsg)}
              className="text-amber-600 hover:text-amber-900 cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
        {channelFaults.length > 0 && (
          <div className="mx-6 mt-3 space-y-1.5 shrink-0">
            {channelFaults.map((f) => (
              <div
                key={f.id}
                className="px-3.5 py-2 rounded-xl bg-rose-50/90 border border-rose-200 text-xs flex items-center justify-between gap-3"
              >
                <div className="min-w-0 truncate text-rose-800">
                  <span className="font-semibold">通道故障 @{f.agent_id}</span>
                  <span className="mx-1.5 font-mono text-[11px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700">
                    {f.error_code}
                  </span>
                  <span className="text-rose-700">{f.error}</span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    onClick={() => handleRetryFault(f)}
                    className="px-2 py-0.5 rounded bg-rose-600 text-white text-[11px] hover:bg-rose-700 cursor-pointer"
                  >
                    重试
                  </button>
                  <button
                    title="关闭提示"
                    onClick={() => handleDismissFault(f.id)}
                    className="p-1 rounded text-rose-400 hover:text-rose-700 hover:bg-rose-100 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        {unverifiedList.length > 0 && (
          <div className="mx-6 mt-3 p-3 rounded-xl bg-amber-50 border border-amber-300 space-y-2 shrink-0">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900">
              <AlertTriangle className="w-4 h-4 text-amber-600" />
              <span>有 {unverifiedList.length} 条未通过协议校验的输出等待人类裁决</span>
            </div>
            {unverifiedList.map((u) => (
              <div key={u.id} className="bg-white rounded-lg border border-amber-200 p-2.5 flex items-start justify-between gap-3">
                <div className="min-w-0 text-xs">
                  <div className="font-semibold text-stone-700">
                    @{u.agent_id} · <span className="font-mono text-rose-600">{u.error_code}</span>
                  </div>
                  <p className="text-stone-500 mt-0.5 line-clamp-2 whitespace-pre-wrap">{u.raw_preview}</p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    onClick={() => handleResolveUnverified(u.id, 'confirm')}
                    className="px-2 py-1 rounded bg-emerald-600 text-white text-[11px] hover:bg-emerald-700 cursor-pointer"
                  >
                    确认发群
                  </button>
                  <button
                    onClick={() => handleResolveUnverified(u.id, 'discard')}
                    className="px-2 py-1 rounded bg-stone-200 text-stone-700 text-[11px] hover:bg-stone-300 cursor-pointer"
                  >
                    丢弃
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto px-3 py-4 md:px-6 md:py-5 space-y-4 md:space-y-5 select-text"
        >
          {!state && !errorMsg ? (
            <div className="h-full flex items-center justify-center text-sm text-stone-400">
              正在从本地后端{activePort ? `（端口 ${activePort}）` : ''}拉取作战室历史消息...
            </div>
          ) : visibleMessages.length === 0 ? (
            <div className="h-full flex items-center justify-center text-sm text-stone-400">
              当前会话暂无消息，在下方随便发一句试试吧~
            </div>
          ) : (
            <>
              {(hiddenCount > 0 || (visibleMessages.length > 0 && hasMoreByTopic[activeSessionId] !== false)) && (
                <div className="flex justify-center pb-1">
                  <button
                    type="button"
                    disabled={loadingOlder}
                    onClick={() => void handleLoadOlder()}
                    className="px-3 py-1 rounded-full bg-white border border-stone-200/90 text-[11px] text-stone-500 hover:text-stone-800 hover:border-amber-300 shadow-xs cursor-pointer disabled:opacity-50 transition"
                  >
                    {loadingOlder
                      ? '正在从数据库拉取更早的消息...'
                      : hiddenCount > 0
                        ? `加载更早的消息（本地还有 ${hiddenCount} 条）`
                        : '加载更早的历史消息'}
                  </button>
                </div>
              )}
              {renderedMessages.map((msg) => {
                const quotedMsg = msg.reply_to ? messageLookup.get(msg.reply_to) ?? null : null
                const quotedSenderName = quotedMsg
                  ? agentMap[quotedMsg.sender]?.display_name ?? quotedMsg.sender
                  : undefined
                return (
                  <ChatMessageItem
                    key={msg.id}
                    msg={msg}
                    agentInfo={agentMap[msg.sender]}
                    quotedMsg={quotedMsg}
                    quotedSenderName={quotedSenderName}
                    onReply={handleReplyMsg}
                    onPin={handlePinMessage}
                  />
                )
              })}
            </>
          )}
        </div>

        {(state?.inflight?.length ?? 0) > 0 && (
          <div className="px-6 py-1.5 text-xs text-amber-700 bg-amber-50/80 border-t border-amber-200/50 flex items-center gap-2 shrink-0">
            <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
            <span>
              {state!.inflight.map((item) => agentMap[item.target]?.display_name ?? item.target).join('、')} 正在输入中...
            </span>
          </div>
        )}

        <footer onPaste={handlePaste} className="px-3 py-2 md:px-5 md:py-3 bg-[#f7f7f6] space-y-2 shrink-0">
          {activeSessionId === 'general' && (
            <div className="flex items-center gap-1.5 px-1 flex-nowrap overflow-x-auto md:flex-wrap">
              {openTasks.length > 0 && (
                <select
                  aria-label="关联任务"
                  title="关联任务后，续跑沿用该任务的预算和授权"
                  value={taskId}
                  onChange={(e) => setSelectedTaskId(e.target.value)}
                  className="max-w-44 shrink-0 truncate rounded-lg border border-stone-200 bg-white px-2 py-1 text-xs text-stone-700"
                >
                  <option value="default">普通聊天</option>
                  {openTasks.map(t => <option key={t.id} value={t.id}>#{t.id} {t.title}</option>)}
                </select>
              )}
              <span className="text-[11px] text-stone-400 mr-1 shrink-0">快捷点名：</span>
              {['all', ...(state?.agents ?? []).filter((a) => a.id !== 'boss').map((a) => a.id)].map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => insertMention(id)}
                  className="px-2 py-0.5 rounded-full text-[11px] bg-white border border-stone-200 text-stone-600 hover:border-amber-400 hover:text-amber-700 cursor-pointer transition shrink-0"
                >
                  @{id}
                </button>
              ))}
            </div>
          )}

          {replyToMsg && (
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-200/70 text-xs text-stone-600">
              <div className="truncate">
                <span className="font-semibold text-amber-800">
                  回复 #{replyToMsg.seq_id} {agentMap[replyToMsg.sender]?.display_name ?? replyToMsg.sender}：
                </span>
                <span>{replyToMsg.content.replace(/\n/g, ' ')}</span>
              </div>
              <button
                onClick={() => setReplyToMsg(null)}
                className="text-stone-400 hover:text-stone-700 shrink-0 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {(pendingAttachments.length > 0 || uploading) && (
            <div className="flex flex-wrap items-center gap-2 px-1">
              {pendingAttachments.map((att) => {
                const isImg = isPreviewableImage(att.mimeType, att.originalName)
                return (
                  <div
                    key={att.id}
                    className="group relative flex items-center gap-2 px-2 py-1.5 rounded-xl bg-white border border-stone-200/90 shadow-xs max-w-60"
                  >
                    {isImg ? (
                      <a
                        href={att.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="点击查看大图"
                        className="shrink-0"
                      >
                        <img
                          src={att.url}
                          alt={att.originalName}
                          className="w-10 h-10 rounded-lg object-cover border border-stone-200 bg-stone-50"
                        />
                      </a>
                    ) : (
                      <div className="w-8 h-8 rounded-lg bg-amber-50 text-amber-700 flex items-center justify-center shrink-0">
                        <FileText className="w-4 h-4" />
                      </div>
                    )}
                    <div className="min-w-0 pr-3">
                      <div className="text-xs font-medium text-stone-700 truncate">{att.originalName}</div>
                      <div className="text-[10px] text-stone-400">{formatSize(att.sizeBytes)}</div>
                    </div>
                    <button
                      type="button"
                      title="移除附件"
                      onClick={() => removePendingAttachment(att.id)}
                      className="p-0.5 rounded-full text-stone-400 hover:text-rose-600 hover:bg-stone-100 cursor-pointer shrink-0"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )
              })}
              {uploading && (
                <div className="px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-200/80 text-xs text-amber-700 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                  <span>正在上传附件...</span>
                </div>
              )}
            </div>
          )}

          <div
            className={`flex items-center gap-2 bg-white border rounded-2xl px-4 py-2.5 shadow-xs focus-within:border-amber-400 transition ${
              isDraggingFiles ? 'border-amber-400 ring-2 ring-amber-200/70' : 'border-stone-200/90'
            }`}
          >
            <input
              ref={inputRef}
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  void handleSend()
                }
              }}
              placeholder={
                isDemo
                  ? activeSessionId === 'general'
                    ? '离线演示模式 · 试试 @planner / @coder / @reviewer 或直接发送体验自由接龙（退出后内容将丢弃）...'
                    : activeSessionId === 'note:self'
                      ? '离线演示临时备忘（退出后自动丢弃）...'
                      : `离线演示私聊 ${activeSession?.name}（退出后自动丢弃）...`
                  : activeSessionId === 'general'
                    ? `发送给主群（当前：${
                        chatMode === 'autonomous'
                          ? '自由接龙'
                          : chatMode === 'mention'
                            ? '精准点名'
                            : '交叉互审'
                      }，支持 /r 送审导出、/stop 等快捷指令）...`
                    : activeSessionId === 'note:self'
                      ? '记录私人备忘（仅保存本地数据库，不唤醒 AI）...'
                      : `私聊 ${activeSession?.name}（免 @ 独立会话，不进入主群）...`
              }
              className="flex-1 min-w-0 bg-transparent outline-none text-[16px] md:text-sm text-stone-800 placeholder:text-stone-400"
            />

            {activeSessionId === 'general' && (
              <button
                title={
                  chatMode === 'autonomous'
                    ? '当前：自由接龙（点击切为精准点名）'
                    : chatMode === 'mention'
                      ? '当前：精准点名（点击切为交叉互审）'
                      : '当前：交叉互审（点击切为自由接龙）'
                }
                onClick={() =>
                  setChatMode(
                    chatMode === 'autonomous'
                      ? 'mention'
                      : chatMode === 'mention'
                        ? 'cross-review'
                        : 'autonomous'
                  )
                }
                className={`px-2 py-1 rounded-lg text-xs font-medium flex items-center gap-1 cursor-pointer transition ${
                  chatMode === 'autonomous'
                    ? 'bg-amber-50 text-amber-700 border border-amber-200/70'
                    : chatMode === 'cross-review'
                      ? 'bg-indigo-50 text-indigo-700 border border-indigo-200/70'
                      : 'bg-stone-100 text-stone-600 hover:bg-stone-200/70'
                }`}
              >
                <Zap className="w-3.5 h-3.5" />
                <span>
                  {chatMode === 'autonomous' ? '接龙' : chatMode === 'mention' ? '点名' : '互审'}
                </span>
              </button>
            )}

            <input
              ref={fileInputRef}
              type="file"
              multiple
              onChange={handleFileChange}
              className="hidden"
            />
            <button
              title={
                isDemo
                  ? '离线演示模式已禁用文件上传'
                  : uploading
                    ? '正在上传...'
                    : '上传本地文件（支持多选、拖拽到发送栏、Ctrl+V 粘贴截图，最大 10MB）'
              }
              disabled={uploading || isDemo}
              onClick={() => fileInputRef.current?.click()}
              className="p-1.5 rounded-lg text-stone-400 hover:text-stone-700 hover:bg-stone-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <Paperclip className="w-4 h-4" />
            </button>

            <button
              title={snapshotFresh === false ? '正在同步工作区状态...' : '发送'}
              disabled={sending || uploading || snapshotFresh === false || !contextId}
              onClick={handleSend}
              className="p-1.5 rounded-lg bg-stone-800 text-white hover:bg-stone-700 disabled:opacity-40 cursor-pointer"
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
        </footer>
      </main>

      {drawerOpen && (
        <RightDrawer
          sessionName={activeSession?.name ?? ''}
          blackboardGoal={state?.kernel?.blackboard?.goal ?? ''}
          roster={roster ?? []}
          agents={agents ?? []}
          tasks={state?.tasks ?? []}
          onClose={() => setDrawerOpen(false)}
        />
      )}

      {addAgentOpen && (
        <AddAgentModal
          onClose={() => setAddAgentOpen(false)}
          onSaved={async (agent) => {
            await onRefresh()
            setActiveSessionId(`dm:${agent.id}`)
            showToast(true, `已上线新成员 ${agent.emoji} ${agent.displayName} (@${agent.id})`)
          }}
        />
      )}

      {editingTarget && (
        <EditProfileModal
          target={editingTarget}
          onClose={() => setEditingTarget(null)}
          onSave={(patch) => handleSaveSessionProfile(editingTarget, patch)}
        />
      )}
    </>
  )
}
