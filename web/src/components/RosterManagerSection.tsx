import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Users,
  Plus,
  RefreshCw,
  Pencil,
  Trash2,
  X,
  Save,
  Upload,
  Sparkles,
  ShieldAlert,
} from 'lucide-react'
import { apiDelete, apiGet, apiPatch, apiPost } from '../lib/api'
import { useAutoClearNotice } from '../hooks/useAutoClearNotice'
import { uploadAvatarImage } from '../lib/avatar'
import { getAvatarColor } from '../lib/format'
import { AvatarBadge } from './AvatarBadge'
import { ModelSelectInput } from './ModelSelectInput'
import type { GrantLevel, RosterDriver, RosterMember } from '../types/warroom'

interface RosterManagerSectionProps {
  initialRoster?: RosterMember[]
  onRefresh: () => Promise<void>
}

interface RosterApiResponse {
  ok: boolean
  roster: RosterMember[]
  drivers?: RosterDriver[]
}

const AGENT_ID_RE = /^[a-z][a-z0-9_-]{1,23}$/
const RESERVED_IDS = new Set(['all', 'boss'])
const SHELL_META_RE = /[;&|`$\r\n]/

const DRIVER_OPTIONS: Array<{ value: RosterDriver; label: string }> = [
  { value: 'antigravity', label: 'Antigravity（Pull / MCP 协同）' },
  { value: 'codex', label: 'Codex CLI（Push 沙箱）' },
  { value: 'deepseek', label: 'DeepSeek API（Push 直连）' },
  { value: 'demo', label: '离线演示（demo · 锁定 L0）' },
  { value: 'openai-compat', label: 'OpenAI 兼容接口（openai-compat）' },
  { value: 'generic-cli', label: '受控本地 CLI（generic-cli）' },
  { value: 'failover', label: '故障转移组合（failover）' },
]

const GRANT_LEVEL_OPTIONS: Array<{ value: GrantLevel; label: string }> = [
  { value: 'L0', label: 'L0 · 仅纯文本提案' },
  { value: 'L1', label: 'L1 · 受控只读审查' },
  { value: 'L2', label: 'L2 · 受控读写与快照' },
  { value: 'L3', label: 'L3 · 本地命令（需人工审批）' },
]

const GRANT_BADGE_CLASS: Record<GrantLevel, string> = {
  L0: 'bg-stone-100 text-stone-600 border-stone-200',
  L1: 'bg-sky-50 text-sky-700 border-sky-200',
  L2: 'bg-amber-50 text-amber-800 border-amber-200',
  L3: 'bg-rose-50 text-rose-700 border-rose-200',
}

const NEUTRAL_TEMPLATES: Array<Omit<RosterMember, 'hasApiKey'>> = [
  {
    id: 'planner',
    displayName: 'Planner',
    emoji: '🧭',
    role: 'Architecture & task breakdown',
    persona:
      'You are a pragmatic software architect. Break down complex tasks into concise milestones, surface interface boundaries, and call out risks early.',
    aliases: ['architect', 'plan'],
    driver: 'openai-compat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'gpt-4o-mini',
    maxGrantLevel: 'L1',
    enabled: true,
    autoJoinAutonomous: true,
    avatarUrl: '',
  },
  {
    id: 'coder',
    displayName: 'Coder',
    emoji: '🛠️',
    role: 'Implementation & unit tests',
    persona:
      'You are a focused systems engineer. Propose minimal, verifiable patches with concrete test coverage and zero hand-waving.',
    aliases: ['dev', 'eng'],
    driver: 'codex',
    model: 'gpt-6-luna',
    maxGrantLevel: 'L2',
    enabled: true,
    autoJoinAutonomous: true,
    avatarUrl: '',
  },
  {
    id: 'reviewer',
    displayName: 'Reviewer',
    emoji: '🔍',
    role: 'Code review & security audit',
    persona:
      'You are a strict code reviewer. Verify edge cases, permission boundaries, concurrency safety, and test evidence before approving.',
    aliases: ['audit', 'qa'],
    driver: 'deepseek',
    model: 'deepseek-chat',
    maxGrantLevel: 'L1',
    enabled: true,
    autoJoinAutonomous: true,
    avatarUrl: '',
  },
]

function validateNewId(rawId: string, existingIds: Set<string>): string | null {
  const clean = rawId.trim().toLowerCase()
  if (!clean) return null
  if (RESERVED_IDS.has(clean)) {
    return '保留字 all / boss 不可作为成员 ID'
  }
  if (!AGENT_ID_RE.test(clean)) {
    return '需为 2~24 位小写字母、数字、下划线或短横线，且以小写字母开头'
  }
  if (existingIds.has(clean)) {
    return `成员 ID @${clean} 已存在`
  }
  return null
}

interface RosterMemberModalProps {
  editingMember: RosterMember | null
  existingIds: Set<string>
  availableDrivers: RosterDriver[]
  onClose: () => void
  onSaved: (member: RosterMember, isCreate: boolean) => Promise<void>
}

function RosterMemberModal({
  editingMember,
  existingIds,
  availableDrivers,
  onClose,
  onSaved,
}: RosterMemberModalProps) {
  const isEdit = Boolean(editingMember)
  const [id, setId] = useState(editingMember?.id ?? '')
  const [displayName, setDisplayName] = useState(editingMember?.displayName ?? '')
  const [emoji, setEmoji] = useState(editingMember?.emoji ?? '🧩')
  const [avatarUrl, setAvatarUrl] = useState(editingMember?.avatarUrl ?? '')
  const [avatarUploading, setAvatarUploading] = useState(false)
  const avatarFileRef = useRef<HTMLInputElement | null>(null)
  const [role, setRole] = useState(editingMember?.role ?? '')
  const [persona, setPersona] = useState(editingMember?.persona ?? '')
  const [aliasesText, setAliasesText] = useState((editingMember?.aliases ?? []).join(', '))
  const [driver, setDriver] = useState<RosterDriver>(editingMember?.driver ?? 'openai-compat')
  const [model, setModel] = useState(editingMember?.model ?? '')
  const [baseUrl, setBaseUrl] = useState(editingMember?.baseUrl ?? 'http://127.0.0.1:11434/v1')
  const [command, setCommand] = useState(editingMember?.command ?? '')
  const [argsText, setArgsText] = useState((editingMember?.args ?? []).join(' '))
  const [maxGrantLevel, setMaxGrantLevel] = useState<GrantLevel>(editingMember?.maxGrantLevel ?? 'L1')
  const [autoJoinAutonomous, setAutoJoinAutonomous] = useState(editingMember?.autoJoinAutonomous ?? true)
  const [enabled, setEnabled] = useState(editingMember?.enabled ?? true)
  const [apiKey, setApiKey] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  const liveIdError = isEdit ? null : validateNewId(id, existingIds)
  const driverChoices =
    availableDrivers.length > 0
      ? DRIVER_OPTIONS.filter((opt) => availableDrivers.includes(opt.value))
      : DRIVER_OPTIONS

  async function handleAvatarUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setAvatarUploading(true)
    setErrorText(null)
    try {
      const uploadedUrl = await uploadAvatarImage(file, id.trim().toLowerCase() || 'member')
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
    if (!isEdit) {
      if (!cleanId) {
        setErrorText('请填写成员 ID（2~24 位小写字母、数字、下划线或短横线，且以小写字母开头）')
        return
      }
      const idErr = validateNewId(cleanId, existingIds)
      if (idErr) {
        setErrorText(idErr)
        return
      }
    }

    if (driver === 'openai-compat' && !baseUrl.trim()) {
      setErrorText('openai-compat 驱动需要填写 Base URL')
      return
    }
    if (driver === 'generic-cli') {
      const cmd = command.trim()
      if (!cmd) {
        setErrorText('generic-cli 驱动需要填写可执行命令（仅限本机回环控制台配置）')
        return
      }
      if (SHELL_META_RE.test(cmd)) {
        setErrorText('command 不能包含 shell 元字符（; & | ` $ 或换行）')
        return
      }
    }

    const parsedAliases = Array.from(
      new Set(
        aliasesText
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter((s) => s && !RESERVED_IDS.has(s.toLowerCase()) && s.toLowerCase() !== cleanId)
      )
    )

    const payload: Record<string, unknown> = {
      displayName: displayName.trim() || cleanId,
      emoji: emoji.trim() || '🧩',
      avatarUrl,
      role: role.trim() || '协作顾问',
      persona: persona.trim(),
      aliases: parsedAliases,
      driver,
      model: model.trim(),
      maxGrantLevel: driver === 'demo' ? 'L0' : maxGrantLevel,
      autoJoinAutonomous,
      enabled,
    }
    if (!isEdit) {
      payload.id = cleanId
    }
    if (driver === 'openai-compat') {
      payload.baseUrl = baseUrl.trim()
    }
    if (driver === 'generic-cli') {
      payload.command = command.trim()
      payload.args = argsText.trim() ? argsText.trim().split(/\s+/) : []
    }
    if (clearApiKey) {
      payload.clearApiKey = true
    } else if (apiKey.trim()) {
      payload.apiKey = apiKey.trim()
    }

    setBusy(true)
    try {
      const res = isEdit
        ? await apiPatch<{ ok: boolean; member: RosterMember }>(
            `/api/roster/${encodeURIComponent(cleanId)}`,
            payload
          )
        : await apiPost<{ ok: boolean; member: RosterMember }>('/api/roster', payload)
      await onSaved(res.member, !isEdit)
      onClose()
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err))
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
              {isEdit ? `编辑团队成员 @${editingMember?.id}` : '新增团队成员'}
            </h3>
            <p className="text-[11px] text-stone-500 mt-0.5">
              保存至 data/roster.json（密钥只写入本机 secrets.local.json，绝不回显）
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
                placeholder="例如 planner"
                className={`w-full rounded-xl border px-3 py-1.5 text-sm font-mono outline-none disabled:bg-stone-100 ${
                  liveIdError ? 'border-rose-300 bg-rose-50/40 focus:border-rose-400' : 'border-stone-200 focus:border-amber-400'
                }`}
              />
              {liveIdError ? (
                <p className="text-[11px] text-rose-600 mt-1">{liveIdError}</p>
              ) : (
                !isEdit && (
                  <p className="text-[11px] text-stone-400 mt-1">2~24 位小写字母/数字/_/-，禁用 all / boss</p>
                )
              )}
            </div>

            <div>
              <label className="block text-xs text-stone-500 mb-1">显示名称</label>
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="例如 Planner"
                className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-sm outline-none focus:border-amber-400"
              />
            </div>

            <div>
              <label className="block text-xs text-stone-500 mb-1">头像（图片 / Emoji）</label>
              <div className="flex items-center gap-1.5">
                <AvatarBadge
                  avatarUrl={avatarUrl}
                  fallbackText={emoji.trim() || '🧩'}
                  fallbackClass={getAvatarColor(id.trim() || 'member')}
                  sizeClass="w-8 h-8 text-sm border border-stone-200"
                  alt={displayName || id}
                />
                <input
                  type="text"
                  value={emoji}
                  onChange={(e) => setEmoji(e.target.value)}
                  placeholder="🧭"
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
              <label className="block text-xs text-stone-500 mb-1">职责（Role）</label>
              <input
                type="text"
                value={role}
                onChange={(e) => setRole(e.target.value)}
                placeholder="例如 Architecture & task breakdown"
                className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-sm outline-none focus:border-amber-400"
              />
            </div>

            <div>
              <label className="block text-xs text-stone-500 mb-1">@ 别名（逗号分隔）</label>
              <input
                type="text"
                value={aliasesText}
                onChange={(e) => setAliasesText(e.target.value)}
                placeholder="例如 architect, plan"
                className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-sm outline-none focus:border-amber-400"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs text-stone-500 mb-1">接入方式</label>
              <select
                value={driver}
                onChange={(e) => setDriver(e.target.value as RosterDriver)}
                className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-xs bg-white outline-none focus:border-amber-400"
              >
                {driverChoices.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs text-stone-500 mb-1">模型型号</label>
              <ModelSelectInput
                value={model}
                onChange={setModel}
                placeholder="输入模型型号"
                fetchConfig={
                  driver === 'deepseek'
                    ? { provider: 'deepseek', apiKey: apiKey.trim() || undefined }
                    : driver === 'openai-compat'
                      ? {
                          provider: 'openai-compat',
                          baseUrl: baseUrl.trim() || undefined,
                          apiKey: apiKey.trim() || undefined,
                          agentId: editingMember?.id,
                          requireApiKey: !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\b/i.test(baseUrl.trim()),
                        }
                      : undefined
                }
                canFetch={
                  driver === 'deepseek'
                    ? Boolean(apiKey.trim() || (editingMember?.hasApiKey && !clearApiKey))
                    : driver === 'openai-compat'
                      ? Boolean(
                          baseUrl.trim() &&
                            (apiKey.trim() ||
                              (editingMember?.hasApiKey && !clearApiKey) ||
                              /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\b/i.test(baseUrl.trim()))
                        )
                      : false
                }
              />
            </div>

            <div>
              <label className="block text-xs text-stone-500 mb-1">权限上限（maxGrantLevel）</label>
              <select
                value={driver === 'demo' ? 'L0' : maxGrantLevel}
                disabled={driver === 'demo'}
                onChange={(e) => setMaxGrantLevel(e.target.value as GrantLevel)}
                className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-xs bg-white outline-none focus:border-amber-400 disabled:bg-stone-100"
              >
                {GRANT_LEVEL_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {driver === 'demo' && (
                <p className="text-[11px] text-amber-700 mt-1">离线演示模式固定锁定 L0</p>
              )}
            </div>
          </div>

          {driver === 'openai-compat' && (
            <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200/80 space-y-2">
              <label className="block text-xs text-stone-500">Base URL（openai-compat 必填）</label>
              <input
                type="text"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="http://127.0.0.1:11434/v1"
                className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400"
              />
            </div>
          )}

          {driver === 'generic-cli' && (
            <div className="p-3.5 rounded-xl bg-amber-50/60 border border-amber-200/80 space-y-3">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-amber-800">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                <span>仅限本机回环控制台配置（远端访问将被后端拒绝）</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-stone-600 mb-1">可执行命令（command）</label>
                  <input
                    type="text"
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder="例如 python 或 node"
                    className="w-full rounded-lg border border-amber-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400"
                  />
                </div>
                <div>
                  <label className="block text-xs text-stone-600 mb-1">参数（args，空格分隔）</label>
                  <input
                    type="text"
                    value={argsText}
                    onChange={(e) => setArgsText(e.target.value)}
                    placeholder="例如 scripts/my-agent.py"
                    className="w-full rounded-lg border border-amber-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400"
                  />
                </div>
              </div>
            </div>
          )}

          <div>
            <label className="block text-xs text-stone-500 mb-1">系统人设（Persona）</label>
            <textarea
              rows={3}
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
              placeholder="定义该成员的角色边界、输出偏好与协作风格..."
              className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs leading-relaxed outline-none focus:border-amber-400 resize-y"
            />
          </div>

          <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200/80 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs text-stone-600 font-medium">API Key（仅写不回显）</label>
              {editingMember?.hasApiKey && (
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">
                  已保存密钥
                </span>
              )}
            </div>
            <input
              type="password"
              autoComplete="new-password"
              value={apiKey}
              disabled={clearApiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                editingMember?.hasApiKey
                  ? '留空表示不修改已保存的密钥'
                  : '留空表示不修改 / 使用默认或免 Key 通道'
              }
              className="w-full rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-mono outline-none focus:border-amber-400 disabled:opacity-45"
            />
            {editingMember?.hasApiKey && (
              <label className="inline-flex items-center gap-1.5 text-[11px] text-stone-500 cursor-pointer">
                <input
                  type="checkbox"
                  checked={clearApiKey}
                  onChange={(e) => setClearApiKey(e.target.checked)}
                  className="accent-rose-500"
                />
                <span>清空已保存的密钥</span>
              </label>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-5 text-xs text-stone-600">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={autoJoinAutonomous}
                onChange={(e) => setAutoJoinAutonomous(e.target.checked)}
                className="accent-orange-500"
              />
              <span>参与自由接龙（autoJoinAutonomous）</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="accent-emerald-600"
              />
              <span>启用该成员</span>
            </label>
          </div>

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
              disabled={busy || Boolean(liveIdError)}
              className="px-4 py-2 rounded-xl bg-stone-900 hover:bg-stone-800 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {isEdit ? <Save className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              <span>{busy ? '保存中...' : isEdit ? '保存更改' : '创建成员'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export function RosterManagerSection({ initialRoster, onRefresh }: RosterManagerSectionProps) {
  const [serverRoster, setServerRoster] = useState<RosterMember[] | null>(null)
  const [availableDrivers, setAvailableDrivers] = useState<RosterDriver[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [confirmImport, setConfirmImport] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [modalMember, setModalMember] = useState<RosterMember | null | undefined>(undefined)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const clearNotice = useCallback(() => setNotice(null), [])
  useAutoClearNotice(notice, clearNotice)

  const rosterList = serverRoster ?? initialRoster ?? []
  const existingIds = new Set(rosterList.map((m) => m.id.toLowerCase()))

  const loadRoster = useCallback(async () => {
    setLoading(true)
    try {
      const data = await apiGet<RosterApiResponse>('/api/roster')
      setServerRoster(Array.isArray(data.roster) ? data.roster : [])
      if (Array.isArray(data.drivers)) {
        setAvailableDrivers(data.drivers)
      }
    } catch (err) {
      setNotice({
        ok: false,
        text: `读取团队名册失败：${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    apiGet<RosterApiResponse>('/api/roster')
      .then((data) => {
        if (cancelled) return
        setServerRoster(Array.isArray(data.roster) ? data.roster : [])
        if (Array.isArray(data.drivers)) {
          setAvailableDrivers(data.drivers)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setNotice({
            ok: false,
            text: `读取团队名册失败：${err instanceof Error ? err.message : String(err)}`,
          })
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function handleToggleEnabled(member: RosterMember) {
    setBusyId(member.id)
    setNotice(null)
    try {
      const nextEnabled = !member.enabled
      await apiPatch(`/api/roster/${encodeURIComponent(member.id)}`, { enabled: nextEnabled })
      await loadRoster()
      await onRefresh()
      setNotice({
        ok: true,
        text: nextEnabled
          ? `已启用成员 @${member.id}`
          : `已停用成员 @${member.id}（活跃授权已同步收回）`,
      })
    } catch (err) {
      setNotice({
        ok: false,
        text: `切换状态失败：${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setBusyId(null)
    }
  }

  async function handleConfirmDelete(member: RosterMember) {
    setBusyId(member.id)
    setNotice(null)
    try {
      await apiDelete(`/api/roster/${encodeURIComponent(member.id)}`)
      setConfirmDeleteId(null)
      await loadRoster()
      await onRefresh()
      setNotice({ ok: true, text: `已删除成员 @${member.id}，历史消息已保留` })
    } catch (err) {
      setNotice({
        ok: false,
        text: `删除失败：${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setBusyId(null)
    }
  }

  async function handleImportNeutralTemplates() {
    setImporting(true)
    setNotice(null)
    const created: string[] = []
    try {
      for (const tpl of NEUTRAL_TEMPLATES) {
        await apiPost('/api/roster', tpl)
        created.push(tpl.id)
      }
      setConfirmImport(false)
      await loadRoster()
      await onRefresh()
      setNotice({
        ok: true,
        text: `已导入中性参考示例：${created.map((id) => `@${id}`).join('、')}`,
      })
    } catch (err) {
      if (created.length > 0) {
        await loadRoster()
        await onRefresh()
      }
      setNotice({
        ok: false,
        text: `导入中断（已创建 ${created.length} 项）：${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setImporting(false)
    }
  }

  return (
    <section className="bg-white rounded-2xl border border-stone-200/80 p-5 shadow-xs space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-stone-800">
            <Users className="w-4 h-4 text-orange-500" />
            <span>团队名册（Unified Roster）</span>
            <span className="text-[11px] font-normal px-2 py-0.5 rounded-full bg-stone-100 text-stone-500">
              {rosterList.length} 名成员
            </span>
          </div>
          <p className="text-xs text-stone-500">
            统一管理成员代号、职责、@ 别名、驱动类型与权限天花板（L0–L3），保存即热更新。
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={loading || importing || Boolean(busyId)}
            onClick={() => void loadRoster()}
            className="px-2.5 py-1.5 rounded-xl border border-stone-200 bg-white hover:bg-stone-50 text-xs text-stone-600 flex items-center gap-1 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            disabled={importing || Boolean(busyId)}
            onClick={() => setModalMember(null)}
            className="px-3 py-1.5 rounded-xl bg-stone-900 hover:bg-stone-800 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>新增成员</span>
          </button>
        </div>
      </div>

      {notice && (
        <div
          className={`px-3.5 py-2 rounded-xl text-xs border ${
            notice.ok
              ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
              : 'bg-rose-50 border-rose-200 text-rose-700'
          }`}
        >
          {notice.text}
        </div>
      )}

      {loading && rosterList.length === 0 ? (
        <div className="py-6 text-center text-xs text-stone-400">正在加载团队名册...</div>
      ) : rosterList.length === 0 ? (
        <div className="p-5 rounded-xl bg-stone-50 border border-dashed border-stone-300 space-y-3">
          <div className="space-y-1">
            <div className="text-xs font-semibold text-stone-700">当前团队名册为空</div>
            <p className="text-xs text-stone-500">
              你可以一键导入 3 个中性参考示例（`planner` / `coder` / `reviewer`），或手动新增首位协作成员。
            </p>
          </div>

          {confirmImport ? (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-3">
              <span className="text-xs text-amber-900">
                确认创建以下 3 个中性模板成员：<strong>planner</strong>、<strong>coder</strong>、<strong>reviewer</strong>？
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={importing}
                  onClick={() => setConfirmImport(false)}
                  className="px-2.5 py-1 rounded-lg border border-stone-200 bg-white text-xs text-stone-600 hover:bg-stone-50 cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={importing}
                  onClick={() => void handleImportNeutralTemplates()}
                  className="px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                >
                  {importing ? '导入中...' : '确认导入'}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={importing}
                onClick={() => setConfirmImport(true)}
                className="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>导入中性参考示例（planner / coder / reviewer）</span>
              </button>
              <button
                type="button"
                disabled={importing}
                onClick={() => setModalMember(null)}
                className="px-3 py-1.5 rounded-xl border border-stone-200 bg-white hover:bg-stone-100 text-xs text-stone-700 flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>手动新增成员</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-2.5">
          {rosterList.map((member) => {
            const isBusy = busyId === member.id
            const isConfirmingDelete = confirmDeleteId === member.id
            const grantClass = GRANT_BADGE_CLASS[member.maxGrantLevel] || GRANT_BADGE_CLASS.L1
            return (
              <div
                key={member.id}
                className={`p-3.5 rounded-xl border transition ${
                  member.enabled
                    ? 'bg-stone-50/80 border-stone-200/80'
                    : 'bg-stone-100/70 border-stone-200/60 opacity-80'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <AvatarBadge
                      avatarUrl={member.avatarUrl}
                      fallbackText={member.emoji || '🤖'}
                      fallbackClass={getAvatarColor(member.id)}
                      sizeClass="w-9 h-9 text-base shrink-0 border border-stone-200/70"
                      alt={member.displayName}
                    />
                    <div className="min-w-0 space-y-1 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="font-semibold text-stone-800">{member.displayName}</span>
                        <span className="font-mono text-[11px] text-stone-500">@{member.id}</span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-stone-200/70 text-stone-700">
                          {member.driver}
                        </span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono border ${grantClass}`}>
                          上限 {member.maxGrantLevel}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] border ${
                            member.autoJoinAutonomous
                              ? 'bg-amber-50 text-amber-800 border-amber-200/80'
                              : 'bg-white text-stone-500 border-stone-200'
                          }`}
                        >
                          {member.autoJoinAutonomous ? '参与接龙' : '仅@点名'}
                        </span>
                        {member.hasApiKey && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] bg-emerald-100 text-emerald-700">
                            已配 Key
                          </span>
                        )}
                      </div>

                      {member.role && <div className="text-xs text-stone-600">{member.role}</div>}

                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {member.aliases.map((alias) => (
                          <span
                            key={alias}
                            className="px-1.5 py-0.5 rounded-md bg-white border border-stone-200 text-[10px] text-stone-600"
                          >
                            @{alias}
                          </span>
                        ))}
                        {(member.model || member.baseUrl || member.command) && (
                          <span className="text-[11px] font-mono text-stone-400 truncate max-w-full">
                            {[
                              member.model,
                              member.baseUrl,
                              member.command ? `${member.command} ${(member.args ?? []).join(' ')}`.trim() : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={member.enabled}
                      aria-label={member.enabled ? `停用 ${member.displayName}` : `启用 ${member.displayName}`}
                      disabled={isBusy}
                      onClick={() => void handleToggleEnabled(member)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition cursor-pointer disabled:opacity-50 ${
                        member.enabled ? 'bg-emerald-500' : 'bg-stone-300'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition ${
                          member.enabled ? 'translate-x-4.5' : 'translate-x-1'
                        }`}
                      />
                    </button>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        setConfirmDeleteId(null)
                        setModalMember(member)
                      }}
                      title="编辑成员"
                      className="p-1.5 rounded-lg border border-stone-200 bg-white text-stone-600 hover:bg-stone-100 cursor-pointer disabled:opacity-50"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>

                    {isConfirmingDelete ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleConfirmDelete(member)}
                          className="px-2 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-medium cursor-pointer disabled:opacity-50"
                        >
                          {isBusy ? '删除中...' : '确认删除'}
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-2 py-1 rounded-lg border border-stone-200 bg-white text-[11px] text-stone-600 hover:bg-stone-50 cursor-pointer"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteId(member.id)}
                        title="删除成员"
                        className="p-1.5 rounded-lg border border-rose-200 bg-white text-rose-600 hover:bg-rose-50 cursor-pointer disabled:opacity-50"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {modalMember !== undefined && (
        <RosterMemberModal
          editingMember={modalMember}
          existingIds={existingIds}
          availableDrivers={availableDrivers}
          onClose={() => setModalMember(undefined)}
          onSaved={async (saved, isCreate) => {
            await loadRoster()
            await onRefresh()
            setNotice({
              ok: true,
              text: isCreate
                ? `已创建成员 ${saved.emoji} ${saved.displayName} (@${saved.id}) 并热生效`
                : `已更新成员 ${saved.emoji} ${saved.displayName} (@${saved.id}) 并热生效`,
            })
          }}
        />
      )}
    </section>
  )
}
