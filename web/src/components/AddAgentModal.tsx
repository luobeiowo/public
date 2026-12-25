import { useRef, useState } from 'react'
import { X, Plus, Save, Upload, Trash2 } from 'lucide-react'
import { AvatarBadge } from './AvatarBadge'
import { ModelSelectInput } from './ModelSelectInput'
import { uploadAvatarImage } from '../lib/avatar'
import { getAvatarColor } from '../lib/format'
import type { CustomAgentConfig } from '../types/warroom'

interface AddAgentModalProps {
  editingAgent?: CustomAgentConfig | null
  onClose: () => void
  onSaved: (agent: CustomAgentConfig) => Promise<void> | void
}

interface ProviderPreset {
  key: string
  label: string
  type: 'openai-compat' | 'generic-cli'
  baseUrl: string
  model: string
  requireApiKey: boolean
  emoji: string
  suggestedId: string
  suggestedName: string
  suggestedAliases: string
}

const PRESETS: ProviderPreset[] = [
  {
    key: 'qwen',
    label: '通义千问 Qwen',
    type: 'openai-compat',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    requireApiKey: true,
    emoji: '🦉',
    suggestedId: 'qwen',
    suggestedName: '千问',
    suggestedAliases: '千问,qwen',
  },
  {
    key: 'kimi',
    label: 'Kimi (Moonshot)',
    type: 'openai-compat',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k',
    requireApiKey: true,
    emoji: '🌙',
    suggestedId: 'kimi',
    suggestedName: 'Kimi',
    suggestedAliases: '月之暗面,kimi',
  },
  {
    key: 'glm',
    label: '智谱 GLM',
    type: 'openai-compat',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-plus',
    requireApiKey: true,
    emoji: '🔮',
    suggestedId: 'glm',
    suggestedName: '智谱',
    suggestedAliases: '智谱,glm',
  },
  {
    key: 'openrouter',
    label: 'OpenRouter',
    type: 'openai-compat',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'anthropic/claude-3.5-sonnet',
    requireApiKey: true,
    emoji: '🛰️',
    suggestedId: 'openrouter',
    suggestedName: 'OpenRouter',
    suggestedAliases: 'or,claude',
  },
  {
    key: 'ollama',
    label: '本地 Ollama',
    type: 'openai-compat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:14b',
    requireApiKey: false,
    emoji: '🦙',
    suggestedId: 'ollama',
    suggestedName: 'Ollama',
    suggestedAliases: '本地模型,ollama',
  },
  {
    key: 'cli',
    label: '本地 CLI',
    type: 'generic-cli',
    baseUrl: '',
    model: '',
    requireApiKey: false,
    emoji: '🛠️',
    suggestedId: 'custom-cli',
    suggestedName: '本地工具',
    suggestedAliases: 'cli',
  },
]

export function AddAgentModal({ editingAgent, onClose, onSaved }: AddAgentModalProps) {
  const isEdit = Boolean(editingAgent)
  const [id, setId] = useState(editingAgent?.id ?? '')
  const [type, setType] = useState<'openai-compat' | 'generic-cli'>(editingAgent?.type ?? 'openai-compat')
  const [displayName, setDisplayName] = useState(editingAgent?.displayName ?? '')
  const [emoji, setEmoji] = useState(editingAgent?.emoji ?? '🧩')
  const [avatarUrl, setAvatarUrl] = useState(editingAgent?.avatarUrl ?? '')
  const [avatarUploading, setAvatarUploading] = useState(false)
  const avatarFileRef = useRef<HTMLInputElement | null>(null)
  const [role, setRole] = useState(editingAgent?.role ?? '自定义协作顾问')
  const [aliasesText, setAliasesText] = useState((editingAgent?.aliases ?? []).join(', '))
  const [persona, setPersona] = useState(
    editingAgent?.persona ??
      '你是「人机工作室」新加入的协作成员，称呼用户为「老大」，说话自然务实，按 <room_meta> 协议规范回复。'
  )
  const [baseUrl, setBaseUrl] = useState(editingAgent?.baseUrl ?? 'https://api.openai.com/v1')
  const [model, setModel] = useState(editingAgent?.model ?? 'gpt-4.1-mini')
  const [requireApiKey, setRequireApiKey] = useState(editingAgent?.requireApiKey !== false)
  const [apiKey, setApiKey] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [command, setCommand] = useState(editingAgent?.command ?? '')
  const [argsText, setArgsText] = useState((editingAgent?.argsTemplate ?? []).join(' '))
  const [autoJoinAutonomous, setAutoJoinAutonomous] = useState(editingAgent?.autoJoinAutonomous ?? false)
  const [maxGrantLevel, setMaxGrantLevel] = useState<'L0' | 'L1' | 'L2' | 'L3'>(
    editingAgent?.maxGrantLevel ?? 'L1'
  )
  const [autoReadInWorkMode, setAutoReadInWorkMode] = useState(
    editingAgent?.autoReadInWorkMode ?? false
  )
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  function applyPreset(preset: ProviderPreset) {
    setType(preset.type)
    if (!isEdit && !id.trim()) setId(preset.suggestedId)
    if (!displayName.trim()) setDisplayName(preset.suggestedName)
    setEmoji(preset.emoji)
    if (!aliasesText.trim()) setAliasesText(preset.suggestedAliases)
    if (preset.type === 'openai-compat') {
      setBaseUrl(preset.baseUrl)
      setModel(preset.model)
      setRequireApiKey(preset.requireApiKey)
    }
  }

  async function handleAvatarUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setAvatarUploading(true)
    setErrorText(null)
    try {
      const uploadedUrl = await uploadAvatarImage(file, id.trim() || 'custom')
      setAvatarUrl(uploadedUrl)
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err))
    } finally {
      setAvatarUploading(false)
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setErrorText(null)
    const cleanId = id.trim().toLowerCase()
    if (!/^[a-z][a-z0-9_-]{1,23}$/.test(cleanId)) {
      setErrorText('成员 ID 需为 2~24 位小写字母、数字、下划线或短横线（字母开头）')
      return
    }
    if (type === 'openai-compat' && (!baseUrl.trim() || !model.trim())) {
      setErrorText('OpenAI 兼容接口需要填写 Base URL 与模型名称')
      return
    }
    if (type === 'generic-cli' && !command.trim()) {
      setErrorText('本地 CLI 模式需要填写可执行命令（如 python / node / 工具路径）')
      return
    }

    setBusy(true)
    try {
      const payload: Record<string, unknown> = {
        id: cleanId,
        type,
        displayName: displayName.trim() || cleanId,
        emoji: emoji.trim() || '🧩',
        avatarUrl,
        role: role.trim() || '自定义协作顾问',
        persona: persona.trim(),
        aliases: aliasesText
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        autoJoinAutonomous,
        maxGrantLevel,
        autoReadInWorkMode,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        requireApiKey,
        command: command.trim(),
        argsTemplate: argsText.trim() ? argsText.trim().split(/\s+/) : [],
      }
      if (clearApiKey) payload.clearApiKey = true
      else if (apiKey.trim()) payload.apiKey = apiKey.trim()

      const endpoint = isEdit
        ? `/api/agents/custom/${encodeURIComponent(cleanId)}`
        : '/api/agents/custom'
      const res = await fetch(endpoint, {
        method: isEdit ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = (await res.json()) as { ok?: boolean; error?: string; agent?: CustomAgentConfig }
      if (!res.ok || !data.ok || !data.agent) {
        throw new Error(data.error || `HTTP ${res.status}`)
      }
      await onSaved(data.agent)
      onClose()
    } catch (err) {
      setErrorText(String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-stone-900/35 backdrop-blur-[1px] flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl border border-stone-200 shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
        <header className="px-5 py-3.5 border-b border-stone-200/80 flex items-center justify-between bg-[#fafaf9]">
          <div>
            <h3 className="text-sm font-semibold text-stone-800">
              {isEdit ? `编辑自定义成员 @${editingAgent?.id}` : '添加新协作 Agent（热插拔上线）'}
            </h3>
            <p className="text-[11px] text-stone-500 mt-0.5">
              支持 OpenAI 兼容接口（Qwen / Kimi / GLM / OpenRouter / 本地 Ollama）与受控本地 CLI
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-lg hover:bg-stone-200/70 flex items-center justify-center text-stone-500 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex-1 overflow-y-auto p-5 space-y-4">
          {!isEdit && (
            <div>
              <div className="text-xs font-medium text-stone-500 mb-1.5">快速填充常用预设：</div>
              <div className="flex flex-wrap gap-1.5">
                {PRESETS.map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    onClick={() => applyPreset(p)}
                    className="px-2.5 py-1 rounded-full text-xs bg-stone-100 hover:bg-amber-50 hover:text-amber-800 border border-stone-200/80 text-stone-700 cursor-pointer transition"
                  >
                    {p.emoji} {p.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {errorText && (
            <div className="px-3 py-2 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700">
              {errorText}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs text-stone-500 mb-1">成员 ID（用于 @点名）</label>
              <input
                type="text"
                value={id}
                disabled={isEdit}
                onChange={(e) => setId(e.target.value)}
                placeholder="例如 qwen"
                className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-sm font-mono outline-none focus:border-amber-400 disabled:bg-stone-100"
              />
            </div>
            <div>
              <label className="block text-xs text-stone-500 mb-1">显示名称</label>
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="例如 千问审校"
                className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-sm outline-none focus:border-amber-400"
              />
            </div>
            <div>
              <label className="block text-xs text-stone-500 mb-1">头像（图片 / Emoji）</label>
              <div className="flex items-center gap-1.5">
                <AvatarBadge
                  avatarUrl={avatarUrl}
                  fallbackText={emoji.trim() || '🧩'}
                  fallbackClass={getAvatarColor(id.trim() || 'custom')}
                  sizeClass="w-8 h-8 text-sm border border-stone-200"
                  alt={displayName || id}
                />
                <input
                  type="text"
                  value={emoji}
                  onChange={(e) => setEmoji(e.target.value)}
                  placeholder="🦉"
                  className="w-12 rounded-xl border border-stone-200 px-2 py-1.5 text-sm text-center outline-none focus:border-amber-400"
                />
                <input
                  ref={avatarFileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  onChange={(e) => void handleAvatarUpload(e)}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={avatarUploading || busy}
                  onClick={() => avatarFileRef.current?.click()}
                  title="上传图片头像"
                  className="px-2 py-1.5 rounded-xl border border-stone-200 bg-stone-50 hover:bg-amber-50 text-xs text-stone-700 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5 text-orange-500" />
                  <span>{avatarUploading ? '...' : '传图'}</span>
                </button>
                {avatarUrl && (
                  <button
                    type="button"
                    onClick={() => setAvatarUrl('')}
                    title="清除图片头像"
                    className="p-1.5 rounded-xl border border-rose-200 text-rose-600 hover:bg-rose-50 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-stone-500 mb-1">插件通道类型（Driver）</label>
              <select
                value={type}
                disabled={isEdit}
                onChange={(e) => setType(e.target.value as 'openai-compat' | 'generic-cli')}
                className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-sm bg-white outline-none focus:border-amber-400 disabled:bg-stone-100"
              >
                <option value="openai-compat">OpenAI 兼容 API（openai-compat）</option>
                <option value="generic-cli">受控本地 CLI（generic-cli）</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-stone-500 mb-1">@ 别名（逗号分隔，可选）</label>
              <input
                type="text"
                value={aliasesText}
                onChange={(e) => setAliasesText(e.target.value)}
                placeholder="例如 千问, qwen"
                className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-sm outline-none focus:border-amber-400"
              />
            </div>
          </div>

          {type === 'openai-compat' ? (
            <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200/80 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-stone-500 mb-1">Base URL</label>
                  <input
                    type="text"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://api.openai.com/v1"
                    className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400"
                  />
                </div>
                <div>
                  <label className="block text-xs text-stone-500 mb-1">模型型号</label>
                  <ModelSelectInput
                    value={model}
                    onChange={setModel}
                    placeholder="输入模型型号"
                    fetchConfig={{
                      provider: 'openai-compat',
                      baseUrl: baseUrl.trim() || undefined,
                      apiKey: apiKey.trim() || undefined,
                      agentId: editingAgent?.id,
                      requireApiKey,
                    }}
                    canFetch={Boolean(
                      baseUrl.trim() &&
                        (apiKey.trim() ||
                          (editingAgent?.hasApiKey && !clearApiKey) ||
                          (!requireApiKey && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\b/i.test(baseUrl.trim())))
                    )}
                    disabledFetchHint="请先填写接口地址和 API Key（本地服务可免 Key）"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs text-stone-500 mb-1">
                  API Key（仅保存在本机 secrets.local.json，绝不泄露给其他成员）
                </label>
                <input
                  type="password"
                  value={apiKey}
                  disabled={!requireApiKey || clearApiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={
                    !requireApiKey
                      ? '当前设置为本地免 Key 模式（如 Ollama）'
                      : editingAgent?.hasApiKey
                        ? '留空保留原 Key，输入则替换'
                        : '输入 API Key'
                  }
                  className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400 disabled:opacity-50"
                />
                <div className="flex flex-wrap items-center gap-4 mt-2 text-[11px] text-stone-500">
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={!requireApiKey}
                      onChange={(e) => setRequireApiKey(!e.target.checked)}
                      className="accent-orange-500"
                    />
                    <span>本地免 Key（Ollama / vLLM）</span>
                  </label>
                  {editingAgent?.hasApiKey && (
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={clearApiKey}
                        onChange={(e) => setClearApiKey(e.target.checked)}
                        className="accent-rose-500"
                      />
                      <span>清空已保存 Key</span>
                    </label>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200/80 space-y-3">
              <div>
                <label className="block text-xs text-stone-500 mb-1">可执行命令（在独立空沙箱与白名单环境下运行）</label>
                <input
                  type="text"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="例如 python 或 node"
                  className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400"
                />
              </div>
              <div>
                <label className="block text-xs text-stone-500 mb-1">启动参数（空格分隔，默认通过 stdin 传入提示词）</label>
                <input
                  type="text"
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder="例如 scripts/my-agent.py"
                  className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400"
                />
              </div>
            </div>
          )}

          <div>
            <label className="block text-xs text-stone-500 mb-1">岗位分工</label>
            <input
              type="text"
              value={role}
              onChange={(e) => setRole(e.target.value)}
              className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-sm outline-none focus:border-amber-400"
            />
          </div>

          <div>
            <label className="block text-xs text-stone-500 mb-1">系统人设（Persona）</label>
            <textarea
              rows={3}
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
              className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs leading-relaxed outline-none focus:border-amber-400"
            />
          </div>

          <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200/80 space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
              <div>
                <label className="block text-xs text-stone-500 mb-1">权限天花板（maxGrantLevel）</label>
                <select
                  value={maxGrantLevel}
                  onChange={(e) => setMaxGrantLevel(e.target.value as 'L0' | 'L1' | 'L2' | 'L3')}
                  className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs outline-none focus:border-amber-400"
                >
                  <option value="L0">L0 · 仅纯文本提案（最严格）</option>
                  <option value="L1">L1 · 受控只读代码审查（推荐）</option>
                  <option value="L2">L2 · 受控读写 + 写前快照</option>
                  <option value="L3">L3 · 本地命令（需人类审批）</option>
                </select>
              </div>
              <label className="flex items-start gap-2 text-xs text-stone-600 cursor-pointer pt-3 sm:pt-4">
                <input
                  type="checkbox"
                  checked={autoReadInWorkMode}
                  onChange={(e) => setAutoReadInWorkMode(e.target.checked)}
                  className="accent-orange-500 mt-0.5"
                />
                <span>
                  工作/互审模式自动只读（L1）
                  <span className="block text-[11px] text-stone-400">
                    默认关闭；开启后第三方模型在审查模式下可自动只读非敏感源码
                  </span>
                </span>
              </label>
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs text-stone-600 cursor-pointer">
            <input
              type="checkbox"
              checked={autoJoinAutonomous}
              onChange={(e) => setAutoJoinAutonomous(e.target.checked)}
              className="accent-orange-500"
            />
            <span>参与主群「自由接龙」（关闭则为顾问模式：仅在被 @ 点名或私聊时才出场，省 Token 防刷屏）</span>
          </label>

          <div className="pt-2 border-t border-stone-100 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-xl border border-stone-200 text-xs text-stone-600 hover:bg-stone-100 cursor-pointer"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-4 py-2 rounded-xl bg-stone-900 hover:bg-stone-800 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {isEdit ? <Save className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              <span>{busy ? '正在保存...' : isEdit ? '保存并热更新' : '保存并立即上线'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
