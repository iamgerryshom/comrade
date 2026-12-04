import { useId } from 'react'
import { cn } from '@/lib/utils'

/**
 * Comrade mark: a white trail rising into a gold four-point burst, on the brand green.
 * Fixed brand colours (not theme tokens) so it matches the installed app icon in light and dark mode.
 * Same geometry as public/icons/icon.svg (512 grid).
 */
export function LogoMark({ className }: { className?: string }) {
  const id = useId()
  return (
    <svg viewBox="0 0 512 512" className={cn('size-8', className)} aria-hidden>
      <defs>
        <linearGradient id={id} x1="112" y1="410" x2="318" y2="204" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#fff" stopOpacity="0" />
          <stop offset=".55" stopColor="#fff" stopOpacity=".8" />
          <stop offset="1" stopColor="#fff" />
        </linearGradient>
      </defs>
      <rect width="512" height="512" rx="112" fill="#116a3f" />
      <path d="M112 410 C 162 324, 228 252, 318 204" fill="none" stroke={`url(#${id})`} strokeWidth="46" strokeLinecap="round" />
      <path d="M336 76 Q352 164 444 180 Q352 196 336 284 Q320 196 228 180 Q320 164 336 76 Z" fill="#e5a823" />
      <path d="M430 82 Q434 104 456 108 Q434 112 430 134 Q426 112 404 108 Q426 104 430 82 Z" fill="#e5a823" />
    </svg>
  )
}

export function Logo({ compact, className }: { compact?: boolean; className?: string }) {
  return (
    <span className={cn('flex items-center gap-2', className)}>
      <LogoMark />
      {!compact && (
        <span className="leading-none">
          <span className="block text-[17px] font-bold tracking-tight">Comrade</span>
          <span className="block text-[11px] font-medium text-muted-foreground">Kisii University</span>
        </span>
      )}
    </span>
  )
}
