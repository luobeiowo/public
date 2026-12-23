export function formatTime(isoStr: string) {
  const d = new Date(isoStr)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

export function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

const CUSTOM_AVATAR_PALETTE = [
  'bg-violet-100 text-violet-700',
  'bg-teal-100 text-teal-700',
  'bg-rose-100 text-rose-700',
  'bg-amber-100 text-amber-700',
  'bg-cyan-100 text-cyan-700',
  'bg-indigo-100 text-indigo-700',
]

export function getAvatarColor(agentId: string) {
  if (agentId === 'boss') return 'bg-stone-700 text-white'
  if (agentId === 'hakimi') return 'bg-emerald-100 text-emerald-700'
  if (agentId === 'codex') return 'bg-stone-800 text-white'
  if (agentId === 'dafeiyu') return 'bg-blue-100 text-blue-700'
  let hash = 0
  for (let i = 0; i < agentId.length; i++) {
    hash = (hash * 31 + agentId.charCodeAt(i)) >>> 0
  }
  return CUSTOM_AVATAR_PALETTE[hash % CUSTOM_AVATAR_PALETTE.length]
}

export function joinWorkspacePath(root: string, dir: string) {
  if (!root) return dir
  const sep = root.includes('\\') ? '\\' : '/'
  return `${root.replace(/[\\/]+$/, '')}${sep}${dir}`
}

export function shortDirName(fullPath: string) {
  const parts = fullPath.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || fullPath
}

export function formatRemain(expiresAt: string, nowMs = Date.now()) {
  const diffMs = new Date(expiresAt).getTime() - nowMs
  if (Number.isNaN(diffMs)) return ''
  if (diffMs <= 0) return '已过期'
  const mins = Math.ceil(diffMs / 60000)
  return `剩余约 ${mins} 分钟`
}
