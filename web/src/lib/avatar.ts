import { apiPost } from './api'

const ALLOWED_AVATAR_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读取图片文件失败'))
    reader.readAsDataURL(file)
  })
}

async function compressSquareAvatarIfNeeded(file: File): Promise<{ dataBase64: string; mimeType: string }> {
  const rawDataUrl = await readFileAsDataUrl(file)
  if (file.type === 'image/gif' || file.size <= 400 * 1024) {
    return { dataBase64: rawDataUrl, mimeType: file.type || 'image/png' }
  }

  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      try {
        const size = 512
        const canvas = document.createElement('canvas')
        canvas.width = size
        canvas.height = size
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          resolve({ dataBase64: rawDataUrl, mimeType: file.type })
          return
        }
        const side = Math.min(img.width, img.height)
        const sx = Math.max(0, Math.floor((img.width - side) / 2))
        const sy = Math.max(0, Math.floor((img.height - side) / 2))
        ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size)

        const webpUrl = canvas.toDataURL('image/webp', 0.9)
        if (webpUrl.startsWith('data:image/webp')) {
          resolve({ dataBase64: webpUrl, mimeType: 'image/webp' })
          return
        }
        const pngUrl = canvas.toDataURL('image/png')
        resolve({ dataBase64: pngUrl, mimeType: 'image/png' })
      } catch {
        resolve({ dataBase64: rawDataUrl, mimeType: file.type })
      }
    }
    img.onerror = () => resolve({ dataBase64: rawDataUrl, mimeType: file.type })
    img.src = rawDataUrl
  })
}

export async function uploadAvatarImage(file: File, targetId: string, contextId?: string): Promise<string> {
  const mime = String(file.type || '').toLowerCase()
  if (!ALLOWED_AVATAR_MIMES.has(mime)) {
    throw new Error('仅支持 PNG、JPG、WebP 或 GIF 格式的图片作为头像')
  }
  if (file.size > 12 * 1024 * 1024) {
    throw new Error('原始图片过大（超过 12MB），请换一张小一点的图片')
  }

  const { dataBase64, mimeType } = await compressSquareAvatarIfNeeded(file)
  const res = await apiPost<{ ok: boolean; avatarUrl: string }>(
    '/api/avatar/upload',
    {
      filename: file.name,
      mimeType,
      dataBase64,
      targetId,
    },
    { contextId }
  )
  if (!res.avatarUrl) {
    throw new Error('服务端未返回头像地址')
  }
  return res.avatarUrl
}
