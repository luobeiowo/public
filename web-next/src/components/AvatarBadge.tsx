import { memo, useState } from 'react'

interface AvatarBadgeProps {
  avatarUrl?: string | null
  fallbackText: string
  fallbackClass: string
  sizeClass?: string
  alt?: string
  className?: string
}

export const AvatarBadge = memo(function AvatarBadge({
  avatarUrl,
  fallbackText,
  fallbackClass,
  sizeClass = 'w-8 h-8 text-sm',
  alt = '',
  className = '',
}: AvatarBadgeProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const cleanUrl = avatarUrl ? String(avatarUrl).trim() : ''
  const showImg = Boolean(cleanUrl && failedUrl !== cleanUrl)

  return (
    <div
      className={`rounded-full overflow-hidden flex items-center justify-center shrink-0 select-none ${sizeClass} ${
        showImg ? 'bg-stone-100' : fallbackClass
      } ${className}`}
    >
      {showImg ? (
        <img
          src={cleanUrl}
          alt={alt}
          onError={() => setFailedUrl(cleanUrl)}
          className="w-full h-full object-cover"
        />
      ) : (
        <span>{fallbackText}</span>
      )}
    </div>
  )
})
