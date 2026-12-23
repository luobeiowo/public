import { useRef, useState } from 'react'
import { X, Upload, Trash2, RotateCcw, Save } from 'lucide-react'
import { AvatarBadge } from './AvatarBadge'
import { uploadAvatarImage } from '../lib/avatar'

export interface EditProfileTarget {
  kind: 'room' | 'agent' | 'custom-agent' | 'boss'
  targetId: string
  name: string
  emoji: string
  avatarUrl: string
  avatarClass: string
  role?: string
  persona?: string
}

interface EditProfileModalProps {
  target: EditProfileTarget
  onClose: () => void
  onSave: (patch: {
    displayName: string
    emoji: string
    avatarUrl: string
    role?: string
    persona?: string
    reset?: boolean
  }) => Promise<void>
}

export function EditProfileModal({ target, onClose, onSave }: EditProfileModalProps) {
  const isBoss = target.kind === 'boss'
  const [displayName, setDisplayName] = useState(target.name)
  const [emoji, setEmoji] = useState(target.emoji)
  const [avatarUrl, setAvatarUrl] = useState(target.avatarUrl)
  const [role, setRole] = useState(target.role ?? '')
  const [persona, setPersona] = useState(target.persona ?? '')
  const [uploading, setUploading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setUploading(true)
    setErrorText(null)
    try {
      const url = await uploadAvatarImage(file, target.targetId)
      setAvatarUrl(url)
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err))
    } finally {
      setUploading(false)
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const cleanName = displayName.trim()
    if (!cleanName) {
      setErrorText('显示名称不能为空')
      return
    }
    setSaving(true)
    setErrorText(null)
    try {
      await onSave({
        displayName: cleanName.slice(0, 40),
        emoji: emoji.trim().slice(0, 8) || target.emoji || '💬',
        avatarUrl,
        ...(isBoss ? { role: role.trim().slice(0, 120), persona: persona.trim().slice(0, 4000) } : {}),
      })
      onClose()
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  async function handleResetDefault() {
    setSaving(true)
    setErrorText(null)
    try {
      await onSave({
        displayName: '',
        emoji: '',
        avatarUrl: '',
        reset: true,
      })
      onClose()
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-stone-900/35 backdrop-blur-[1px] flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl border border-stone-200 shadow-xl w-full max-w-md overflow-hidden">
        <header className="px-5 py-3.5 border-b border-stone-200/80 flex items-center justify-between bg-[#fafaf9]">
          <div>
            <h3 className="text-sm font-semibold text-stone-800">
              {isBoss ? '我的个人资料与头像' : '修改名称与头像'}
            </h3>
            <p className="text-[11px] text-stone-500 mt-0.5">
              修改后立即生效并持久保存，重启服务不丢失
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

        <form onSubmit={(e) => void handleSubmit(e)} className="p-5 space-y-4">
          {errorText && (
            <div className="px-3 py-2 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700">
              {errorText}
            </div>
          )}

          {/* 头像预览与上传 */}
          <div className="flex items-center gap-4 p-3.5 rounded-2xl bg-stone-50 border border-stone-200/70">
            <AvatarBadge
              avatarUrl={avatarUrl}
              fallbackText={emoji.trim() || target.emoji || '💬'}
              fallbackClass={target.avatarClass}
              sizeClass="w-16 h-16 text-2xl border border-stone-200/80 shadow-xs"
              alt={displayName}
            />
            <div className="flex-1 min-w-0 space-y-2">
              <div className="text-xs font-medium text-stone-700">头像图片（支持 PNG / JPG / WebP / GIF）</div>
              <div className="flex items-center gap-2 flex-wrap">
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  onChange={(e) => void handleFileSelect(e)}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={uploading || saving}
                  onClick={() => fileRef.current?.click()}
                  className="px-3 py-1.5 rounded-xl bg-white border border-stone-200 hover:border-amber-400 hover:bg-amber-50/50 text-xs font-medium text-stone-700 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5 text-orange-500" />
                  <span>{uploading ? '上传中...' : avatarUrl ? '更换图片' : '上传图片'}</span>
                </button>
                {avatarUrl && (
                  <button
                    type="button"
                    disabled={uploading || saving}
                    onClick={() => setAvatarUrl('')}
                    className="px-2.5 py-1.5 rounded-xl bg-white border border-rose-200 hover:bg-rose-50 text-xs text-rose-600 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>清除图片</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-4 gap-3">
            <div className="col-span-3">
              <label className="block text-xs text-stone-500 mb-1">显示名称</label>
              <input
                type="text"
                autoFocus
                maxLength={40}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="输入名称..."
                className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400"
              />
            </div>
            <div className="col-span-1">
              <label className="block text-xs text-stone-500 mb-1">备用 Emoji</label>
              <input
                type="text"
                maxLength={8}
                value={emoji}
                onChange={(e) => setEmoji(e.target.value)}
                placeholder="🐱"
                className="w-full rounded-xl border border-stone-200 bg-stone-50 px-2 py-2 text-sm text-center outline-none focus:border-amber-400"
              />
            </div>
          </div>

          {isBoss && (
            <div className="space-y-3">
              <div>
                <label className="block text-xs text-stone-500 mb-1">头衔 / 身份</label>
                <input
                  type="text"
                  maxLength={120}
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                  placeholder="例如：最高指挥官 / 项目负责人"
                  className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400"
                />
              </div>
              <div>
                <label className="block text-xs text-stone-500 mb-1">
                  个人简介 / 偏好（可选，填写后会同步给群内 AI 参考）
                </label>
                <textarea
                  rows={3}
                  maxLength={4000}
                  value={persona}
                  onChange={(e) => setPersona(e.target.value)}
                  placeholder="例如：我是前端开发，喜欢简洁直接的沟通风格..."
                  className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 outline-none focus:border-amber-400 resize-y"
                />
              </div>
            </div>
          )}

          <div className="flex items-center justify-between pt-2 border-t border-stone-100">
            <div>
              {target.kind !== 'custom-agent' && (
                <button
                  type="button"
                  disabled={saving || uploading}
                  onClick={() => void handleResetDefault()}
                  className="px-2.5 py-1.5 rounded-xl text-xs text-stone-500 hover:text-stone-800 hover:bg-stone-100 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>恢复默认</span>
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={onClose}
                className="px-3.5 py-1.5 rounded-xl text-xs text-stone-600 bg-stone-100 hover:bg-stone-200/80 cursor-pointer"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={saving || uploading}
                className="px-4 py-1.5 rounded-xl text-xs font-semibold bg-stone-800 text-white hover:bg-stone-700 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{saving ? '保存中...' : '保存修改'}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  )
}
