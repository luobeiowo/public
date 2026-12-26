import { useCallback, useEffect, useRef, useState } from 'react'
import { apiGet } from '../lib/api'
import type { RealAgent, RealMessage, WarroomState } from '../types/warroom'

function sameMessage(a: RealMessage, b: RealMessage): boolean {
  return (
    a.id === b.id &&
    a.seq_id === b.seq_id &&
    a.topic === b.topic &&
    a.sender === b.sender &&
    a.content === b.content &&
    a.reply_to === b.reply_to &&
    a.model_id === b.model_id &&
    a.created_at === b.created_at
  )
}

function sameAgent(a: RealAgent, b: RealAgent): boolean {
  return (
    a.id === b.id &&
    a.display_name === b.display_name &&
    a.emoji === b.emoji &&
    (a.avatar_url || '') === (b.avatar_url || '') &&
    a.role === b.role
  )
}

function reconcileWarroomState(prev: WarroomState | null, next: WarroomState): WarroomState {
  if (!prev) return next

  // Context isolation short-circuit: never reuse message/agent object references across mode/context switches
  if (
    prev.runtime?.contextId !== next.runtime?.contextId ||
    prev.runtime?.contextMode !== next.runtime?.contextMode
  ) {
    return next
  }

  const prevMsgMap = new Map<number, RealMessage>()
  for (const m of prev.messages) prevMsgMap.set(m.id, m)
  let messagesChanged = prev.messages.length !== next.messages.length
  const nextMessages = next.messages.map((m, idx) => {
    const old = prevMsgMap.get(m.id)
    if (old && sameMessage(old, m)) {
      if (prev.messages[idx] !== old) messagesChanged = true
      return old
    }
    messagesChanged = true
    return m
  })
  const finalMessages = messagesChanged ? nextMessages : prev.messages

  const prevAgentMap = new Map<string, RealAgent>()
  for (const a of prev.agents) prevAgentMap.set(a.id, a)
  let agentsChanged = prev.agents.length !== next.agents.length
  const nextAgents = next.agents.map((a, idx) => {
    const old = prevAgentMap.get(a.id)
    if (old && sameAgent(old, a)) {
      if (prev.agents[idx] !== old) agentsChanged = true
      return old
    }
    agentsChanged = true
    return a
  })
  const finalAgents = agentsChanged ? nextAgents : prev.agents

  if (
    !messagesChanged &&
    !agentsChanged &&
    JSON.stringify(prev.agentDirectory) === JSON.stringify(next.agentDirectory) &&
    JSON.stringify(prev.inflight) === JSON.stringify(next.inflight) &&
    JSON.stringify(prev.tasks) === JSON.stringify(next.tasks) &&
    JSON.stringify(prev.uploads) === JSON.stringify(next.uploads) &&
    JSON.stringify(prev.settings) === JSON.stringify(next.settings) &&
    JSON.stringify(prev.roster) === JSON.stringify(next.roster) &&
    JSON.stringify(prev.escapeHatch) === JSON.stringify(next.escapeHatch) &&
    JSON.stringify(prev.onboarding) === JSON.stringify(next.onboarding) &&
    JSON.stringify(prev.runtime) === JSON.stringify(next.runtime) &&
    JSON.stringify(prev.kernel) === JSON.stringify(next.kernel)
  ) {
    return prev
  }

  return {
    ...next,
    messages: finalMessages,
    agents: finalAgents,
  }
}

export interface UseWarroomStreamOptions {
  paused?: boolean
}

const HEARTBEAT_TIMEOUT_MS = 35_000

function detectLocationPort(): number | null {
  if (typeof window === 'undefined') return null
  const raw = window.location.port
  if (!raw) return null
  const num = Number(raw)
  return Number.isInteger(num) && num > 0 && num <= 65535 ? num : null
}

function formatBackendLabel(port: number | null): string {
  return port ? `本地后端（端口 ${port}）` : '本地后端'
}

export function useWarroomStream(options: UseWarroomStreamOptions = {}) {
  const paused = Boolean(options.paused)
  const [state, setState] = useState<WarroomState | null>(null)
  const [connected, setConnected] = useState(false)
  const [snapshotFresh, setSnapshotFresh] = useState(false)
  const [detectedPort, setDetectedPort] = useState<number | null>(() => detectLocationPort())
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const connectedRef = useRef(false)
  const wasDisconnectedRef = useRef(false)
  const versionRef = useRef(0)
  const lastActivityRef = useRef(0)
  const portRef = useRef<number | null>(null)
  const manualReconnectRef = useRef<(() => void) | null>(null)

  const activePort = state?.runtime?.port ?? detectedPort

  const refreshState = useCallback(async () => {
    const reqVersion = ++versionRef.current
    try {
      const data = await apiGet<WarroomState>('/api/state')
      if (reqVersion >= versionRef.current) {
        if (data.runtime?.port) {
          portRef.current = data.runtime.port
          setDetectedPort(data.runtime.port)
        }
        setState((prev) => reconcileWarroomState(prev, data))
        setSnapshotFresh(true)
        setErrorMsg(null)
        lastActivityRef.current = Date.now()
      }
    } catch (err) {
      setSnapshotFresh(false)
      setErrorMsg(`连不上${formatBackendLabel(portRef.current ?? detectLocationPort())}，请确认作战室服务正在运行 (${String(err)})`)
    }
  }, [])

  const retryConnect = useCallback(() => {
    manualReconnectRef.current?.()
  }, [])

  useEffect(() => {
    if (paused) {
      connectedRef.current = false
      manualReconnectRef.current = null
      return
    }

    let disposed = false
    let es: EventSource | null = null
    let reconnectTimer: number | null = null
    lastActivityRef.current = Date.now()
    if (portRef.current === null) {
      portRef.current = detectLocationPort()
    }

    async function loadInitial() {
      const reqVersion = ++versionRef.current
      try {
        const data = await apiGet<WarroomState>('/api/state')
        if (!disposed && reqVersion >= versionRef.current) {
          if (data.runtime?.port) {
            portRef.current = data.runtime.port
            setDetectedPort(data.runtime.port)
          }
          setState((prev) => reconcileWarroomState(prev, data))
          setSnapshotFresh(true)
          setErrorMsg(null)
          lastActivityRef.current = Date.now()
        }
      } catch (err) {
        if (!disposed) {
          setSnapshotFresh(false)
          setErrorMsg(`连不上${formatBackendLabel(portRef.current)}，请确认作战室服务正在运行 (${String(err)})`)
        }
      }
    }

    function markDisconnected(scheduleReconnect: boolean) {
      wasDisconnectedRef.current = true
      connectedRef.current = false
      setConnected(false)
      setSnapshotFresh(false)
      es?.close()
      es = null
      if (reconnectTimer) {
        window.clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      if (scheduleReconnect && !disposed) {
        reconnectTimer = window.setTimeout(() => {
          connectStream()
        }, 2000)
      }
    }

    function connectStream() {
      if (disposed) return
      es?.close()
      es = new EventSource('/api/stream?mode=delta')
      lastActivityRef.current = Date.now()

      es.onopen = () => {
        if (disposed) return
        const reconnected = wasDisconnectedRef.current
        wasDisconnectedRef.current = false
        connectedRef.current = true
        lastActivityRef.current = Date.now()
        setConnected(true)
        if (reconnected) {
          void loadInitial()
        }
      }

      es.addEventListener('ping', () => {
        if (disposed) return
        lastActivityRef.current = Date.now()
      })

      es.addEventListener('state', (event) => {
        if (disposed) return
        lastActivityRef.current = Date.now()
        try {
          const nextState: WarroomState = JSON.parse((event as MessageEvent).data)
          versionRef.current += 1
          if (nextState.runtime?.port) portRef.current = nextState.runtime.port
          setState((prev) => reconcileWarroomState(prev, nextState))
          connectedRef.current = true
          setConnected(true)
          setSnapshotFresh(true)
          setErrorMsg(null)
        } catch {
          // 忽略非 JSON 心跳包
        }
      })

      es.addEventListener('message:new', (event) => {
        if (disposed) return
        lastActivityRef.current = Date.now()
        try {
          const { message, contextId: evtCtx } = JSON.parse((event as MessageEvent).data)
          if (!message || typeof message.id !== 'number') return
          setState((prev) => {
            if (!prev) return prev
            if (evtCtx && prev.runtime?.contextId && evtCtx !== prev.runtime.contextId) return prev
            const exists = prev.messages.some((m) => m.id === message.id)
            const nextMsgs = exists
              ? prev.messages.map((m) => (m.id === message.id ? message : m))
              : [...prev.messages, message].sort((a, b) => (a.seq_id || a.id) - (b.seq_id || b.id))
            return { ...prev, messages: nextMsgs }
          })
        } catch {
          // 忽略格式异常的增量事件
        }
      })

      es.addEventListener('inflight:update', (event) => {
        if (disposed) return
        lastActivityRef.current = Date.now()
        try {
          const { inflight, contextId: evtCtx } = JSON.parse((event as MessageEvent).data)
          if (!Array.isArray(inflight)) return
          setState((prev) => {
            if (!prev) return prev
            if (evtCtx && prev.runtime?.contextId && evtCtx !== prev.runtime.contextId) return prev
            return { ...prev, inflight }
          })
        } catch {
          // 忽略格式异常的增量事件
        }
      })

      es.addEventListener('task:update', (event) => {
        if (disposed) return
        lastActivityRef.current = Date.now()
        try {
          const { task, contextId: evtCtx } = JSON.parse((event as MessageEvent).data)
          if (!task || typeof task.id !== 'number') return
          setState((prev) => {
            if (!prev) return prev
            if (evtCtx && prev.runtime?.contextId && evtCtx !== prev.runtime.contextId) return prev
            const others = prev.tasks.filter((t) => t.id !== task.id)
            const nextTasks = [task, ...others].sort((a, b) => b.id - a.id)
            return { ...prev, tasks: nextTasks }
          })
        } catch {
          // 忽略格式异常的增量事件
        }
      })

      es.addEventListener('blackboard:update', (event) => {
        if (disposed) return
        lastActivityRef.current = Date.now()
        try {
          const { blackboard, contextId: evtCtx } = JSON.parse((event as MessageEvent).data)
          if (!blackboard) return
          setState((prev) => {
            if (!prev) return prev
            if (evtCtx && prev.runtime?.contextId && evtCtx !== prev.runtime.contextId) return prev
            return { ...prev, kernel: { ...prev.kernel, blackboard } }
          })
        } catch {
          // 忽略格式异常的增量事件
        }
      })

      es.addEventListener('fault:update', (event) => {
        if (disposed) return
        lastActivityRef.current = Date.now()
        try {
          const { channel_faults, contextId: evtCtx } = JSON.parse((event as MessageEvent).data)
          if (!Array.isArray(channel_faults)) return
          setState((prev) => {
            if (!prev) return prev
            if (evtCtx && prev.runtime?.contextId && evtCtx !== prev.runtime.contextId) return prev
            return {
              ...prev,
              kernel: {
                ...prev.kernel,
                chatHistory: { ...prev.kernel?.chatHistory, channel_faults },
              },
            }
          })
        } catch {
          // 忽略格式异常的增量事件
        }
      })

      es.addEventListener('notice:update', (event) => {
        if (disposed) return
        lastActivityRef.current = Date.now()
        try {
          const { convergenceNotice, circuitBreaker, contextId: evtCtx } = JSON.parse((event as MessageEvent).data)
          setState((prev) => {
            if (!prev) return prev
            if (evtCtx && prev.runtime?.contextId && evtCtx !== prev.runtime.contextId) return prev
            return {
              ...prev,
              kernel: {
                ...prev.kernel,
                circuitBreaker: circuitBreaker ?? prev.kernel?.circuitBreaker,
                convergenceNotice: convergenceNotice ?? null,
              },
            }
          })
        } catch {
          // 忽略格式异常的增量事件
        }
      })

      es.onerror = () => {
        if (disposed) return
        markDisconnected(true)
      }
    }

    const forceReconnect = () => {
      if (disposed) return
      markDisconnected(false)
      connectStream()
      void loadInitial()
    }
    manualReconnectRef.current = forceReconnect

    const handleWakeOrOnline = () => {
      if (disposed || document.visibilityState !== 'visible') return
      const stale = Date.now() - lastActivityRef.current > HEARTBEAT_TIMEOUT_MS
      if (!connectedRef.current || stale) {
        forceReconnect()
      }
    }

    void loadInitial()
    connectStream()
    document.addEventListener('visibilitychange', handleWakeOrOnline)
    window.addEventListener('online', handleWakeOrOnline)

    // 心跳超时看门狗：应对睡眠唤醒或网络切换后的 SSE 假连接
    const heartbeatTimer = window.setInterval(() => {
      if (disposed) return
      if (connectedRef.current && Date.now() - lastActivityRef.current > HEARTBEAT_TIMEOUT_MS) {
        markDisconnected(false)
        connectStream()
      }
    }, 5000)

    // 仅在 SSE 断线降级时每 3 秒兜底轮询，SSE 正常连接时不重复拉全量
    const pollTimer = window.setInterval(() => {
      if (disposed || document.visibilityState !== 'visible') return
      if (!connectedRef.current) {
        void loadInitial()
      }
    }, 3000)

    return () => {
      disposed = true
      connectedRef.current = false
      manualReconnectRef.current = null
      document.removeEventListener('visibilitychange', handleWakeOrOnline)
      window.removeEventListener('online', handleWakeOrOnline)
      es?.close()
      if (reconnectTimer) window.clearTimeout(reconnectTimer)
      window.clearInterval(heartbeatTimer)
      window.clearInterval(pollTimer)
    }
  }, [paused])

  return {
    state,
    connected: paused ? false : connected,
    snapshotFresh: paused ? false : snapshotFresh,
    activePort,
    errorMsg,
    setErrorMsg,
    refreshState,
    retryConnect,
  }
}
