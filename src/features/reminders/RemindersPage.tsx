import { useMemo } from 'react'
import { Link } from 'react-router'
import { AlarmClock, Check, CheckCircle2, Vote } from 'lucide-react'
import { toast } from 'sonner'
import { useAuth } from '@/features/auth/AuthProvider'
import { useInbox, useSetDone } from '@/hooks/data'
import { dueLabel, reminderGroup, type ReminderGroup } from '@/core/reminders'
import { CategoryIcon, EmptyState, ListSkeleton, PageHeader, useNow } from '@/components/common'
import { Button } from '@/components/ui/button'
import { cn, errorMessage, fullDate } from '@/lib/utils'
import type { Delivery } from '@/types'

const SECTIONS: Array<{ key: ReminderGroup; title: string; tone: string }> = [
  { key: 'overdue', title: 'Overdue', tone: 'text-red-600' },
  { key: 'today', title: 'Due in the next 24 hours', tone: 'text-amber-700 dark:text-amber-300' },
  { key: 'week', title: 'Due this week', tone: '' },
  { key: 'later', title: 'Later', tone: '' },
  { key: 'done', title: 'Done', tone: 'text-muted-foreground' },
]

/**
 * Reminders: every notice with a deadline (assignments, forms, payments) and every open poll,
 * sorted by what is due first. Students tick things off here; nothing else lives on this page.
 */
export function RemindersPage() {
  const { profile } = useAuth()
  const { data, isPending } = useInbox(profile?.uid)
  const setDone = useSetDone(profile?.uid)
  const now = useNow(60_000)

  const groups = useMemo(() => {
    const out: Record<ReminderGroup, Delivery[]> = { overdue: [], today: [], week: [], later: [], done: [] }
    for (const d of data ?? []) {
      if (d.archivedAt) continue
      const g = reminderGroup(d, new Date(now))
      if (g) out[g].push(d)
    }
    const byDue = (a: Delivery, b: Delivery) => (a.dueAt?.getTime() ?? Infinity) - (b.dueAt?.getTime() ?? Infinity)
    for (const k of ['overdue', 'today', 'week', 'later'] as const) out[k].sort(byDue)
    out.done.sort((a, b) => (b.doneAt?.getTime() ?? 0) - (a.doneAt?.getTime() ?? 0))
    out.done = out.done.slice(0, 20)
    return out
  }, [data, now])

  const open = groups.overdue.length + groups.today.length + groups.week.length + groups.later.length
  const empty = open + groups.done.length === 0

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title="Reminders" icon={AlarmClock} description={isPending ? undefined : open ? `${open} thing${open === 1 ? '' : 's'} to do` : "You're all caught up"} />
      {isPending ? (
        <ListSkeleton />
      ) : empty ? (
        <EmptyState icon={AlarmClock} title="Nothing to do yet" description="Assignments, deadlines and polls from your lecturers and leaders will appear here." />
      ) : (
        <div className="space-y-6">
          {SECTIONS.filter((s) => groups[s.key].length).map((s) => (
            <section key={s.key} aria-label={s.title}>
              <h2 className={cn('mb-2 text-xs font-semibold uppercase tracking-wide', s.tone || 'text-muted-foreground')}>
                {s.title} · {groups[s.key].length}
              </h2>
              <ul className="overflow-hidden rounded-xl border bg-card">
                {groups[s.key].map((d) => (
                  <li key={d.id} className="flex items-center gap-3 border-b px-3 py-3 last:border-b-0">
                    {d.isPoll ? (
                      <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary" aria-hidden>
                        <Vote className="size-4" />
                      </span>
                    ) : (
                      <CategoryIcon category={d.category} />
                    )}
                    <Link to={`/notice/${d.notificationId}`} className="min-w-0 flex-1">
                      <p className={cn('truncate text-sm font-medium', d.doneAt && 'text-muted-foreground line-through')}>{d.title}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        {d.senderName}
                        {d.dueAt ? ` · ${d.doneAt ? `was due ${fullDate(d.dueAt)}` : `${d.isPoll ? 'closes' : 'due'} ${dueLabel(d.dueAt, new Date(now))} · ${fullDate(d.dueAt)}`}` : ''}
                      </p>
                    </Link>
                    {d.isPoll ? (
                      d.doneAt ? (
                        <CheckCircle2 className="size-5 shrink-0 text-green-600" aria-label="Voted" />
                      ) : (
                        <Button asChild size="sm" variant="outline">
                          <Link to={`/notice/${d.notificationId}`}>Vote</Link>
                        </Button>
                      )
                    ) : (
                      <Button
                        size="sm"
                        variant={d.doneAt ? 'ghost' : 'outline'}
                        aria-label={d.doneAt ? `Mark "${d.title}" as not done` : `Mark "${d.title}" as done`}
                        onClick={() => setDone.mutate({ id: d.id, done: !d.doneAt }, { onError: (e) => toast.error(errorMessage(e)) })}
                      >
                        {d.doneAt ? 'Undo' : (
                          <>
                            <Check /> Done
                          </>
                        )}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
