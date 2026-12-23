import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Copy, ExternalLink, FileText } from 'lucide-react'

interface MessageContentProps {
  content: string
}

const ATTACHMENT_LINE_RE =
  /^📎\s*附件「([^」]+)」\(([^)]+)\)\s*->\s*((?:output[\\/]+(?:uploads|task-\d+)[\\/]+)upload-([a-f0-9]{16})(\.[a-zA-Z0-9._-]+)?)\s*$/i
const IMAGE_PREVIEW_EXT_RE = /^\.(png|jpe?g|webp|gif)$/i

function AttachmentLineCard({
  name,
  sizeLabel,
  relativePath,
  uploadId,
  ext,
}: {
  name: string
  sizeLabel: string
  relativePath: string
  uploadId: string
  ext: string
}) {
  const [imgError, setImgError] = useState(false)
  const fileUrl = `/api/upload/file?id=${encodeURIComponent(uploadId)}`
  const isImage = IMAGE_PREVIEW_EXT_RE.test(ext)

  if (isImage && !imgError) {
    return (
      <div className="my-1.5 inline-flex flex-col gap-1 max-w-xs">
        <a
          href={fileUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={`点击查看大图：${name}`}
          className="block rounded-xl overflow-hidden border border-stone-200/80 bg-stone-50 hover:border-amber-300 transition"
        >
          <img
            src={fileUrl}
            alt={name}
            loading="lazy"
            onError={() => setImgError(true)}
            className="max-w-xs max-h-64 object-contain block"
          />
        </a>
        <div className="flex items-center gap-1.5 text-[11px] text-stone-500 px-0.5">
          <span className="truncate">{name}</span>
          <span className="text-stone-400 shrink-0">({sizeLabel})</span>
        </div>
      </div>
    )
  }

  return (
    <a
      href={fileUrl}
      target="_blank"
      rel="noopener noreferrer"
      title={`点击打开或下载：${relativePath}`}
      className="my-1 flex items-center gap-2.5 px-3 py-2 rounded-xl bg-stone-50 border border-stone-200/80 hover:border-amber-300 hover:bg-amber-50/40 transition max-w-sm"
    >
      <div className="w-8 h-8 rounded-lg bg-amber-100/80 text-amber-700 flex items-center justify-center shrink-0">
        <FileText className="w-4 h-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-stone-800 truncate">{name}</div>
        <div className="text-[11px] text-stone-400 truncate">
          {sizeLabel}
          {imgError ? ' · 预览不可用或已撤销' : ` · ${relativePath}`}
        </div>
      </div>
      <ExternalLink className="w-3.5 h-3.5 text-stone-400 shrink-0" />
    </a>
  )
}

// 渲染单行文本里的 **加粗**、`行内代码` 和 @成员
function renderInline(text: string) {
  const parts = text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`|@[a-zA-Z0-9_\u4e00-\u9fa5-]+)/g)
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-stone-900">
          {part.slice(2, -2)}
        </strong>
      )
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="px-1.5 py-0.5 mx-0.5 rounded bg-stone-100 border border-stone-200/80 text-[12px] font-mono text-stone-800"
        >
          {part.slice(1, -1)}
        </code>
      )
    }
    if (part.startsWith('@') && part.length > 1) {
      return (
        <span
          key={idx}
          className="px-1 py-0.5 rounded bg-amber-100/80 text-amber-800 font-medium"
        >
          {part}
        </span>
      )
    }
    return <span key={idx}>{part}</span>
  })
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current)
    }
  }, [])

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      if (timerRef.current) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // 忽略剪贴板权限受限
    }
  }

  return (
    <div className="my-2 rounded-xl overflow-hidden border border-stone-700/80 bg-stone-900 text-stone-100">
      <div className="px-3 py-1.5 bg-stone-800/90 flex items-center justify-between text-[11px] text-stone-400">
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1 hover:text-white cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="p-3 text-xs font-mono overflow-x-auto leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  )
}

export const MessageContent = memo(function MessageContent({ content }: MessageContentProps) {
  // 缓存代码块切分，避免输入框敲字时重复解析
  const segments = useMemo(() => content.split(/(```[\s\S]*?```)/g), [content])

  return (
    <div className="text-sm leading-relaxed text-stone-800 space-y-1.5 break-words">
      {segments.map((seg, segIdx) => {
        if (seg.startsWith('```') && seg.endsWith('```')) {
          const inner = seg.slice(3, -3)
          const firstNewline = inner.indexOf('\n')
          const lang = firstNewline >= 0 ? inner.slice(0, firstNewline).trim() : ''
          const code = firstNewline >= 0 ? inner.slice(firstNewline + 1) : inner
          return <CodeBlock key={segIdx} lang={lang} code={code.replace(/\n$/, '')} />
        }

        const lines = seg.split('\n')
        return (
          <div key={segIdx} className="space-y-1">
            {lines.map((line, lineIdx) => {
              const trimmed = line.trim()
              if (!trimmed) return <div key={lineIdx} className="h-1" />

              // FileProxy 代理回执专属样式卡片
              if (trimmed.startsWith('[FileProxy 代理执行结果]')) {
                return (
                  <div
                    key={lineIdx}
                    className="mt-1.5 px-2.5 py-1.5 rounded-lg bg-stone-100 border border-stone-200/80 text-xs font-mono text-stone-600"
                  >
                    {trimmed}
                  </div>
                )
              }

              // 附件行内卡片 / 图片内联预览
              const attMatch = ATTACHMENT_LINE_RE.exec(trimmed)
              if (attMatch) {
                return (
                  <AttachmentLineCard
                    key={lineIdx}
                    name={attMatch[1]}
                    sizeLabel={attMatch[2]}
                    relativePath={attMatch[3]}
                    uploadId={attMatch[4].toLowerCase()}
                    ext={(attMatch[5] || '').toLowerCase()}
                  />
                )
              }

              // 标题行
              if (/^#{1,3}\s+/.test(trimmed)) {
                return (
                  <div key={lineIdx} className="font-semibold text-stone-900 pt-1">
                    {renderInline(trimmed.replace(/^#{1,3}\s+/, ''))}
                  </div>
                )
              }

              // 无序列表项
              if (/^[-*]\s+/.test(trimmed)) {
                return (
                  <div key={lineIdx} className="flex items-start gap-2 pl-1">
                    <span className="text-stone-400 select-none">•</span>
                    <span className="flex-1">{renderInline(trimmed.replace(/^[-*]\s+/, ''))}</span>
                  </div>
                )
              }

              return (
                <p key={lineIdx} className="whitespace-pre-wrap">
                  {renderInline(line)}
                </p>
              )
            })}
          </div>
        )
      })}
    </div>
  )
})