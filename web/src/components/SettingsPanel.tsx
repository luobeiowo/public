import { useCallback, useEffect, useRef, useState } from 'react'
import { useAutoClearNotice } from '../hooks/useAutoClearNotice'
import {
  Settings,
  Save,
  RotateCcw,
  Power,
  Eye,
  EyeOff,
  UserCog,
  Cpu,
  RefreshCw,
  Plus,
  Trash2,
  Activity,
  Pencil,
  Upload,
  FolderOpen,
  FolderTree,
  LifeBuoy,
  User,
  Server,
} from 'lucide-react'
import { apiGet, apiPost } from '../lib/api'
import { uploadAvatarImage } from '../lib/avatar'
import { getAvatarColor } from '../lib/format'
import { AddAgentModal } from './AddAgentModal'
import { AvatarBadge } from './AvatarBadge'
import { FolderBrowserModal } from './FolderBrowserModal'
import { RemoteAccessCard } from './RemoteAccessCard'
import { RosterManagerSection } from './RosterManagerSection'
import { EscapeHatchCard } from './EscapeHatchCard'
import { ModelSelectInput } from './ModelSelectInput'
import type {
  AgentProfileItem,
  CustomAgentConfig,
  EscapeHatchState,
  PublicSettings,
  RosterMember,
} from '../types/warroom'

interface SettingsPanelProps {
  settings?: PublicSettings
  roster?: RosterMember[]
  escapeHatch?: EscapeHatchState
  contextId?: string
  isDemo?: boolean
  onRefresh: () => Promise<void>
}

const AGENT_IDS = ['hakimi', 'dafeiyu', 'codex', 'gemini'] as const
type EditableAgentId = (typeof AGENT_IDS)[number]

type SettingsSection = 'models' | 'members' | 'failover' | 'profile' | 'system'

const SETTINGS_SECTIONS: Array<{
  id: SettingsSection
  label: string
  desc: string
  icon: typeof Cpu
}> = [
  { id: 'models', label: '模型与接入', desc: '配置模型型号、API Key、代理与自定义接入', icon: Cpu },
  { id: 'members', label: '成员与人设', desc: '管理团队名册、昵称、头像与系统提示词', icon: UserCog },
  { id: 'failover', label: '断线替补', desc: '主力离线或异常时自动切换到替补成员', icon: LifeBuoy },
  { id: 'profile', label: '个人资料', desc: '修改你的头像、昵称与沟通偏好', icon: User },
  { id: 'system', label: '远程与系统', desc: '远程访问、默认工作区目录与服务管理', icon: Server },
]

const AGENT_EFFECT_HINT: Record<EditableAgentId, string> = {
  dafeiyu: '名字、分工、提示词、模型与已注册状态下的 Key 均支持保存后即时生效。',
  codex: '名字、分工与提示词均支持保存后即时生效（本地 CLI 仍保留场景规则与 <room_meta> 协议约束）。',
  hakimi: '名字与分工即时生效；提示词已随下发载荷附带 persona 字段（取决于 MCP 值守脚本是否读取）。',
  gemini: '此处配置仅用于保留的 Gemini API / 快速分身通道。',
}

function settingsFields(s: PublicSettings) {
  return {
    deepseekModel: s.dafeiyu?.model || 'deepseek-chat',
    openaiBaseUrl: s.codex?.baseUrl || 'https://api.openai.com/v1',
    openaiModel: s.codex?.model || 'gpt-4.1-mini',
    geminiModel: s.gemini?.model || 'gemini-4-hydrogen',
    geminiSearchGrounding: s.gemini?.searchGrounding !== false,
    proxyUrl: s.proxyUrl || '',
    workspaceRoot: s.workspaceRoot || s.warroomRoot || '',
  }
}

export function SettingsPanel({ settings, roster, escapeHatch, contextId, isDemo, onRefresh }: SettingsPanelProps) {
  const baseline = useRef<PublicSettings | null>(null)
  const [activeSection, setActiveSection] = useState<SettingsSection>('models')
  const [selectedAgent, setSelectedAgent] = useState<EditableAgentId>('dafeiyu')

  const [profiles, setProfiles] = useState<Record<string, AgentProfileItem>>({})
  const [deepseekModel, setDeepseekModel] = useState('deepseek-chat')
  const [deepseekApiKey, setDeepseekApiKey] = useState('')
  const [clearDeepseekKey, setClearDeepseekKey] = useState(false)

  const [openaiBaseUrl, setOpenaiBaseUrl] = useState('https://api.openai.com/v1')
  const [openaiModel, setOpenaiModel] = useState('gpt-4.1-mini')
  const [openaiApiKey, setOpenaiApiKey] = useState('')
  const [clearOpenaiKey, setClearOpenaiKey] = useState(false)

  const [geminiModel, setGeminiModel] = useState('gemini-4-hydrogen')
  const [geminiSearchGrounding, setGeminiSearchGrounding] = useState(true)
  const [geminiApiKey, setGeminiApiKey] = useState('')
  const [clearGeminiKey, setClearGeminiKey] = useState(false)

  const [proxyUrl, setProxyUrl] = useState('')
  const [workspaceRoot, setWorkspaceRoot] = useState('')
  const [pickingFolder, setPickingFolder] = useState(false)
  const [folderBrowserOpen, setFolderBrowserOpen] = useState(false)
  const [showKeys, setShowKeys] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const clearNotice = useCallback(() => setNotice(null), [])
  useAutoClearNotice(notice, clearNotice)
  const [modalAgent, setModalAgent] = useState<CustomAgentConfig | null | undefined>(undefined)
  const [avatarUploading, setAvatarUploading] = useState(false)
  const [bossAvatarUploading, setBossAvatarUploading] = useState(false)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)
  const bossAvatarInputRef = useRef<HTMLInputElement | null>(null)

  function hydrateFromSettings(s?: PublicSettings) {
    if (!s) return
    baseline.current = s
    const values = settingsFields(s)
    setProfiles(structuredClone(s.agentProfiles || {}))
    setDeepseekModel(values.deepseekModel)
    setOpenaiBaseUrl(values.openaiBaseUrl)
    setOpenaiModel(values.openaiModel)
    setGeminiModel(values.geminiModel)
    setGeminiSearchGrounding(values.geminiSearchGrounding)
    setProxyUrl(values.proxyUrl)
    setWorkspaceRoot(values.workspaceRoot)
  }

  // 只在首次拿到 settings 时填入，避免 3 秒轮询冲掉正在编辑的文字
  useEffect(() => {
    if (settings && !baseline.current) {
      hydrateFromSettings(settings)
    }
  }, [settings])

  const bossProfile: AgentProfileItem = profiles.boss ?? {
    displayName: '老大',
    emoji: '👑',
    avatarUrl: '',
    role: '最高指挥官',
    persona: '',
  }

  function updateBossProfile(field: keyof AgentProfileItem, value: string) {
    setProfiles((prev) => ({
      ...prev,
      boss: {
        ...(prev.boss ?? bossProfile),
        [field]: value,
      },
    }))
  }

  async function handleBossAvatarChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const actionContextId = contextId
    setBossAvatarUploading(true)
    setNotice(null)
    try {
      const url = await uploadAvatarImage(file, 'boss', actionContextId)
      updateBossProfile('avatarUrl', url)
      setNotice({ ok: true, text: '个人头像已上传，点击右上角「保存设置」后生效。' })
    } catch (err) {
      setNotice({ ok: false, text: `头像上传失败：${err instanceof Error ? err.message : String(err)}` })
    } finally {
      setBossAvatarUploading(false)
    }
  }

  function handleResetBossDraft() {
    const def = settings?.defaultAgentProfiles?.boss ?? {
      displayName: '老大',
      emoji: '👑',
      avatarUrl: '',
      role: '最高指挥官',
      persona: '',
    }
    setProfiles((prev) => ({ ...prev, boss: { ...def } }))
    setNotice({ ok: true, text: '已将个人资料恢复为默认值，点击「保存设置」后生效。' })
  }

  const currentProfile: AgentProfileItem = profiles[selectedAgent] ?? {
    displayName: selectedAgent,
    emoji: '🤖',
    avatarUrl: '',
    role: '',
    persona: '',
  }

  function updateCurrentProfile(field: keyof AgentProfileItem, value: string) {
    setProfiles((prev) => ({
      ...prev,
      [selectedAgent]: {
        ...(prev[selectedAgent] ?? currentProfile),
        [field]: value,
      },
    }))
  }

  async function handleAvatarFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const actionContextId = contextId
    setAvatarUploading(true)
    setNotice(null)
    try {
      const url = await uploadAvatarImage(file, selectedAgent, actionContextId)
      updateCurrentProfile('avatarUrl', url)
      setNotice({ ok: true, text: '头像图片已上传，点击右上角「保存设置」后生效。' })
    } catch (err) {
      setNotice({ ok: false, text: `头像上传失败：${err instanceof Error ? err.message : String(err)}` })
    } finally {
      setAvatarUploading(false)
    }
  }

  function handleResetCurrentDraft() {
    const def = settings?.defaultAgentProfiles?.[selectedAgent]
    if (!def) return
    setProfiles((prev) => ({
      ...prev,
      [selectedAgent]: { ...def },
    }))
    setNotice({
      ok: true,
      text: `已将 ${selectedAgent} 的表单恢复为默认值，点击「保存设置」后正式生效。`,
    })
  }

  async function handleReloadFromServer() {
    setBusy(true)
    setNotice(null)
    try {
      const data = await apiGet<{ settings?: PublicSettings }>('/api/settings')
      hydrateFromSettings(data.settings)
      setDeepseekApiKey('')
      setOpenaiApiKey('')
      setGeminiApiKey('')
      setClearDeepseekKey(false)
      setClearOpenaiKey(false)
      setClearGeminiKey(false)
      setNotice({ ok: true, text: '已从服务端重新载入最新设置' })
    } catch (err) {
      setNotice({ ok: false, text: `读取失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleSave() {
    if (!baseline.current || isDemo || busy) return
    setBusy(true)
    setNotice(null)
    try {
      const before = settingsFields(baseline.current)
      const values = {
        deepseekModel: deepseekModel.trim(),
        openaiBaseUrl: openaiBaseUrl.trim(),
        openaiModel: openaiModel.trim(),
        geminiModel: geminiModel.trim(),
        geminiSearchGrounding,
        proxyUrl: proxyUrl.trim(),
        workspaceRoot: workspaceRoot.trim(),
      }
      // 与打开表单时的快照比较，避免覆盖另一个窗口刚更新的无关字段。
      const payload: Record<string, unknown> = {}
      for (const key of Object.keys(values) as (keyof typeof values)[]) {
        if (values[key] !== before[key]) payload[key] = values[key]
      }
      const changedProfiles: Record<string, Partial<AgentProfileItem>> = {}
      for (const [id, profile] of Object.entries(profiles)) {
        const original = baseline.current.agentProfiles?.[id]
        const delta = Object.fromEntries(
          Object.entries(profile).filter(([field, value]) =>
            String(value ?? '').trim() !== String(original?.[field as keyof AgentProfileItem] ?? '').trim()
          )
        )
        if (Object.keys(delta).length) changedProfiles[id] = delta
      }
      if (Object.keys(changedProfiles).length) payload.agentProfiles = changedProfiles

      // 留空的 API Key 不传，防止 saveSecrets 把已存的 Key 误删
      if (clearDeepseekKey) payload.deepseekApiKey = ''
      else if (deepseekApiKey.trim()) payload.deepseekApiKey = deepseekApiKey.trim()

      if (clearOpenaiKey) payload.openaiApiKey = ''
      else if (openaiApiKey.trim()) payload.openaiApiKey = openaiApiKey.trim()

      if (clearGeminiKey) payload.geminiApiKey = ''
      else if (geminiApiKey.trim()) payload.geminiApiKey = geminiApiKey.trim()

      if (!Object.keys(payload).length) {
        setNotice({ ok: true, text: '没有需要保存的更改。' })
        return
      }
      const actionContextId = contextId
      const data = await apiPost<{ changed: boolean; settings?: PublicSettings }>(
        '/api/settings',
        payload,
        { contextId: actionContextId }
      )

      hydrateFromSettings(data.settings)
      setDeepseekApiKey('')
      setOpenaiApiKey('')
      setGeminiApiKey('')
      setClearDeepseekKey(false)
      setClearOpenaiKey(false)
      setClearGeminiKey(false)
      setNotice({ ok: true, text: data.changed ? '已保存更改。' : '没有需要保存的更改。' })
      if (data.changed) await onRefresh()
    } catch (err) {
      setNotice({ ok: false, text: `保存失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleToggleCustomAgent(ag: CustomAgentConfig) {
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (actionContextId) headers['X-Warroom-Context'] = actionContextId
      const res = await fetch(`/api/agents/custom/${encodeURIComponent(ag.id)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ enabled: !ag.enabled }),
      })
      const data = (await res.json()) as { ok?: boolean; error?: string }
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`)
      await onRefresh()
      setNotice({ ok: true, text: `已${ag.enabled ? '停用' : '启用'}自定义成员 @${ag.id}` })
    } catch (err) {
      setNotice({ ok: false, text: `切换失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleTestCustomAgent(ag: CustomAgentConfig) {
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      const data = await apiPost<{ ok: boolean; latencyMs: number; health?: { error?: string; model?: string } }>(
        `/api/agents/custom/${encodeURIComponent(ag.id)}/test`,
        {},
        { contextId: actionContextId }
      )
      setNotice({
        ok: data.ok,
        text: data.ok
          ? `✅ @${ag.id} 健康检查通过（${data.latencyMs}ms · ${data.health?.model || ag.model || ag.command}）`
          : `⚠️ @${ag.id} 检查未通过：${data.health?.error || '未就绪'}`,
      })
    } catch (err) {
      setNotice({ ok: false, text: `测活失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleDeleteCustomAgent(ag: CustomAgentConfig) {
    if (!window.confirm(`确认移除自定义成员 ${ag.emoji} ${ag.displayName} (@${ag.id})？历史聊天记录仍会保留。`)) return
    const actionContextId = contextId
    setBusy(true)
    setNotice(null)
    try {
      const headers: Record<string, string> = {}
      if (actionContextId) headers['X-Warroom-Context'] = actionContextId
      const res = await fetch(`/api/agents/custom/${encodeURIComponent(ag.id)}`, { method: 'DELETE', headers })
      const data = (await res.json()) as { ok?: boolean; error?: string }
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`)
      await onRefresh()
      setNotice({ ok: true, text: `已移除自定义成员 @${ag.id}` })
    } catch (err) {
      setNotice({ ok: false, text: `删除失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handlePickWorkspaceFolder() {
    const actionContextId = contextId
    setPickingFolder(true)
    setNotice(null)
    try {
      const res = await apiPost<{ ok: boolean; cancelled?: boolean; path?: string }>(
        '/api/workspace/pick',
        { initialPath: workspaceRoot.trim() },
        { contextId: actionContextId }
      )
      if (!res.cancelled && res.path) {
        setWorkspaceRoot(res.path)
        setNotice({ ok: true, text: `已选择目录：${res.path}，点击右上角「保存设置」后生效。` })
      }
    } catch {
      // 非本机浏览器或不支持系统弹窗时，无缝降级到网页目录浏览器
      setFolderBrowserOpen(true)
    } finally {
      setPickingFolder(false)
    }
  }

  async function handleShutdown() {
    if (!window.confirm('确认关闭本地后端服务？关闭后页面将断开连接，需要重新启动。')) return
    setBusy(true)
    setNotice(null)
    try {
      await apiPost('/api/shutdown')
      setNotice({ ok: true, text: '后端已收到优雅关机指令，正在收尾退出。' })
    } catch (err) {
      setNotice({ ok: false, text: `关机失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  const currentSectionMeta = SETTINGS_SECTIONS.find((s) => s.id === activeSection) ?? SETTINGS_SECTIONS[0]
  const CurrentSectionIcon = currentSectionMeta.icon
  const customAgents = settings?.customAgents ?? []

  if (isDemo) {
    return (
      <div className="flex-1 bg-[#f7f7f6] flex items-center justify-center p-6">
        <div className="max-w-lg w-full bg-white rounded-2xl border border-emerald-200 p-6 shadow-xs space-y-3">
          <div className="flex items-center gap-2 text-emerald-900 font-semibold text-sm">
            <Settings className="w-4 h-4 text-emerald-600" />
            <span>离线演示模式已锁定正式设置</span>
          </div>
          <p className="text-xs text-stone-600 leading-relaxed">
            为防止演示期间误改真实 API Key、成员名册、代理或远端访问配置，设置面板在离线演示模式下处于只读保护状态，且不会暴露任何真实密钥或目录路径。
          </p>
          <p className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200/80 rounded-xl px-3.5 py-2.5">
            如需配置真实模型或管理团队名册，请先点击顶部绿色横幅中的「退出 Demo 恢复真实团队」（强制演示启动时请取消 WARROOM_DEMO_MODE=1 后重启）。
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex-1 bg-[#f7f7f6] flex min-w-0 overflow-hidden">
      {/* 桌面端二级抽屉导航 */}
      <aside className="hidden md:flex w-52 shrink-0 bg-white/95 border-r border-stone-200/80 flex-col">
        <div className="h-14 px-4 border-b border-stone-200/70 flex items-center gap-2 shrink-0">
          <Settings className="w-4 h-4 text-orange-500" />
          <span className="text-sm font-semibold text-stone-800">设置</span>
        </div>
        <nav className="flex-1 overflow-y-auto p-2.5 space-y-1">
          {SETTINGS_SECTIONS.map((sec) => {
            const Icon = sec.icon
            const active = activeSection === sec.id
            return (
              <button
                key={sec.id}
                type="button"
                onClick={() => setActiveSection(sec.id)}
                className={`w-full px-3 py-2.5 rounded-xl text-left flex items-center justify-between gap-2 transition cursor-pointer border ${
                  active
                    ? 'bg-amber-50/90 border-amber-200/90 text-amber-950 font-semibold shadow-2xs'
                    : 'border-transparent text-stone-600 hover:bg-stone-100/80 hover:text-stone-800'
                }`}
              >
                <span className="flex items-center gap-2.5 text-xs min-w-0">
                  <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-orange-500' : 'text-stone-400'}`} />
                  <span className="truncate">{sec.label}</span>
                </span>
                {sec.id === 'models' && (
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded-full shrink-0 ${
                      active ? 'bg-amber-200/70 text-amber-900' : 'bg-stone-100 text-stone-500'
                    }`}
                  >
                    {3 + customAgents.length}
                  </span>
                )}
              </button>
            )
          })}
        </nav>
      </aside>

      {/* 右侧内容区 */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* 移动端横向胶囊切换 */}
        <div className="md:hidden flex items-center gap-1.5 px-3 py-2 border-b border-stone-200/70 bg-white overflow-x-auto shrink-0">
          {SETTINGS_SECTIONS.map((sec) => {
            const Icon = sec.icon
            const active = activeSection === sec.id
            return (
              <button
                key={sec.id}
                type="button"
                onClick={() => setActiveSection(sec.id)}
                className={`px-3 py-1.5 rounded-full text-xs flex items-center gap-1.5 shrink-0 cursor-pointer border transition ${
                  active
                    ? 'bg-amber-50 border-amber-300 text-amber-900 font-semibold'
                    : 'bg-stone-50 border-stone-200 text-stone-600'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{sec.label}</span>
              </button>
            )
          })}
        </div>

        {/* 顶栏 */}
        <header className="min-h-14 py-2 px-4 md:px-6 border-b border-stone-200/70 bg-white/80 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <CurrentSectionIcon className="w-4.5 h-4.5 text-orange-500 shrink-0" />
            <h2 className="text-sm font-semibold text-stone-800 truncate">{currentSectionMeta.label}</h2>
            <span className="hidden sm:inline text-xs text-stone-400 truncate">{currentSectionMeta.desc}</span>
          </div>

          <div className="flex items-center gap-2">
            <button
              disabled={busy}
              onClick={handleReloadFromServer}
              className="px-3 py-1.5 rounded-lg text-xs text-stone-600 bg-stone-100 hover:bg-stone-200/80 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>重新载入</span>
            </button>
            <button
              disabled={busy}
              onClick={handleSave}
              className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-stone-800 text-white hover:bg-stone-700 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{busy ? '保存中...' : '保存设置'}</span>
            </button>
          </div>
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

          {/* 分区 1：模型与接入 */}
          {activeSection === 'models' && (
            <div className="space-y-4">
              {/* 顶部紧凑工具条：代理与密钥显示开关 */}
              <section className="bg-white rounded-2xl border border-stone-200/80 p-4 shadow-xs space-y-2.5">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div className="flex-1 min-w-[220px] max-w-md">
                    <label className="block text-xs text-stone-500 mb-1">本地代理地址（proxyUrl）</label>
                    <input
                      type="text"
                      value={proxyUrl}
                      onChange={(e) => setProxyUrl(e.target.value)}
                      placeholder="留空不使用代理，例如 http://127.0.0.1:7890"
                      className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-1.5 text-xs font-mono text-stone-800 outline-none focus:border-amber-400"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowKeys(!showKeys)}
                    className="px-3 py-1.5 rounded-xl border border-stone-200 bg-stone-50 hover:bg-stone-100 text-xs text-stone-600 flex items-center gap-1.5 cursor-pointer"
                  >
                    {showKeys ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    <span>{showKeys ? '隐藏密钥' : '显示输入'}</span>
                  </button>
                </div>
                <div className="text-[11px] text-stone-400">
                  API Key 留空保存时默认保留原密钥，不会覆盖；只有勾选「清空」才会移除已存密钥。
                </div>
              </section>

              {/* 统一等宽模型与自定义接入网格 */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* DeepSeek */}
                <div className="bg-white p-4 rounded-2xl border border-stone-200/80 shadow-xs flex flex-col justify-between gap-3">
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-semibold text-stone-800 truncate">DeepSeek（大肥鱼）</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-stone-100 text-stone-500 shrink-0">
                          内置
                        </span>
                      </div>
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full shrink-0 ${
                          settings?.dafeiyu?.fastEnabled
                            ? 'bg-emerald-100 text-emerald-700'
                            : 'bg-stone-200 text-stone-500'
                        }`}
                      >
                        {settings?.dafeiyu?.fastEnabled ? '已配 Key' : '未配 Key'}
                      </span>
                    </div>
                    <ModelSelectInput
                      value={deepseekModel}
                      onChange={setDeepseekModel}
                      placeholder="deepseek-chat"
                      fetchConfig={{ provider: 'deepseek', apiKey: deepseekApiKey.trim() || undefined }}
                      canFetch={Boolean(deepseekApiKey.trim() || (settings?.dafeiyu?.fastEnabled && !clearDeepseekKey))}
                      disabledFetchHint="请先配置 DeepSeek API Key 才能拉取"
                    />
                    <input
                      type={showKeys ? 'text' : 'password'}
                      value={deepseekApiKey}
                      disabled={clearDeepseekKey}
                      onChange={(e) => setDeepseekApiKey(e.target.value)}
                      placeholder={settings?.dafeiyu?.fastEnabled ? '留空保留原 Key，输入则替换' : '输入 DeepSeek API Key'}
                      className="w-full rounded-lg border border-stone-200 bg-stone-50/70 px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400 focus:bg-white disabled:opacity-40"
                    />
                  </div>
                  <div className="pt-2 border-t border-stone-100 flex items-center justify-between">
                    <label className="inline-flex items-center gap-1.5 text-[11px] text-stone-500 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={clearDeepseekKey}
                        onChange={(e) => setClearDeepseekKey(e.target.checked)}
                        className="accent-rose-500"
                      />
                      <span>清空已保存的 DeepSeek Key</span>
                    </label>
                  </div>
                </div>

                {/* OpenAI 兼容 */}
                <div className="bg-white p-4 rounded-2xl border border-stone-200/80 shadow-xs flex flex-col justify-between gap-3">
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-semibold text-stone-800 truncate">OpenAI 兼容（Codex API）</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-stone-100 text-stone-500 shrink-0">
                          内置
                        </span>
                      </div>
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full shrink-0 ${
                          settings?.codex?.fastEnabled
                            ? 'bg-emerald-100 text-emerald-700'
                            : 'bg-stone-200 text-stone-500'
                        }`}
                      >
                        {settings?.codex?.fastEnabled ? '已配 Key' : '未配 Key'}
                      </span>
                    </div>
                    <input
                      type="text"
                      value={openaiBaseUrl}
                      onChange={(e) => setOpenaiBaseUrl(e.target.value)}
                      placeholder="https://api.openai.com/v1"
                      className="w-full rounded-lg border border-stone-200 bg-stone-50/70 px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400 focus:bg-white"
                    />
                    <ModelSelectInput
                      value={openaiModel}
                      onChange={setOpenaiModel}
                      placeholder="gpt-4.1-mini"
                      fetchConfig={{
                        provider: 'openai',
                        baseUrl: openaiBaseUrl.trim() || undefined,
                        apiKey: openaiApiKey.trim() || undefined,
                      }}
                      canFetch={Boolean(openaiApiKey.trim() || (settings?.codex?.fastEnabled && !clearOpenaiKey))}
                      disabledFetchHint="请先配置 OpenAI 兼容 API Key 才能拉取"
                    />
                    <input
                      type={showKeys ? 'text' : 'password'}
                      value={openaiApiKey}
                      disabled={clearOpenaiKey}
                      onChange={(e) => setOpenaiApiKey(e.target.value)}
                      placeholder={settings?.codex?.fastEnabled ? '留空保留原 Key，输入则替换' : '输入 OpenAI 兼容 API Key'}
                      className="w-full rounded-lg border border-stone-200 bg-stone-50/70 px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400 focus:bg-white disabled:opacity-40"
                    />
                  </div>
                  <div className="pt-2 border-t border-stone-100 flex items-center justify-between">
                    <label className="inline-flex items-center gap-1.5 text-[11px] text-stone-500 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={clearOpenaiKey}
                        onChange={(e) => setClearOpenaiKey(e.target.checked)}
                        className="accent-rose-500"
                      />
                      <span>清空已保存的 OpenAI Key</span>
                    </label>
                  </div>
                </div>

                {/* Gemini（等宽卡片） */}
                <div className="bg-white p-4 rounded-2xl border border-stone-200/80 shadow-xs flex flex-col justify-between gap-3">
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-semibold text-stone-800 truncate">Gemini（保留配置项）</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-stone-100 text-stone-500 shrink-0">
                          内置
                        </span>
                      </div>
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full shrink-0 ${
                          settings?.gemini?.fastEnabled
                            ? 'bg-emerald-100 text-emerald-700'
                            : 'bg-stone-200 text-stone-500'
                        }`}
                      >
                        {settings?.gemini?.fastEnabled ? '已配 Key' : '未配 Key'}
                      </span>
                    </div>
                    <ModelSelectInput
                      value={geminiModel}
                      onChange={setGeminiModel}
                      placeholder="输入 Gemini 模型型号"
                      fetchConfig={{ provider: 'gemini', apiKey: geminiApiKey.trim() || undefined }}
                      canFetch={Boolean(geminiApiKey.trim() || (settings?.gemini?.fastEnabled && !clearGeminiKey))}
                      disabledFetchHint="请先配置 Gemini API Key 才能拉取"
                    />
                    <input
                      type={showKeys ? 'text' : 'password'}
                      value={geminiApiKey}
                      disabled={clearGeminiKey}
                      onChange={(e) => setGeminiApiKey(e.target.value)}
                      placeholder={settings?.gemini?.fastEnabled ? '留空保留原 Key，输入则替换' : '输入 Gemini API Key'}
                      className="w-full rounded-lg border border-stone-200 bg-stone-50/70 px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400 focus:bg-white disabled:opacity-40"
                    />
                  </div>
                  <div className="pt-2 border-t border-stone-100 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-stone-500">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={geminiSearchGrounding}
                        onChange={(e) => setGeminiSearchGrounding(e.target.checked)}
                        className="accent-orange-500"
                      />
                      <span>允许联网搜索</span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={clearGeminiKey}
                        onChange={(e) => setClearGeminiKey(e.target.checked)}
                        className="accent-rose-500"
                      />
                      <span>清空已保存 Key</span>
                    </label>
                  </div>
                </div>

                {/* 动态扩展自定义模型 / CLI 卡片 */}
                {customAgents.map((ag) => (
                  <div
                    key={ag.id}
                    className="bg-white p-4 rounded-2xl border border-stone-200/80 shadow-xs flex flex-col justify-between gap-3"
                  >
                    <div className="space-y-2.5 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <AvatarBadge
                            avatarUrl={ag.avatarUrl}
                            fallbackText={ag.emoji}
                            fallbackClass={getAvatarColor(ag.id)}
                            sizeClass="w-6 h-6 text-xs shrink-0"
                            alt={ag.displayName}
                          />
                          <span className="text-xs font-semibold text-stone-800 truncate">
                            {ag.displayName} <span className="font-normal text-stone-400">(@{ag.id})</span>
                          </span>
                        </div>
                        <span
                          className={`text-[10px] px-2 py-0.5 rounded-full shrink-0 ${
                            ag.enabled ? 'bg-emerald-100 text-emerald-700' : 'bg-stone-200 text-stone-500'
                          }`}
                        >
                          {ag.enabled ? '已启用' : '已停用'}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                        <span className="px-2 py-0.5 rounded-full bg-stone-100 text-stone-600 font-mono">
                          {ag.type}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200/70">
                          {ag.autoJoinAutonomous ? '常驻接龙' : '顾问模式'}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-stone-100 text-stone-700 border border-stone-200 font-mono">
                          上限 {ag.maxGrantLevel || 'L1'}
                        </span>
                        {ag.autoReadInWorkMode && (
                          <span className="px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200/70">
                            工作自动只读
                          </span>
                        )}
                      </div>

                      <div className="text-[11px] text-stone-500 font-mono truncate bg-stone-50 rounded-lg px-2.5 py-1.5 border border-stone-100">
                        {ag.type === 'openai-compat'
                          ? `${ag.model} · ${ag.baseUrl} · ${
                              ag.requireApiKey === false ? '免 Key' : ag.hasApiKey ? '已配 Key' : '未配 Key'
                            }`
                          : `${ag.command} ${(ag.argsTemplate ?? []).join(' ')}`}
                      </div>
                    </div>

                    <div className="pt-2 border-t border-stone-100 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleToggleCustomAgent(ag)}
                          className="px-2.5 py-1 rounded-lg border border-stone-200 bg-stone-50 text-[11px] text-stone-700 hover:bg-stone-100 cursor-pointer disabled:opacity-40"
                        >
                          {ag.enabled ? '停用' : '启用'}
                        </button>
                        <button
                          type="button"
                          disabled={busy || !ag.enabled}
                          onClick={() => void handleTestCustomAgent(ag)}
                          title="健康检查"
                          className="px-2.5 py-1 rounded-lg border border-stone-200 bg-stone-50 text-[11px] text-stone-700 hover:bg-stone-100 flex items-center gap-1 cursor-pointer disabled:opacity-40"
                        >
                          <Activity className="w-3 h-3" />
                          <span>测活</span>
                        </button>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setModalAgent(ag)}
                          title="编辑"
                          className="p-1.5 rounded-lg border border-stone-200 bg-white text-stone-600 hover:bg-stone-100 cursor-pointer disabled:opacity-40"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDeleteCustomAgent(ag)}
                          title="移除"
                          className="p-1.5 rounded-lg border border-rose-200 bg-white text-rose-600 hover:bg-rose-50 cursor-pointer disabled:opacity-40"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}

                {/* 末尾虚线添加卡片 */}
                <button
                  type="button"
                  onClick={() => setModalAgent(null)}
                  className="min-h-[168px] p-5 rounded-2xl border-2 border-dashed border-stone-200 hover:border-orange-300 bg-white/60 hover:bg-amber-50/40 flex flex-col items-center justify-center gap-2 text-center transition cursor-pointer group"
                >
                  <div className="w-9 h-9 rounded-xl bg-stone-100 group-hover:bg-orange-100 text-stone-500 group-hover:text-orange-600 flex items-center justify-center transition">
                    <Plus className="w-5 h-5" />
                  </div>
                  <div className="text-xs font-semibold text-stone-700 group-hover:text-orange-700">
                    添加新模型 / 接入
                  </div>
                  <p className="text-[11px] text-stone-400 max-w-[240px] leading-relaxed">
                    热插拔通义千问、Kimi、GLM、OpenRouter、本地 Ollama 或受控本地 CLI
                  </p>
                </button>
              </div>
            </div>
          )}

          {/* 分区 2：成员与人设 */}
          {activeSection === 'members' && (
            <div className="space-y-5">
              <RosterManagerSection initialRoster={roster} onRefresh={onRefresh} />

              <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-4">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-2 text-sm font-semibold text-stone-800">
                    <UserCog className="w-4 h-4 text-orange-500" />
                    <span>成员名字与提示词（Persona）</span>
                  </div>
                  <button
                    type="button"
                    onClick={handleResetCurrentDraft}
                    className="px-2.5 py-1 rounded-lg text-xs text-stone-500 hover:text-stone-800 bg-stone-100 hover:bg-stone-200/70 flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>恢复当前成员默认</span>
                  </button>
                </div>

                <div className="flex flex-wrap gap-2">
                  {AGENT_IDS.map((id) => {
                    const p = profiles[id]
                    const active = selectedAgent === id
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setSelectedAgent(id)}
                        className={`px-3 py-1.5 rounded-xl text-xs font-medium border cursor-pointer transition flex items-center gap-1.5 ${
                          active
                            ? 'bg-amber-50 border-amber-400 text-amber-900'
                            : 'bg-stone-50 border-stone-200 text-stone-600 hover:bg-stone-100'
                        }`}
                      >
                        <AvatarBadge
                          avatarUrl={p?.avatarUrl}
                          fallbackText={p?.emoji || '🤖'}
                          fallbackClass={getAvatarColor(id)}
                          sizeClass="w-5 h-5 text-[11px]"
                          alt={p?.displayName || id}
                        />
                        <span>{p?.displayName || id}</span>
                      </button>
                    )
                  })}
                </div>

                <div className="text-[11px] text-amber-800 bg-amber-50/70 border border-amber-200/60 rounded-xl px-3 py-2">
                  {AGENT_EFFECT_HINT[selectedAgent]}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-6 gap-3">
                  <div className="md:col-span-2">
                    <label className="block text-xs text-stone-500 mb-1">头像（图片 / Emoji）</label>
                    <div className="flex items-center gap-2">
                      <AvatarBadge
                        avatarUrl={currentProfile.avatarUrl}
                        fallbackText={currentProfile.emoji || '🤖'}
                        fallbackClass={getAvatarColor(selectedAgent)}
                        sizeClass="w-9 h-9 text-base border border-stone-200"
                        alt={currentProfile.displayName}
                      />
                      <input
                        type="text"
                        value={currentProfile.emoji}
                        onChange={(e) => updateCurrentProfile('emoji', e.target.value)}
                        className="w-14 rounded-xl border border-stone-200 bg-stone-50 px-2 py-2 text-sm text-center outline-none focus:border-amber-400"
                      />
                      <input
                        ref={avatarInputRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        onChange={(e) => void handleAvatarFileChange(e)}
                        className="hidden"
                      />
                      <button
                        type="button"
                        disabled={avatarUploading || busy}
                        onClick={() => avatarInputRef.current?.click()}
                        className="px-2.5 py-2 rounded-xl border border-stone-200 bg-stone-50 hover:bg-amber-50 hover:border-amber-300 text-xs text-stone-700 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <Upload className="w-3.5 h-3.5 text-orange-500" />
                        <span>{avatarUploading ? '上传中...' : '传图'}</span>
                      </button>
                      {currentProfile.avatarUrl && (
                        <button
                          type="button"
                          disabled={avatarUploading || busy}
                          onClick={() => updateCurrentProfile('avatarUrl', '')}
                          title="清除图片头像"
                          className="p-2 rounded-xl border border-rose-200 bg-white hover:bg-rose-50 text-rose-600 cursor-pointer disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="md:col-span-2">
                    <label className="block text-xs text-stone-500 mb-1">显示名称</label>
                    <input
                      type="text"
                      value={currentProfile.displayName}
                      onChange={(e) => updateCurrentProfile('displayName', e.target.value)}
                      className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400"
                    />
                  </div>

                  <div className="md:col-span-2">
                    <label className="block text-xs text-stone-500 mb-1">分工简介</label>
                    <input
                      type="text"
                      value={currentProfile.role}
                      onChange={(e) => updateCurrentProfile('role', e.target.value)}
                      className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400"
                    />
                  </div>

                  <div className="md:col-span-6">
                    <label className="block text-xs text-stone-500 mb-1">系统提示词（Persona）</label>
                    <textarea
                      rows={6}
                      value={currentProfile.persona}
                      onChange={(e) => updateCurrentProfile('persona', e.target.value)}
                      placeholder="定义这位成员的性格、称呼、口吻和职责边界..."
                      className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2.5 text-sm leading-relaxed text-stone-800 outline-none focus:border-amber-400 resize-y select-text"
                    />
                  </div>
                </div>
              </section>
            </div>
          )}

          {/* 分区 3：断线替补 */}
          {activeSection === 'failover' && (
            <div className="space-y-5">
              <EscapeHatchCard summary={escapeHatch} onRefresh={onRefresh} />
            </div>
          )}

          {/* 分区 4：个人资料 */}
          {activeSection === 'profile' && (
            <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-4">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-2 text-sm font-semibold text-stone-800">
                  <AvatarBadge
                    avatarUrl={bossProfile.avatarUrl}
                    fallbackText={bossProfile.emoji || '👑'}
                    fallbackClass="bg-stone-700 text-white"
                    sizeClass="w-6 h-6 text-xs"
                    alt={bossProfile.displayName}
                  />
                  <span>我的个人资料（用户档案）</span>
                </div>
                <button
                  type="button"
                  onClick={handleResetBossDraft}
                  className="px-2.5 py-1 rounded-lg text-xs text-stone-500 hover:text-stone-800 bg-stone-100 hover:bg-stone-200/70 flex items-center gap-1 cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>恢复默认</span>
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-6 gap-3">
                <div className="md:col-span-2">
                  <label className="block text-xs text-stone-500 mb-1">我的头像（图片 / Emoji）</label>
                  <div className="flex items-center gap-2">
                    <AvatarBadge
                      avatarUrl={bossProfile.avatarUrl}
                      fallbackText={bossProfile.emoji || '👑'}
                      fallbackClass="bg-stone-700 text-white"
                      sizeClass="w-9 h-9 text-base border border-stone-200"
                      alt={bossProfile.displayName}
                    />
                    <input
                      type="text"
                      value={bossProfile.emoji}
                      onChange={(e) => updateBossProfile('emoji', e.target.value)}
                      className="w-14 rounded-xl border border-stone-200 bg-stone-50 px-2 py-2 text-sm text-center outline-none focus:border-amber-400"
                    />
                    <input
                      ref={bossAvatarInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      onChange={(e) => void handleBossAvatarChange(e)}
                      className="hidden"
                    />
                    <button
                      type="button"
                      disabled={bossAvatarUploading || busy}
                      onClick={() => bossAvatarInputRef.current?.click()}
                      className="px-2.5 py-2 rounded-xl border border-stone-200 bg-stone-50 hover:bg-amber-50 hover:border-amber-300 text-xs text-stone-700 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      <Upload className="w-3.5 h-3.5 text-orange-500" />
                      <span>{bossAvatarUploading ? '上传中...' : '传图'}</span>
                    </button>
                    {bossProfile.avatarUrl && (
                      <button
                        type="button"
                        disabled={bossAvatarUploading || busy}
                        onClick={() => updateBossProfile('avatarUrl', '')}
                        title="清除图片头像"
                        className="p-2 rounded-xl border border-rose-200 bg-white hover:bg-rose-50 text-rose-600 cursor-pointer disabled:opacity-50"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="md:col-span-2">
                  <label className="block text-xs text-stone-500 mb-1">我的昵称</label>
                  <input
                    type="text"
                    value={bossProfile.displayName}
                    onChange={(e) => updateBossProfile('displayName', e.target.value)}
                    className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400"
                  />
                </div>

                <div className="md:col-span-2">
                  <label className="block text-xs text-stone-500 mb-1">头衔 / 身份</label>
                  <input
                    type="text"
                    value={bossProfile.role}
                    onChange={(e) => updateBossProfile('role', e.target.value)}
                    className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400"
                  />
                </div>

                <div className="md:col-span-6">
                  <label className="block text-xs text-stone-500 mb-1">
                    个人简介 / 偏好（可选，填写后会同步给群内 AI 参考）
                  </label>
                  <textarea
                    rows={3}
                    value={bossProfile.persona}
                    onChange={(e) => updateBossProfile('persona', e.target.value)}
                    placeholder="例如：我是前端开发，喜欢简洁直接的沟通风格..."
                    className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2 text-sm leading-relaxed text-stone-800 outline-none focus:border-amber-400 resize-y select-text"
                  />
                </div>
              </div>
            </section>
          )}

          {/* 分区 5：远程与系统 */}
          {activeSection === 'system' && (
            <div className="space-y-5">
              <RemoteAccessCard />

              {/* 默认工作区目录（全局兜底） */}
              <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-semibold text-stone-800">默认工作区目录（全局兜底）</div>
                  {settings?.warroomRoot && workspaceRoot !== settings.warroomRoot && (
                    <button
                      type="button"
                      onClick={() => setWorkspaceRoot(settings.warroomRoot || '')}
                      className="text-xs text-amber-700 hover:underline cursor-pointer"
                    >
                      恢复作战室目录
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={workspaceRoot}
                    onChange={(e) => setWorkspaceRoot(e.target.value)}
                    placeholder="例如 D:\Projects\my-app"
                    className="flex-1 min-w-0 rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm font-mono text-stone-800 outline-none focus:border-amber-400"
                  />
                  <button
                    type="button"
                    disabled={pickingFolder || busy}
                    onClick={() => void handlePickWorkspaceFolder()}
                    title="打开本机文件夹选择弹窗"
                    className="px-3 py-2 rounded-xl border border-stone-200 bg-stone-50 hover:bg-amber-50 hover:border-amber-300 text-xs font-medium text-stone-700 flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-orange-500" />
                    <span>{pickingFolder ? '选择中...' : '选择文件夹'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setFolderBrowserOpen(true)}
                    title="在网页内浏览本机目录"
                    className="px-2.5 py-2 rounded-xl border border-stone-200 bg-white hover:bg-stone-100 text-xs text-stone-600 flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <FolderTree className="w-3.5 h-3.5" />
                    <span>浏览</span>
                  </button>
                </div>
                <p className="text-[11px] text-stone-400">
                  切换目录后，FileProxy（L1/L2）与受控命令（L3）会同步切换根目录并自动收回旧工作区票据。
                </p>
              </section>

              {/* 优雅关机 */}
              <section className="bg-white rounded-2xl border border-rose-200/70 p-5 shadow-xs flex items-center justify-between gap-4">
                <div>
                  <div className="text-sm font-semibold text-stone-800">优雅关闭后端服务</div>
                  <p className="text-xs text-stone-500 mt-0.5">
                    比直接杀 PID 更干净，会依次断开 SSE 连接、释放授权定时器并关闭 SQLite 数据库（侧边栏底部也支持一键关闭）。
                  </p>
                </div>
                <button
                  disabled={busy}
                  onClick={handleShutdown}
                  className="px-3.5 py-2 rounded-xl bg-rose-50 text-rose-600 border border-rose-200 hover:bg-rose-100 text-xs font-semibold flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <Power className="w-3.5 h-3.5" />
                  <span>关闭后端服务</span>
                </button>
              </section>
            </div>
          )}
        </div>
      </div>

      {modalAgent !== undefined && (
        <AddAgentModal
          editingAgent={modalAgent}
          onClose={() => setModalAgent(undefined)}
          onSaved={async (ag) => {
            await onRefresh()
            setNotice({ ok: true, text: `已保存并热生效自定义成员 ${ag.emoji} ${ag.displayName} (@${ag.id})` })
          }}
        />
      )}

      {folderBrowserOpen && (
        <FolderBrowserModal
          initialPath={workspaceRoot.trim()}
          onClose={() => setFolderBrowserOpen(false)}
          onSelect={(selectedPath) => {
            setWorkspaceRoot(selectedPath)
            setFolderBrowserOpen(false)
            setNotice({ ok: true, text: `已选择目录：${selectedPath}，点击右上角「保存设置」后生效。` })
          }}
        />
      )}
    </div>
  )
}
