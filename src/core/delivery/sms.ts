import type { Category } from '@/types'

export const SMS_MAX = 160
const ELLIPSIS = '…'

const clean = (s: string) =>
  s
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.\s]+$/, '')

function truncate(s: string, max: number): string {
  if (max <= 0) return ''
  if (s.length <= max) return s
  if (max === 1) return ELLIPSIS
  // Prefer cutting at a word boundary when it doesn't lose too much
  const cut = s.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  const base = space > max * 0.6 ? cut.slice(0, space) : cut
  return base.replace(/[\s,.;:–-]+$/, '') + ELLIPSIS
}

export interface SmsInput {
  /** No longer printed in the text: the phone already shows the sender name above the message. */
  senderId?: string
  category: Category
  title: string
  body: string
  senderLabel: string
  shortCode: string
  /** When the notice was sent; shown as a short Kenyan-time stamp, e.g. "4 Dec 7:15pm". */
  sentAt?: Date | null
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "4 Dec 7:15pm" in East Africa Time (UTC+3, no daylight saving). On the hour: "4 Dec 7pm". */
export function shortTime(d: Date): string {
  const t = new Date(d.getTime() + 3 * 3600_000)
  const h = t.getUTCHours()
  const m = t.getUTCMinutes()
  const clock = `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${clock}`
}

/**
 * `{title}. {short body}. -{sender}, {time}. Ref:{code}`, ≤160 chars.
 * Only what the student needs: the notice, who sent it, when, and the code to open it in the app.
 * The body is shortened first, then the title. Sender, time and Ref are always kept.
 */
export function buildSmsText(i: SmsInput): string {
  const prefix = ''
  const when = i.sentAt && !Number.isNaN(i.sentAt.getTime()) ? `, ${shortTime(i.sentAt)}` : ''
  const suffix = ` -${clean(i.senderLabel).slice(0, 30)}${when}. Ref:${i.shortCode}`
  const title = clean(i.title)
  const body = clean(i.body)
  const budget = SMS_MAX - prefix.length - suffix.length

  const end = (s: string) => (s.endsWith(ELLIPSIS) ? s : `${s}.`)
  const titleOnly = `${title}.`
  if (titleOnly.length >= budget) return prefix + end(truncate(title, budget - 1)) + suffix
  const bodyBudget = budget - titleOnly.length - 2 // leading space + trailing "."
  const bodyPart = body && bodyBudget > 3 ? ` ${end(truncate(body, bodyBudget))}` : ''
  return prefix + titleOnly + bodyPart + suffix
}
