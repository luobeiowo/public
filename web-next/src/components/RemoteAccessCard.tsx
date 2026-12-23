import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Smartphone,
  QrCode,
  Copy,
  Check,
  RefreshCw,
  Eye,
  EyeOff,
  LogOut,
  ShieldAlert,
  ChevronDown,
  ChevronUp,
  Wifi,
  Globe,
  Play,
  Square,
  Terminal,
} from 'lucide-react'
import { apiGet, apiPost } from '../lib/api'
import { generateQrMatrix, qrMatrixToSvgPath } from '../lib/qrcode'

interface LanUrlItem {
  name: string
  address: string
  url: string
  urlWithToken: string
  category?: 'lan' | 'vpn_mesh' | 'virtual' | 'other'
  priority?: number
  recommended?: boolean
  label?: string
}

interface TunnelStatusInfo {
  status: 'stopped' | 'starting' | 'running' | 'error'
  mode: 'quick' | 'named' | 'external'
  protocol: 'http2' | 'auto' | 'quic'
  useProxy: boolean
  publicUrl: string
  publicUrlWithToken?: string
  customPublicUrl: string
  hasNamedToken: boolean
  binaryFound: boolean
  binaryPath: string
  pid?: number | null
  startedAt: string | null
  lastError: string
  logs: string[]
}

interface RemoteInfoResp {
  ok: boolean
  enabled: boolean
  bindHost: string
  port: number
  isLocalClient: boolean
  onlineRemoteCount: number
  token: string
  lanUrls: LanUrlItem[]
  tunnel?: TunnelStatusInfo | null
}

export function RemoteAccessCard() {
  const [info, setInfo] = useState<RemoteInfoResp | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [activeTab, setActiveTab] = useState<'lan' | 'tunnel'>('lan')
  const [selectedAddr, setSelectedAddr] = useState<string>('')
  const [qrMode, setQrMode] = useState<'direct' | 'login'>('direct')
  const [showToken, setShowToken] = useState(false)
  const [showVirtual, setShowVirtual] = useState(false)
  const [showFirewallGuide, setShowFirewallGuide] = useState(false)
  const [showTunnelLogs, setShowTunnelLogs] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null)

  const [tunnelMode, setTunnelMode] = useState<'quick' | 'named' | 'external'>('quick')
  const [tunnelProtocol, setTunnelProtocol] = useState<'http2' | 'auto' | 'quic'>('http2')
  const [tunnelUseProxy, setTunnelUseProxy] = useState(false)
  const [customPublicUrl, setCustomPublicUrl] = useState('')
  const [namedTokenInput, setNamedTokenInput] = useState('')
  const pollTimerRef = useRef<number | null>(null)

  const syncTunnelDraft = useCallback((t?: TunnelStatusInfo | null) => {
    if (!t) return
    setTunnelMode(t.mode || 'quick')
    setTunnelProtocol(t.protocol || 'http2')
    setTunnelUseProxy(Boolean(t.useProxy))
    setCustomPublicUrl(t.customPublicUrl || '')
  }, [])

  const loadRemoteInfo = useCallback(async () => {
    setLoading(true)
    try {
      const data = await apiGet<RemoteInfoResp>('/api/remote-info')
      setInfo(data)
      setSelectedAddr((prev) => {
        if (prev && data.lanUrls.some((item) => item.address === prev)) return prev
        return data.lanUrls[0]?.address || ''
      })
      syncTunnelDraft(data.tunnel)
    } catch (err) {
      setFeedback({ ok: false, text: `获取远端信息失败：${String(err)}` })
    } finally {
      setLoading(false)
    }
  }, [syncTunnelDraft])

  useEffect(() => {
    let cancelled = false
    apiGet<RemoteInfoResp>('/api/remote-info')
      .then((data) => {
        if (cancelled) return
        setInfo(data)
        setSelectedAddr((prev) => {
          if (prev && data.lanUrls.some((item) => item.address === prev)) return prev
          return data.lanUrls[0]?.address || ''
        })
        syncTunnelDraft(data.tunnel)
      })
      .catch((err) => {
        if (!cancelled) {
          setFeedback({ ok: false, text: `获取远端信息失败：${String(err)}` })
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current)
    }
  }, [syncTunnelDraft])

  const tunnelStatus = info?.tunnel?.status ?? 'stopped'

  useEffect(() => {
    if (tunnelStatus !== 'starting') {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current)
        pollTimerRef.current = null
      }
      return
    }
    const startedAtMs = Date.now()
    pollTimerRef.current = window.setInterval(() => {
      apiGet<{ ok: boolean; tunnel: TunnelStatusInfo | null }>('/api/remote/tunnel/status')
        .then((res) => {
          if (!res.tunnel) return
          const nextTunnel = res.tunnel
          setInfo((prev) => (prev ? { ...prev, tunnel: nextTunnel } : prev))
          if (nextTunnel.status === 'running') {
            setFeedback({ ok: true, text: `公网隧道已连通：${nextTunnel.publicUrl || '就绪'}` })
          } else if (nextTunnel.status === 'error') {
            setFeedback({ ok: false, text: `公网隧道启动失败：${nextTunnel.lastError || '未知错误'}` })
          } else if (Date.now() - startedAtMs > 28_000) {
            setFeedback({ ok: false, text: '隧道启动耗时较长，可勾选「经由本地代理连接 Cloudflare」或查看下方日志。' })
            if (pollTimerRef.current) {
              window.clearInterval(pollTimerRef.current)
              pollTimerRef.current = null
            }
          }
        })
        .catch(() => {})
    }, 1000)
    return () => {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current)
        pollTimerRef.current = null
      }
    }
  }, [tunnelStatus])

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev))
      }, 1500)
    } catch {
      setFeedback({ ok: false, text: '浏览器拒绝写入剪贴板，请手动选中复制。' })
    }
  }

  async function handleToggleRemote(nextEnabled: boolean) {
    setBusy(true)
    setFeedback(null)
    try {
      const res = await apiPost<{ ok: boolean; enabled: boolean; disconnected?: number }>(
        '/api/remote-info/toggle',
        { enabled: nextEnabled }
      )
      setFeedback({
        ok: true,
        text: res.enabled
          ? '已开启局域网与手机远端访问'
          : `已关闭远端访问${res.disconnected ? `，并断开 ${res.disconnected} 个远端连接` : ''}`,
      })
      await loadRemoteInfo()
    } catch (err) {
      setFeedback({ ok: false, text: `切换失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleRotateToken() {
    if (!window.confirm('确认轮换 32 位远端口令？旧口令和已登录的手机会立刻失效，需要重新扫码或输入新口令。')) {
      return
    }
    setBusy(true)
    setFeedback(null)
    try {
      const res = await apiPost<{ ok: boolean; disconnected?: number }>('/api/remote-info/rotate', {})
      setFeedback({
        ok: true,
        text: `已轮换新远端口令${res.disconnected ? `，已踢下线 ${res.disconnected} 个旧远端会话` : ''}`,
      })
      await loadRemoteInfo()
    } catch (err) {
      setFeedback({ ok: false, text: `轮换失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleStartTunnel() {
    setBusy(true)
    setFeedback(null)
    try {
      const res = await apiPost<{ ok: boolean; tunnel: TunnelStatusInfo }>('/api/remote/tunnel/start', {
        mode: tunnelMode,
        protocol: tunnelProtocol,
        useProxy: tunnelUseProxy,
        customPublicUrl: customPublicUrl.trim(),
        ...(namedTokenInput.trim() ? { namedToken: namedTokenInput.trim() } : {}),
      })
      setInfo((prev) => (prev ? { ...prev, tunnel: res.tunnel } : prev))
      if (namedTokenInput.trim()) setNamedTokenInput('')
      setFeedback({
        ok: true,
        text:
          res.tunnel.status === 'running'
            ? `公网隧道已开启：${res.tunnel.publicUrl}`
            : '正在连接 Cloudflare 边缘节点分配公网地址（约 3~10 秒）...',
      })
    } catch (err) {
      setFeedback({ ok: false, text: `开启公网隧道失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleStopTunnel() {
    setBusy(true)
    setFeedback(null)
    try {
      const res = await apiPost<{ ok: boolean; tunnel: TunnelStatusInfo }>('/api/remote/tunnel/stop', {})
      setInfo((prev) => (prev ? { ...prev, tunnel: res.tunnel } : prev))
      setFeedback({ ok: true, text: '已停止公网隧道并清理进程' })
    } catch (err) {
      setFeedback({ ok: false, text: `停止公网隧道失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleRemoteLogout() {
    setBusy(true)
    try {
      await apiPost('/api/remote/logout', {})
      window.location.reload()
    } catch (err) {
      setFeedback({ ok: false, text: `退出登录失败：${String(err)}` })
      setBusy(false)
    }
  }

  const primaryUrls = useMemo(
    () => (info?.lanUrls ?? []).filter((u) => u.category !== 'virtual'),
    [info?.lanUrls]
  )
  const virtualUrls = useMemo(
    () => (info?.lanUrls ?? []).filter((u) => u.category === 'virtual'),
    [info?.lanUrls]
  )
  const selectedItem =
    info?.lanUrls.find((u) => u.address === selectedAddr) ?? primaryUrls[0] ?? info?.lanUrls[0] ?? null

  const tunnel = info?.tunnel ?? null
  const activeTunnelUrl = tunnel?.status === 'running' ? tunnel.publicUrl : ''
  const activeTunnelDirectUrl = tunnel?.status === 'running' ? tunnel.publicUrlWithToken || '' : ''

  const qrUrl =
    activeTab === 'tunnel'
      ? qrMode === 'direct'
        ? activeTunnelDirectUrl
        : activeTunnelUrl
      : selectedItem
        ? qrMode === 'direct'
          ? selectedItem.urlWithToken
          : selectedItem.url
        : ''

  const qrSvg = useMemo(() => {
    if (!qrUrl) return null
    try {
      return qrMatrixToSvgPath(generateQrMatrix(qrUrl), 2)
    } catch {
      return null
    }
  }, [qrUrl])

  const firewallCmd = info
    ? `powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\\enable-remote-firewall.ps1" -Port ${info.port}`
    : ''

  const maskedToken = info?.token ? `${info.token.slice(0, 6)}••••••••••••••••••••${info.token.slice(-4)}` : ''

  return (
    <section className="bg-white rounded-2xl border border-stone-200/80 p-4 md:p-5 shadow-xs space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-orange-50 text-orange-600 flex items-center justify-center shrink-0">
            <Smartphone className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-stone-800">手机与远端访问</span>
              {info && (
                <span
                  className={`text-[11px] px-2 py-0.5 rounded-full border ${
                    info.enabled
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : 'bg-stone-100 text-stone-500 border-stone-200'
                  }`}
                >
                  {info.enabled ? '已开启' : '已关闭'} · {info.bindHost}:{info.port}
                </span>
              )}
              {tunnel?.status === 'running' && (
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                  🌐 公网隧道运行中
                </span>
              )}
              {info && info.onlineRemoteCount > 0 && (
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                  远端在线 {info.onlineRemoteCount}
                </span>
              )}
              {info && !info.isLocalClient && (
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                  当前为远端设备
                </span>
              )}
            </div>
            <p className="text-xs text-stone-500 mt-0.5">
              支持同 Wi-Fi 局域网直连，也支持离开工位后通过 Cloudflare 公网隧穿（5G/异地）访问。
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={loading || busy}
            onClick={() => void loadRemoteInfo()}
            title="刷新网卡与隧道状态"
            className="p-1.5 rounded-lg text-stone-500 hover:text-stone-800 bg-stone-100 hover:bg-stone-200/70 cursor-pointer disabled:opacity-40"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>

          {info?.isLocalClient ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleToggleRemote(!info.enabled)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer transition disabled:opacity-40 ${
                info.enabled
                  ? 'bg-stone-800 text-white hover:bg-stone-700'
                  : 'bg-emerald-600 text-white hover:bg-emerald-700'
              }`}
            >
              {info.enabled ? '关闭远端访问' : '开启远端访问'}
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRemoteLogout()}
              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100 flex items-center gap-1 cursor-pointer disabled:opacity-40"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>退出登录</span>
            </button>
          )}
        </div>
      </div>

      {/* 模式切换 Tab */}
      <div className="inline-flex rounded-xl bg-stone-100 p-1 text-xs">
        <button
          type="button"
          onClick={() => setActiveTab('lan')}
          className={`px-3 py-1.5 rounded-lg flex items-center gap-1.5 cursor-pointer transition ${
            activeTab === 'lan' ? 'bg-white text-stone-800 font-semibold shadow-xs' : 'text-stone-500 hover:text-stone-700'
          }`}
        >
          <Wifi className="w-3.5 h-3.5 text-orange-500" />
          <span>局域网（同 Wi-Fi）</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('tunnel')}
          className={`px-3 py-1.5 rounded-lg flex items-center gap-1.5 cursor-pointer transition ${
            activeTab === 'tunnel' ? 'bg-white text-stone-800 font-semibold shadow-xs' : 'text-stone-500 hover:text-stone-700'
          }`}
        >
          <Globe className="w-3.5 h-3.5 text-indigo-500" />
          <span>公网隧穿（离开工位 / 5G）</span>
          {tunnel?.status === 'running' && <span className="w-2 h-2 rounded-full bg-emerald-500" />}
          {tunnel?.status === 'starting' && <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />}
        </button>
      </div>

      {feedback && (
        <div
          className={`px-3.5 py-2 rounded-xl text-xs border ${
            feedback.ok
              ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
              : 'bg-rose-50 border-rose-200 text-rose-700'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {info && !info.enabled && (
        <div className="px-3.5 py-2.5 rounded-xl bg-stone-50 border border-stone-200 text-xs text-stone-600">
          当前远端访问已关闭，仅电脑本机可访问；点击右上角「开启远端访问」即可恢复手机或公网连接。
        </div>
      )}

      {info && activeTab === 'lan' && info.bindHost === '127.0.0.1' && (
        <div className="px-3.5 py-2.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 flex items-start gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span>当前后端仅监听 127.0.0.1，局域网设备暂时无法连入。请使用默认模式重启后端以监听 0.0.0.0:{info.port}。</span>
        </div>
      )}

      {info && (
        <div className="grid grid-cols-1 md:grid-cols-[200px_minmax(0,1fr)] gap-4 items-start">
          {/* 左侧：离线 SVG 二维码（自动跟随当前 Tab） */}
          <div className="rounded-xl bg-stone-50 border border-stone-200/80 p-3 flex flex-col items-center gap-2.5">
            {qrSvg ? (
              <div className="p-2 bg-white rounded-xl border border-stone-200/80 shadow-xs">
                <svg
                  viewBox={`0 0 ${qrSvg.size} ${qrSvg.size}`}
                  className="w-36 h-36 text-stone-900"
                  shapeRendering="crispEdges"
                >
                  <rect width={qrSvg.size} height={qrSvg.size} fill="#ffffff" />
                  <path d={qrSvg.path} fill="currentColor" />
                </svg>
              </div>
            ) : (
              <div className="w-36 h-36 rounded-xl bg-stone-100 flex flex-col items-center justify-center text-xs text-stone-400 gap-1 text-center px-2">
                <QrCode className="w-6 h-6" />
                <span>{activeTab === 'tunnel' ? '开启隧道后生成公网二维码' : '暂无可用局域网地址'}</span>
              </div>
            )}

            <div className="flex w-full rounded-lg bg-stone-200/70 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setQrMode('direct')}
                className={`flex-1 py-1 rounded-md cursor-pointer transition ${
                  qrMode === 'direct' ? 'bg-white text-stone-800 font-medium shadow-xs' : 'text-stone-500'
                }`}
              >
                免密直连
              </button>
              <button
                type="button"
                onClick={() => setQrMode('login')}
                className={`flex-1 py-1 rounded-md cursor-pointer transition ${
                  qrMode === 'login' ? 'bg-white text-stone-800 font-medium shadow-xs' : 'text-stone-500'
                }`}
              >
                仅地址(需输口令)
              </button>
            </div>
          </div>

          {/* 右侧：局域网面板 或 公网隧穿面板 */}
          <div className="space-y-3 min-w-0">
            {activeTab === 'lan' ? (
              <>
                <div className="space-y-2">
                  <div className="text-xs font-medium text-stone-600 flex items-center gap-1.5">
                    <Wifi className="w-3.5 h-3.5 text-orange-500" />
                    <span>可用访问地址（点选切换左侧二维码）</span>
                  </div>

                  {primaryUrls.length === 0 ? (
                    <div className="text-xs text-stone-400 py-2 px-3 rounded-xl bg-stone-50 border border-dashed border-stone-200">
                      未检测到局域网 IPv4 网卡，请确认电脑已连接 Wi-Fi 或网线。
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {primaryUrls.map((u) => {
                        const active = selectedItem?.address === u.address
                        return (
                          <div
                            key={u.address}
                            onClick={() => setSelectedAddr(u.address)}
                            className={`p-2.5 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 cursor-pointer transition ${
                              active
                                ? 'bg-amber-50/70 border-amber-300'
                                : 'bg-stone-50 border-stone-200/70 hover:border-stone-300'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-semibold text-stone-800">{u.name}</span>
                                {u.recommended && (
                                  <span className="px-1.5 py-0.5 rounded-full text-[10px] bg-emerald-100 text-emerald-700 font-medium">
                                    {u.label}
                                  </span>
                                )}
                              </div>
                              <div className="font-mono text-[11px] text-stone-600 truncate mt-0.5">{u.url}</div>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                              <button
                                type="button"
                                onClick={() => void copyText(`url:${u.address}`, u.url)}
                                className="px-2 py-1 rounded-lg bg-white border border-stone-200 text-[11px] text-stone-600 hover:text-stone-900 flex items-center gap-1 cursor-pointer"
                              >
                                {copiedKey === `url:${u.address}` ? (
                                  <Check className="w-3 h-3 text-emerald-600" />
                                ) : (
                                  <Copy className="w-3 h-3" />
                                )}
                                <span>复制地址</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void copyText(`direct:${u.address}`, u.urlWithToken)}
                                className="px-2 py-1 rounded-lg bg-orange-500 text-white text-[11px] hover:bg-orange-600 flex items-center gap-1 cursor-pointer"
                              >
                                {copiedKey === `direct:${u.address}` ? (
                                  <Check className="w-3 h-3" />
                                ) : (
                                  <Copy className="w-3 h-3" />
                                )}
                                <span>免密链接</span>
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {virtualUrls.length > 0 && (
                    <div className="pt-1">
                      <button
                        type="button"
                        onClick={() => setShowVirtual((v) => !v)}
                        className="text-[11px] text-stone-400 hover:text-stone-600 flex items-center gap-1 cursor-pointer"
                      >
                        {showVirtual ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                        <span>{showVirtual ? '收起虚拟/代理网卡' : `显示虚拟/代理网卡 (${virtualUrls.length})`}</span>
                      </button>
                      {showVirtual && (
                        <div className="mt-1.5 space-y-1">
                          {virtualUrls.map((u) => {
                            const active = selectedItem?.address === u.address
                            return (
                              <div
                                key={u.address}
                                onClick={() => setSelectedAddr(u.address)}
                                className={`px-2.5 py-1.5 rounded-lg border text-[11px] flex items-center justify-between gap-2 cursor-pointer ${
                                  active
                                    ? 'bg-amber-50/70 border-amber-300'
                                    : 'bg-stone-50 border-stone-200/60 text-stone-500'
                                }`}
                              >
                                <div className="min-w-0 truncate">
                                  <span className="font-medium text-stone-700">{u.name}</span>
                                  <span className="mx-1.5 font-mono">{u.url}</span>
                                  <span className="text-stone-400">({u.label})</span>
                                </div>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void copyText(`v:${u.address}`, u.urlWithToken)
                                  }}
                                  className="px-2 py-0.5 rounded bg-white border border-stone-200 text-stone-600 shrink-0 cursor-pointer"
                                >
                                  {copiedKey === `v:${u.address}` ? '已复制' : '复制'}
                                </button>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => setShowFirewallGuide((v) => !v)}
                    className="text-[11px] text-stone-500 hover:text-stone-800 flex items-center gap-1 cursor-pointer"
                  >
                    {showFirewallGuide ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                    <span>手机连不上？查看 Windows 防火墙放行指引</span>
                  </button>
                  {showFirewallGuide && (
                    <div className="mt-2 p-3 rounded-xl bg-amber-50/70 border border-amber-200/70 text-xs text-stone-700 space-y-2">
                      <p>
                        1. 确认手机与电脑连在同一个 Wi-Fi，且不要用代理虚拟网卡（如 198.18.0.1），优先选上面标有「推荐」的地址。
                      </p>
                      <p>2. 若仍超时，请在电脑上以<strong>管理员身份</strong>打开 PowerShell，运行下面命令放行 TCP {info.port} 端口：</p>
                      <div className="flex items-center gap-2">
                        <code className="flex-1 px-2.5 py-1.5 rounded-lg bg-white border border-amber-200 font-mono text-[11px] break-all">
                          {firewallCmd}
                        </code>
                        <button
                          type="button"
                          onClick={() => void copyText('fw', firewallCmd)}
                          className="px-2.5 py-1.5 rounded-lg bg-stone-800 text-white text-[11px] shrink-0 cursor-pointer"
                        >
                          {copiedKey === 'fw' ? '已复制' : '复制命令'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </>
            ) : (
              /* 🌐 公网隧穿面板 */
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-1.5 text-stone-600">
                    <Globe className="w-3.5 h-3.5 text-indigo-500" />
                    <span className="font-medium">
                      {tunnel?.binaryFound
                        ? `已就绪：${tunnel.binaryPath}`
                        : '未检测到 cloudflared.exe（可使用外部隧道模式）'}
                    </span>
                  </div>
                  {info.isLocalClient && (
                    <div className="flex items-center gap-2">
                      {tunnel?.status === 'running' || tunnel?.status === 'starting' ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleStopTunnel()}
                          className="px-3 py-1.5 rounded-lg bg-rose-600 text-white hover:bg-rose-700 text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                        >
                          <Square className="w-3 h-3" />
                          <span>停止公网隧道</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={busy || !info.enabled}
                          onClick={() => void handleStartTunnel()}
                          className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                        >
                          <Play className="w-3 h-3" />
                          <span>开启公网隧道</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {tunnel?.status === 'running' && activeTunnelUrl && (
                  <div className="p-3 rounded-xl bg-emerald-50/80 border border-emerald-200 space-y-2">
                    <div className="text-xs font-semibold text-emerald-800">
                      ✅ 公网 HTTPS 已连通（出门用 5G 也能直接访问）
                    </div>
                    <div className="font-mono text-xs text-stone-800 bg-white px-2.5 py-1.5 rounded-lg border border-emerald-200/80 break-all">
                      {activeTunnelUrl}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void copyText('pubUrl', activeTunnelUrl)}
                        className="px-2.5 py-1 rounded-lg bg-white border border-stone-200 text-[11px] text-stone-700 hover:text-stone-900 flex items-center gap-1 cursor-pointer"
                      >
                        {copiedKey === 'pubUrl' ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                        <span>复制公网地址</span>
                      </button>
                      {activeTunnelDirectUrl && (
                        <button
                          type="button"
                          onClick={() => void copyText('pubDirect', activeTunnelDirectUrl)}
                          className="px-2.5 py-1 rounded-lg bg-orange-500 text-white text-[11px] hover:bg-orange-600 flex items-center gap-1 cursor-pointer"
                        >
                          {copiedKey === 'pubDirect' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                          <span>复制免密直连链接（发手机点开）</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {tunnel?.lastError && (
                  <div className="px-3 py-2 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700">
                    {tunnel.lastError}
                  </div>
                )}

                {/* 模式与参数配置（本机可调） */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                  <div>
                    <label className="block text-[11px] text-stone-500 mb-1">隧穿模式</label>
                    <select
                      value={tunnelMode}
                      disabled={!info.isLocalClient || tunnel?.status === 'running' || tunnel?.status === 'starting'}
                      onChange={(e) => setTunnelMode(e.target.value as 'quick' | 'named' | 'external')}
                      className="w-full rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5 text-xs outline-none focus:border-amber-400 disabled:opacity-60"
                    >
                      <option value="quick">免费临时公网 (trycloudflare.com)</option>
                      <option value="named">固定域名隧道 (Cloudflare Token)</option>
                      <option value="external">外部自定义公网 (frp / Tailscale)</option>
                    </select>
                  </div>

                  {tunnelMode !== 'external' && (
                    <div>
                      <label className="block text-[11px] text-stone-500 mb-1">传输协议（穿透受阻可切 http2/auto）</label>
                      <select
                        value={tunnelProtocol}
                        disabled={!info.isLocalClient || tunnel?.status === 'running' || tunnel?.status === 'starting'}
                        onChange={(e) => setTunnelProtocol(e.target.value as 'http2' | 'auto' | 'quic')}
                        className="w-full rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5 text-xs outline-none focus:border-amber-400 disabled:opacity-60"
                      >
                        <option value="http2">HTTP/2 over TLS (推荐，防火墙穿透强)</option>
                        <option value="auto">自动探测 (Auto)</option>
                        <option value="quic">QUIC / UDP</option>
                      </select>
                    </div>
                  )}
                </div>

                {tunnelMode !== 'quick' && (
                  <div className="space-y-2 text-xs">
                    <div>
                      <label className="block text-[11px] text-stone-500 mb-1">
                        {tunnelMode === 'named' ? '固定公网域名（在 Cloudflare Zero Trust 绑定的域名）' : '外部公网 HTTPS 地址'}
                      </label>
                      <input
                        type="text"
                        value={customPublicUrl}
                        disabled={!info.isLocalClient}
                        onChange={(e) => setCustomPublicUrl(e.target.value)}
                        placeholder="https://studio.yourdomain.com"
                        className="w-full rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5 text-xs font-mono outline-none focus:border-amber-400 disabled:opacity-60"
                      />
                    </div>
                    {tunnelMode === 'named' && (
                      <div>
                        <label className="block text-[11px] text-stone-500 mb-1">
                          Cloudflare Tunnel Token{tunnel?.hasNamedToken ? '（已保存，留空则沿用原 Token）' : ''}
                        </label>
                        <input
                          type="password"
                          value={namedTokenInput}
                          disabled={!info.isLocalClient}
                          onChange={(e) => setNamedTokenInput(e.target.value)}
                          placeholder={tunnel?.hasNamedToken ? '已保存，留空保留原 Token' : '粘贴 Zero Trust Tunnel Token'}
                          className="w-full rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5 text-xs font-mono outline-none focus:border-amber-400 disabled:opacity-60"
                        />
                      </div>
                    )}
                  </div>
                )}

                {tunnelMode !== 'external' && info.isLocalClient && (
                  <label className="inline-flex items-center gap-2 text-xs text-stone-600 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={tunnelUseProxy}
                      disabled={tunnel?.status === 'running' || tunnel?.status === 'starting'}
                      onChange={(e) => setTunnelUseProxy(e.target.checked)}
                      className="accent-indigo-600"
                    />
                    <span>经由本地代理连接 Cloudflare（若直连超时或卡在启动中，勾选此项再开启）</span>
                  </label>
                )}

                {(tunnel?.logs?.length ?? 0) > 0 && (
                  <div>
                    <button
                      type="button"
                      onClick={() => setShowTunnelLogs((v) => !v)}
                      className="text-[11px] text-stone-500 hover:text-stone-800 flex items-center gap-1 cursor-pointer"
                    >
                      <Terminal className="w-3 h-3" />
                      <span>{showTunnelLogs ? '收起隧道运行日志' : `查看隧道运行日志 (${tunnel!.logs.length} 行)`}</span>
                    </button>
                    {showTunnelLogs && (
                      <pre className="mt-1.5 p-2.5 rounded-xl bg-stone-900 text-stone-200 text-[11px] font-mono max-h-40 overflow-y-auto whitespace-pre-wrap break-all">
                        {tunnel!.logs.join('\n')}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 远端口令（局域网 & 公网共用） */}
            <div className="p-3 rounded-xl bg-stone-50 border border-stone-200/70 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-stone-700">32 位远端口令</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                    className="px-2 py-1 rounded-lg bg-white border border-stone-200 text-[11px] text-stone-600 hover:text-stone-900 flex items-center gap-1 cursor-pointer"
                  >
                    {showToken ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                    <span>{showToken ? '隐藏' : '查看'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyText('token', info.token)}
                    className="px-2 py-1 rounded-lg bg-white border border-stone-200 text-[11px] text-stone-600 hover:text-stone-900 flex items-center gap-1 cursor-pointer"
                  >
                    {copiedKey === 'token' ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                    <span>复制口令</span>
                  </button>
                  {info.isLocalClient && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRotateToken()}
                      className="px-2 py-1 rounded-lg bg-rose-50 border border-rose-200 text-[11px] text-rose-700 hover:bg-rose-100 cursor-pointer disabled:opacity-40"
                    >
                      轮换口令
                    </button>
                  )}
                </div>
              </div>
              <div className="font-mono text-xs px-2.5 py-1.5 rounded-lg bg-white border border-stone-200/80 text-stone-700 break-all select-all">
                {showToken ? info.token : maskedToken}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
