import { useEffect, useRef, useState } from 'react'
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
  onRefresh: () => Promise<void>
}

const AGENT_IDS = ['hakimi', 'dafeiyu', 'codex', 'gemini'] as const
type EditableAgentId = (typeof AGENT_IDS)[number]

const AGENT_EFFECT_HINT: Record<EditableAgentId, string> = {
  dafeiyu: '名字、分工、提示词、模型与已注册状态下的 Key 均支持保存后即时生效。',
  codex: '名字、分工与提示词均支持保存后即时生效（本地 CLI 仍保留场景规则与 <room_meta> 协议约束）。',
  hakimi: '名字与分工即时生效；提示词已随下发载荷附带 persona 字段（取决于 MCP 值守脚本是否读取）。',
  gemini: '此处配置仅用于保留的 Gemini API / 快速分身通道。',
}

export function SettingsPanel({ settings, roster, escapeHatch, onRefresh }: SettingsPanelProps) {
  const initializedRef = useRef(false)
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

  const [proxyUrl, setProxyUrl] = useState('http://127.0.0.1:7890')
  const [workspaceRoot, setWorkspaceRoot] = useState('')
  const [pickingFolder, setPickingFolder] = useState(false)
  const [folderBrowserOpen, setFolderBrowserOpen] = useState(false)
  const [showKeys, setShowKeys] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [modalAgent, setModalAgent] = useState<CustomAgentConfig | null | undefined>(undefined)
  const [avatarUploading, setAvatarUploading] = useState(false)
  const [bossAvatarUploading, setBossAvatarUploading] = useState(false)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)
  const bossAvatarInputRef = useRef<HTMLInputElement | null>(null)

  function hydrateFromSettings(s?: PublicSettings) {
    if (!s) return
    if (s.agentProfiles) {
      setProfiles(structuredClone(s.agentProfiles))
    }
    setDeepseekModel(s.dafeiyu?.model || 'deepseek-chat')
    setOpenaiBaseUrl(s.codex?.baseUrl || 'https://api.openai.com/v1')
    setOpenaiModel(s.codex?.model || 'gpt-4.1-mini')
    setGeminiModel(s.gemini?.model || 'gemini-4-hydrogen')
    setGeminiSearchGrounding(s.gemini?.searchGrounding !== false)
    setProxyUrl(s.proxyUrl || 'http://127.0.0.1:7890')
    setWorkspaceRoot(s.workspaceRoot || s.warroomRoot || '')
  }

  // 只在首次拿到 settings 时填入，避免 3 秒轮询冲掉正在编辑的文字
  useEffect(() => {
    if (settings && !initializedRef.current) {
      initializedRef.current = true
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
    setBossAvatarUploading(true)
    setNotice(null)
    try {
      const url = await uploadAvatarImage(file, 'boss')
      updateBossProfile('avatarUrl', url)
      setNotice({ ok: true, text: '个人头像已上传，点击右上角「保存全部设置」后生效。' })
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
    setNotice({ ok: true, text: '已将个人资料恢复为默认值，点击「保存全部设置」后生效。' })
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
    setAvatarUploading(true)
    setNotice(null)
    try {
      const url = await uploadAvatarImage(file, selectedAgent)
      updateCurrentProfile('avatarUrl', url)
      setNotice({ ok: true, text: '头像图片已上传，点击右上角「保存全部设置」后生效。' })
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
      text: `已将 ${selectedAgent} 的表单恢复为默认值，点击「保存全部设置」后正式生效。`,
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
    setBusy(true)
    setNotice(null)
    try {
      const payload: Record<string, unknown> = {
        deepseekModel: deepseekModel.trim(),
        openaiBaseUrl: openaiBaseUrl.trim(),
        openaiModel: openaiModel.trim(),
        geminiModel: geminiModel.trim(),
        geminiSearchGrounding,
        proxyUrl: proxyUrl.trim(),
        workspaceRoot: workspaceRoot.trim(),
        agentProfiles: profiles,
      }

      // 留空的 API Key 不传，防止 saveSecrets 把已存的 Key 误删
      if (clearDeepseekKey) payload.deepseekApiKey = ''
      else if (deepseekApiKey.trim()) payload.deepseekApiKey = deepseekApiKey.trim()

      if (clearOpenaiKey) payload.openaiApiKey = ''
      else if (openaiApiKey.trim()) payload.openaiApiKey = openaiApiKey.trim()

      if (clearGeminiKey) payload.geminiApiKey = ''
      else if (geminiApiKey.trim()) payload.geminiApiKey = geminiApiKey.trim()

      const data = await apiPost<{ settings?: PublicSettings }>('/api/settings', payload)

      hydrateFromSettings(data.settings)
      setDeepseekApiKey('')
      setOpenaiApiKey('')
      setGeminiApiKey('')
      setClearDeepseekKey(false)
      setClearOpenaiKey(false)
      setClearGeminiKey(false)
      setNotice({ ok: true, text: '设置与成员人设已保存！名字/分工已同步，提示词变更必要时重启 18960 生效。' })
      await onRefresh()
    } catch (err) {
      setNotice({ ok: false, text: `保存失败：${String(err)}` })
    } finally {
      setBusy(false)
    }
  }

  async function handleToggleCustomAgent(ag: CustomAgentConfig) {
    setBusy(true)
    setNotice(null)
    try {
      const res = await fetch(`/api/agents/custom/${encodeURIComponent(ag.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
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
    setBusy(true)
    setNotice(null)
    try {
      const data = await apiPost<{ ok: boolean; latencyMs: number; health?: { error?: string; model?: string } }>(
        `/api/agents/custom/${encodeURIComponent(ag.id)}/test`,
        {}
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
    setBusy(true)
    setNotice(null)
    try {
      const res = await fetch(`/api/agents/custom/${encodeURIComponent(ag.id)}`, { method: 'DELETE' })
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
    setPickingFolder(true)
    setNotice(null)
    try {
      const res = await apiPost<{ ok: boolean; cancelled?: boolean; path?: string }>(
        '/api/workspace/pick',
        { initialPath: workspaceRoot.trim() }
      )
      if (!res.cancelled && res.path) {
        setWorkspaceRoot(res.path)
        setNotice({ ok: true, text: `已选择目录：${res.path}，点击右上角「保存全部设置」后生效。` })
      }
    } catch {
      // 非本机浏览器或不支持系统弹窗时，无缝降级到网页目录浏览器
      setFolderBrowserOpen(true)
    } finally {
      setPickingFolder(false)
    }
  }

  async function handleShutdown() {
    if (!window.confirm('确认关闭本机 18960 后端服务？关闭后页面将断开连接，需要重新在终端启动。')) return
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

  return (
    <div className="flex-1 bg-[#f7f7f6] flex flex-col min-w-0 overflow-hidden">
      {/* 顶栏 */}
      <header className="min-h-14 py-2 px-4 md:px-6 border-b border-stone-200/70 bg-white/80 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5">
          <Settings className="w-5 h-5 text-orange-500" />
          <h2 className="text-sm font-semibold text-stone-800">设置与成员人设</h2>
          <span className="hidden sm:inline text-xs text-stone-400">修改显示名、提示词、模型与代理</span>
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
            <span>{busy ? '保存中...' : '保存全部设置'}</span>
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

        {/* 0. 我的个人资料（用户档案） */}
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
                rows={2}
                value={bossProfile.persona}
                onChange={(e) => updateBossProfile('persona', e.target.value)}
                placeholder="例如：我是前端开发，喜欢简洁直接的沟通风格..."
                className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2 text-sm leading-relaxed text-stone-800 outline-none focus:border-amber-400 resize-y select-text"
              />
            </div>
          </div>
        </section>

        {/* 0.5. 统一团队名册（Unified Roster） */}
        <RosterManagerSection initialRoster={roster} onRefresh={onRefresh} />

        {/* 0.6. 防掉线逃生舱 */}
        <EscapeHatchCard summary={escapeHatch} onRefresh={onRefresh} />

        {/* 1. 成员名字与提示词编辑器 */}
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

          {/* 成员切换标签 */}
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
              <label className="block text-xs text-stone-500 mb-1">
                系统提示词（Persona）
              </label>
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

        {/* 2. 模型、API Key 与代理 */}
        <RemoteAccessCard />

        {/* 2. 模型、API Key 与代理 */}
        <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-stone-800">
              <Cpu className="w-4 h-4 text-orange-500" />
              <span>模型、API Key 与本地代理</span>
            </div>
            <button
              type="button"
              onClick={() => setShowKeys(!showKeys)}
              className="px-2.5 py-1 rounded-lg text-xs text-stone-500 hover:bg-stone-100 flex items-center gap-1 cursor-pointer"
            >
              {showKeys ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
              <span>{showKeys ? '隐藏密钥' : '显示输入'}</span>
            </button>
          </div>

          <div className="text-[11px] text-stone-500">
            API Key 留空保存时默认保留原密钥，不会覆盖；只有勾选「清空」才会移除已存密钥。
          </div>

          {/* 工作区根目录 & 代理 */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs text-stone-500 mb-1">本地代理地址（proxyUrl）</label>
              <input
                type="text"
                value={proxyUrl}
                onChange={(e) => setProxyUrl(e.target.value)}
                placeholder="http://127.0.0.1:7890"
                className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm font-mono text-stone-800 outline-none focus:border-amber-400"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs text-stone-500">当前目标工作区目录（动态跨项目边界）</label>
                {settings?.warroomRoot && workspaceRoot !== settings.warroomRoot && (
                  <button
                    type="button"
                    onClick={() => setWorkspaceRoot(settings.warroomRoot || '')}
                    className="text-[11px] text-amber-700 hover:underline cursor-pointer"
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
              <p className="text-[11px] text-stone-400 mt-1">
                切换目录后，FileProxy（L1/L2）与受控命令（L3）会同步切换根目录并自动收回旧工作区票据。
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-stone-100">
            {/* DeepSeek */}
            <div className="p-4 rounded-xl bg-stone-50/80 border border-stone-200/70 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-stone-800">DeepSeek（大肥鱼）</span>
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                    settings?.dafeiyu?.fastEnabled
                      ? 'bg-emerald-100 text-emerald-700'
                      : 'bg-stone-200 text-stone-500'
                  }`}
                >
                  {settings?.dafeiyu?.fastEnabled ? '已配 Key' : '未配 Key'}
                </span>
              </div>
              <input
                type="text"
                value={deepseekModel}
                onChange={(e) => setDeepseekModel(e.target.value)}
                placeholder="deepseek-chat"
                className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400"
              />
              <input
                type={showKeys ? 'text' : 'password'}
                value={deepseekApiKey}
                disabled={clearDeepseekKey}
                onChange={(e) => setDeepseekApiKey(e.target.value)}
                placeholder={settings?.dafeiyu?.fastEnabled ? '留空保留原 Key，输入则替换' : '输入 DeepSeek API Key'}
                className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400 disabled:opacity-40"
              />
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

            {/* OpenAI 兼容 */}
            <div className="p-4 rounded-xl bg-stone-50/80 border border-stone-200/70 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-stone-800">OpenAI 兼容（Codex API 分支）</span>
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded-full ${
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
                className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400"
              />
              <input
                type="text"
                value={openaiModel}
                onChange={(e) => setOpenaiModel(e.target.value)}
                placeholder="gpt-4.1-mini"
                className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400"
              />
              <input
                type={showKeys ? 'text' : 'password'}
                value={openaiApiKey}
                disabled={clearOpenaiKey}
                onChange={(e) => setOpenaiApiKey(e.target.value)}
                placeholder={settings?.codex?.fastEnabled ? '留空保留原 Key，输入则替换' : '输入 OpenAI 兼容 API Key'}
                className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400 disabled:opacity-40"
              />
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

            {/* Gemini */}
            <div className="p-4 rounded-xl bg-stone-50/80 border border-stone-200/70 space-y-2.5 md:col-span-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-stone-800">Gemini（保留配置项）</span>
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                    settings?.gemini?.fastEnabled
                      ? 'bg-emerald-100 text-emerald-700'
                      : 'bg-stone-200 text-stone-500'
                  }`}
                >
                  {settings?.gemini?.fastEnabled ? '已配 Key' : '未配 Key'}
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                <input
                  type="text"
                  value={geminiModel}
                  onChange={(e) => setGeminiModel(e.target.value)}
                  placeholder="gemini-4-hydrogen"
                  className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400"
                />
                <input
                  type={showKeys ? 'text' : 'password'}
                  value={geminiApiKey}
                  disabled={clearGeminiKey}
                  onChange={(e) => setGeminiApiKey(e.target.value)}
                  placeholder={settings?.gemini?.fastEnabled ? '留空保留原 Key，输入则替换' : '输入 Gemini API Key'}
                  className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400 disabled:opacity-40"
                />
              </div>
              <div className="flex flex-wrap items-center gap-4 text-[11px] text-stone-500">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={geminiSearchGrounding}
                    onChange={(e) => setGeminiSearchGrounding(e.target.checked)}
                    className="accent-orange-500"
                  />
                  <span>允许联网搜索（Search Grounding）</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={clearGeminiKey}
                    onChange={(e) => setClearGeminiKey(e.target.checked)}
                    className="accent-rose-500"
                  />
                  <span>清空已保存的 Gemini Key</span>
                </label>
              </div>
            </div>
          </div>
        </section>

        {/* 3. 动态扩展 Agent（自定义插件） */}
        <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold text-stone-800">动态扩展 Agent（自定义插件）</div>
              <p className="text-xs text-stone-500 mt-0.5">
                基于 AdapterRegistry 插件工厂，支持零代码热插拔 OpenAI 兼容模型与受控本地 CLI。
              </p>
            </div>
            <button
              type="button"
              onClick={() => setModalAgent(null)}
              className="px-3 py-1.5 rounded-xl bg-stone-900 hover:bg-stone-800 text-white text-xs font-medium flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>添加 Agent</span>
            </button>
          </div>

          {(settings?.customAgents ?? []).length === 0 ? (
            <div className="text-xs text-stone-400 py-3 px-4 rounded-xl bg-stone-50 border border-dashed border-stone-200">
              暂无自定义成员。点击右上角「添加 Agent」即可快速接入通义千问、Kimi、GLM、OpenRouter、本地 Ollama 等。
            </div>
          ) : (
            <div className="space-y-2.5">
              {(settings?.customAgents ?? []).map((ag) => (
                <div
                  key={ag.id}
                  className="p-3.5 rounded-xl bg-stone-50 border border-stone-200/80 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <AvatarBadge
                        avatarUrl={ag.avatarUrl}
                        fallbackText={ag.emoji}
                        fallbackClass={getAvatarColor(ag.id)}
                        sizeClass="w-6 h-6 text-xs"
                        alt={ag.displayName}
                      />
                      <span className="font-semibold text-stone-800">
                        {ag.displayName} (@{ag.id})
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] ${
                          ag.enabled ? 'bg-emerald-100 text-emerald-700' : 'bg-stone-200 text-stone-500'
                        }`}
                      >
                        {ag.enabled ? '已启用' : '已停用'}
                      </span>
                      <span className="px-2 py-0.5 rounded-full text-[11px] bg-stone-200/70 text-stone-600 font-mono">
                        {ag.type}
                      </span>
                      <span className="px-2 py-0.5 rounded-full text-[11px] bg-amber-50 text-amber-700 border border-amber-200/70">
                        {ag.autoJoinAutonomous ? '常驻接龙' : '顾问模式'}
                      </span>
                      <span className="px-2 py-0.5 rounded-full text-[11px] bg-stone-100 text-stone-700 border border-stone-200 font-mono">
                        上限 {ag.maxGrantLevel || 'L1'}
                      </span>
                      {ag.autoReadInWorkMode && (
                        <span className="px-2 py-0.5 rounded-full text-[11px] bg-blue-50 text-blue-700 border border-blue-200/70">
                          工作自动只读
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-stone-500 font-mono truncate">
                      {ag.type === 'openai-compat'
                        ? `${ag.model} · ${ag.baseUrl} · ${
                            ag.requireApiKey === false ? '免 Key' : ag.hasApiKey ? '已配 Key' : '未配 Key'
                          }`
                        : `${ag.command} ${(ag.argsTemplate ?? []).join(' ')}`}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleToggleCustomAgent(ag)}
                      className="px-2.5 py-1 rounded-lg border border-stone-200 bg-white text-xs text-stone-700 hover:bg-stone-100 cursor-pointer"
                    >
                      {ag.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      disabled={busy || !ag.enabled}
                      onClick={() => void handleTestCustomAgent(ag)}
                      title="健康检查"
                      className="px-2.5 py-1 rounded-lg border border-stone-200 bg-white text-xs text-stone-700 hover:bg-stone-100 flex items-center gap-1 cursor-pointer disabled:opacity-40"
                    >
                      <Activity className="w-3 h-3" />
                      <span>测活</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setModalAgent(ag)}
                      title="编辑"
                      className="p-1.5 rounded-lg border border-stone-200 bg-white text-stone-600 hover:bg-stone-100 cursor-pointer"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDeleteCustomAgent(ag)}
                      title="移除"
                      className="p-1.5 rounded-lg border border-rose-200 bg-white text-rose-600 hover:bg-rose-50 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 4. 优雅关机 */}
        <section className="bg-white rounded-2xl border border-rose-200/70 p-5 shadow-xs flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-semibold text-stone-800">优雅关闭后端服务</div>
            <p className="text-xs text-stone-500 mt-0.5">
              比直接杀 PID 更干净，会依次断开 SSE 连接、释放授权定时器并关闭 SQLite 数据库。
            </p>
          </div>
          <button
            disabled={busy}
            onClick={handleShutdown}
            className="px-3.5 py-2 rounded-xl bg-rose-50 text-rose-600 border border-rose-200 hover:bg-rose-100 text-xs font-semibold flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
          >
            <Power className="w-3.5 h-3.5" />
            <span>关闭 18960 服务</span>
          </button>
        </section>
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
            setNotice({ ok: true, text: `已选择目录：${selectedPath}，点击右上角「保存全部设置」后生效。` })
          }}
        />
      )}
    </div>
  )
}