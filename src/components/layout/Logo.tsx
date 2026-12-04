import { cn } from '@/lib/utils'

/**
 * Comrade mark ("Signal C"): two C-shaped broadcast waves around a dot, on the brand navy.
 * Fixed brand colours (not theme tokens) so it matches the installed app icon in light and dark mode.
 * Same geometry as public/icons/icon.svg (512 grid).
 */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 512 512" className={cn('size-8', className)} aria-hidden>
      <rect width="512" height="512" rx="112" fill="#1e3a8a" />
      <g transform="translate(20 0)">
        <path d="M355.6 156.4a142.2 142.2 0 1 0 0 199.2" fill="none" stroke="#93b4ff" strokeWidth="44" strokeLinecap="round" />
        <path d="M305.8 206.2a71.1 71.1 0 1 0 0 99.6" fill="none" stroke="#fff" strokeWidth="38" strokeLinecap="round" />
        <circle cx="256" cy="256" r="26" fill="#fff" />
      </g>
    </svg>
  )
}

export function Logo({ compact, className }: { compact?: boolean; className?: string }) {
  return (
    <span className={cn('flex items-center gap-2', className)}>
      <LogoMark />
      {!compact && (
        <span className="leading-none">
          <span className="block text-[16px] font-semibold tracking-tight">Comrade</span>
          <span className="block text-[11px] font-medium text-muted-foreground">Kisii University</span>
        </span>
      )}
    </span>
  )
}
