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
    JSON.stringify(prev.inflight) === JSON.stringify(next.inflight) &&
    JSON.stringify(prev.tasks) === JSON.stringify(next.tasks) &&
    JSON.stringify(prev.uploads) === JSON.stringify(next.uploads) &&
    JSON.stringify(prev.settings) === JSON.stringify(next.settings) &&
    JSON.stringify(prev.roster) === JSON.stringify(next.roster) &&
    JSON.stringify(prev.escapeHatch) === JSON.stringify(next.escapeHatch) &&
    JSON.stringify(prev.onboarding) === JSON.stringify(next.onboarding) &&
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

export function useWarroomStream() {
  const [state, setState] = useState<WarroomState | null>(null)
  const [connected, setConnected] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const connectedRef = useRef(false)
  const wasDisconnectedRef = useRef(false)
  const versionRef = useRef(0)

  const refreshState = useCallback(async () => {
    const reqVersion = ++versionRef.current
    try {
      const data = await apiGet<WarroomState>('/api/state')
      if (reqVersion >= versionRef.current) {
        setState((prev) => reconcileWarroomState(prev, data))
        setErrorMsg(null)
      }
    } catch (err) {
      setErrorMsg(`连不上 18960 后端啦，请确认作战室服务正在运行 (${String(err)})`)
    }
  }, [])

  useEffect(() => {
    let disposed = false
    let es: EventSource | null = null
    let reconnectTimer: number | null = null

    async function loadInitial() {
      const reqVersion = ++versionRef.current
      try {
        const data = await apiGet<WarroomState>('/api/state')
        if (!disposed && reqVersion >= versionRef.current) {
          setState((prev) => reconcileWarroomState(prev, data))
          setErrorMsg(null)
        }
      } catch (err) {
        if (!disposed) {
          setErrorMsg(`连不上 18960 后端啦，请确认作战室服务正在运行 (${String(err)})`)
        }
      }
    }

    function connectStream() {
      if (disposed) return
      es?.close()
      es = new EventSource('/api/stream?mode=delta')

      es.onopen = () => {
        if (disposed) return
        const reconnected = wasDisconnectedRef.current
        wasDisconnectedRef.current = false
        connectedRef.current = true
        setConnected(true)
        if (reconnected) {
          void loadInitial()
        }
      }

      es.addEventListener('state', (event) => {
        if (disposed) return
        try {
          const nextState: WarroomState = JSON.parse((event as MessageEvent).data)
          versionRef.current += 1
          setState((prev) => reconcileWarroomState(prev, nextState))
          connectedRef.current = true
          setConnected(true)
          setErrorMsg(null)
        } catch {
          // 忽略非 JSON 心跳包
        }
      })

      es.addEventListener('message:new', (event) => {
        if (disposed) return
        try {
          const { message } = JSON.parse((event as MessageEvent).data)
          if (!message || typeof message.id !== 'number') return
          setState((prev) => {
            if (!prev) return prev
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
        try {
          const { inflight } = JSON.parse((event as MessageEvent).data)
          if (!Array.isArray(inflight)) return
          setState((prev) => (prev ? { ...prev, inflight } : prev))
        } catch {
          // 忽略格式异常的增量事件
        }
      })

      es.addEventListener('task:update', (event) => {
        if (disposed) return
        try {
          const { task } = JSON.parse((event as MessageEvent).data)
          if (!task || typeof task.id !== 'number') return
          setState((prev) => {
            if (!prev) return prev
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
        try {
          const { blackboard } = JSON.parse((event as MessageEvent).data)
          if (!blackboard) return
          setState((prev) =>
            prev ? { ...prev, kernel: { ...prev.kernel, blackboard } } : prev
          )
        } catch {
          // 忽略格式异常的增量事件
        }
      })

      es.addEventListener('fault:update', (event) => {
        if (disposed) return
        try {
          const { channel_faults } = JSON.parse((event as MessageEvent).data)
          if (!Array.isArray(channel_faults)) return
          setState((prev) =>
            prev
              ? {
                  ...prev,
                  kernel: {
                    ...prev.kernel,
                    chatHistory: { ...prev.kernel?.chatHistory, channel_faults },
                  },
                }
              : prev
          )
        } catch {
          // 忽略格式异常的增量事件
        }
      })

      es.addEventListener('notice:update', (event) => {
        if (disposed) return
        try {
          const { convergenceNotice, circuitBreaker } = JSON.parse((event as MessageEvent).data)
          setState((prev) =>
            prev ? {
              ...prev,
              kernel: {
                ...prev.kernel,
                circuitBreaker: circuitBreaker ?? prev.kernel?.circuitBreaker,
                convergenceNotice: convergenceNotice ?? null,
              },
            } : prev
          )
        } catch {
          // 忽略格式异常的增量事件
        }
      })

      es.onerror = () => {
        if (disposed) return
        wasDisconnectedRef.current = true
        connectedRef.current = false
        setConnected(false)
        es?.close()
        if (reconnectTimer) window.clearTimeout(reconnectTimer)
        reconnectTimer = window.setTimeout(() => {
          connectStream()
        }, 2000)
      }
    }

    const handleWakeOrOnline = () => {
      if (disposed || document.visibilityState !== 'visible') return
      if (!connectedRef.current) {
        wasDisconnectedRef.current = true
        connectStream()
        void loadInitial()
      }
    }

    void loadInitial()
    connectStream()
    document.addEventListener('visibilitychange', handleWakeOrOnline)
    window.addEventListener('online', handleWakeOrOnline)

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
      document.removeEventListener('visibilitychange', handleWakeOrOnline)
      window.removeEventListener('online', handleWakeOrOnline)
      es?.close()
      if (reconnectTimer) window.clearTimeout(reconnectTimer)
      window.clearInterval(pollTimer)
    }
  }, [])

  return {
    state,
    connected,
    errorMsg,
    setErrorMsg,
    refreshState,
  }
}
