import type { Delivery, Poll } from '@/types'

/**
 * Reminders and polls: shared rules for the app and the server.
 */

const HOUR = 3600_000

/**
 * When to send the automatic "due soon" reminder: a day before for deadlines more than
 * 36 hours away, 2 hours before for shorter ones, and none when the deadline is under 4 hours away.
 */
export function reminderTime(sentAt: Date, dueAt: Date): Date | null {
  const lead = dueAt.getTime() - sentAt.getTime()
  if (lead > 36 * HOUR) return new Date(dueAt.getTime() - 24 * HOUR)
  if (lead > 4 * HOUR) return new Date(dueAt.getTime() - 2 * HOUR)
  return null
}

/** Option texts → a poll with stable ids and zeroed counts. */
export function buildPoll(input: { options: string[]; multiple: boolean }): Poll {
  const options = input.options.map((text, i) => ({ id: `o${i + 1}`, text: text.trim() }))
  return { options, multiple: input.multiple, counts: Object.fromEntries(options.map((o) => [o.id, 0])), voters: 0 }
}

/** Returns an error message, or null when the choice is valid for this poll. */
export function voteError(poll: Poll | null | undefined, optionIds: string[], dueAt: Date | null | undefined, now: Date): string | null {
  if (!poll) return 'This notice has no poll.'
  if (dueAt && dueAt.getTime() <= now.getTime()) return 'Voting has closed.'
  const ids = [...new Set(optionIds)]
  if (ids.length === 0) return 'Choose an option.'
  if (!poll.multiple && ids.length > 1) return 'Choose one option only.'
  if (ids.some((id) => !poll.options.some((o) => o.id === id))) return 'That option is not in this poll.'
  return null
}

export type ReminderGroup = 'overdue' | 'today' | 'week' | 'later' | 'done'

/** Which section of the Reminders page a delivery belongs to (null = not a reminder). */
export function reminderGroup(d: Pick<Delivery, 'dueAt' | 'doneAt' | 'isPoll'>, now: Date): ReminderGroup | null {
  if (!d.dueAt && !d.isPoll) return null
  if (d.doneAt) return 'done'
  if (!d.dueAt) return 'later'
  const left = d.dueAt.getTime() - now.getTime()
  if (left <= 0) return d.isPoll ? null : 'overdue' // a closed poll you didn't vote in is no longer a to-do
  if (left <= 24 * HOUR) return 'today'
  if (left <= 7 * 24 * HOUR) return 'week'
  return 'later'
}

/** "in 3 days", "in 5 hours", "2 days overdue". */
export function dueLabel(dueAt: Date, now: Date): string {
  const ms = dueAt.getTime() - now.getTime()
  const abs = Math.abs(ms)
  const n = abs >= 48 * HOUR ? `${Math.round(abs / (24 * HOUR))} days` : abs >= 2 * HOUR ? `${Math.round(abs / HOUR)} hours` : abs >= 2 * 60_000 ? `${Math.round(abs / 60_000)} min` : 'moments'
  return ms >= 0 ? `in ${n}` : `${n} overdue`
}
