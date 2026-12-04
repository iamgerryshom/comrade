import { useEffect, useState } from 'react'
import { AlarmClock, Check, CheckCircle2, Vote } from 'lucide-react'
import { toast } from 'sonner'
import { useSetDone, useVote } from '@/hooks/data'
import { dueLabel } from '@/core/reminders'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/primitives'
import { cn, errorMessage, fullDate } from '@/lib/utils'
import type { Delivery, Notification } from '@/types'

/** Small "Due in 3 days" / "2 days overdue" / "Done" chip for lists. */
export function DueChip({ d, now }: { d: Pick<Delivery, 'dueAt' | 'doneAt' | 'isPoll'>; now: number }) {
  if (!d.dueAt && !d.isPoll) return null
  if (d.doneAt)
    return (
      <Badge className="border-green-500/30 text-green-700 dark:text-green-300">
        <Check aria-hidden /> {d.isPoll ? 'Voted' : 'Done'}
      </Badge>
    )
  if (!d.dueAt)
    return (
      <Badge className="border-primary/30 text-primary">
        <Vote aria-hidden /> Poll
      </Badge>
    )
  const left = d.dueAt.getTime() - now
  const tone = left <= 0 ? 'border-red-500/30 text-red-600' : left <= 24 * 3600_000 ? 'border-amber-500/40 text-amber-700 dark:text-amber-300' : 'border-border text-muted-foreground'
  return (
    <Badge className={tone}>
      {d.isPoll ? <Vote aria-hidden /> : <AlarmClock aria-hidden />}
      {left <= 0 ? (d.isPoll ? 'Voting closed' : dueLabel(d.dueAt, new Date(now))) : `${d.isPoll ? 'Vote' : 'Due'} ${dueLabel(d.dueAt, new Date(now))}`}
    </Badge>
  )
}

/** Deadline banner on a notice, with "Mark as done" for the recipient. */
export function DueBanner({ n, delivery, uid }: { n: Notification; delivery: Delivery | null; uid?: string }) {
  const setDone = useSetDone(uid)
  if (!n.dueAt || n.poll) return null
  const now = new Date()
  const overdue = n.dueAt.getTime() <= now.getTime()
  const done = !!delivery?.doneAt
  return (
    <div
      className={cn(
        'mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3',
        done ? 'border-green-500/30 bg-green-500/10' : overdue ? 'border-red-500/30 bg-red-500/10' : 'border-amber-500/30 bg-amber-500/10',
      )}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        {done ? <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-green-600" aria-hidden /> : <AlarmClock className="mt-0.5 size-5 shrink-0" aria-hidden />}
        <div className="min-w-0 text-sm">
          <p className="font-medium">{done ? 'Done' : overdue ? `Was due ${dueLabel(n.dueAt, now)}` : `Due ${dueLabel(n.dueAt, now)}`}</p>
          <p className="text-muted-foreground">Due by {fullDate(n.dueAt)}</p>
        </div>
      </div>
      {delivery && (
        <Button
          variant={done ? 'outline' : 'default'}
          size="sm"
          loading={setDone.isPending}
          onClick={() =>
            setDone.mutate(
              { id: delivery.id, done: !done },
              { onSuccess: () => toast.success(done ? 'Marked as not done' : 'Marked as done'), onError: (e) => toast.error(errorMessage(e)) },
            )
          }
        >
          {done ? 'Undo' : (
            <>
              <Check /> Mark as done
            </>
          )}
        </Button>
      )}
    </div>
  )
}

/** A notice's poll: vote (recipients, while open) and see the results as bars. */
export function PollCard({ n, delivery, canSeeResults }: { n: Notification; delivery: Delivery | null; canSeeResults: boolean }) {
  const vote = useVote()
  const poll = n.poll
  const [picked, setPicked] = useState<string[]>(delivery?.vote ?? [])
  const [editing, setEditing] = useState(false)
  useEffect(() => {
    setPicked(delivery?.vote ?? [])
  }, [delivery?.vote])
  if (!poll) return null

  const closed = !!n.dueAt && n.dueAt.getTime() <= Date.now()
  const voted = !!delivery?.vote?.length
  const voting = !!delivery && !closed && (!voted || editing)
  const showResults = canSeeResults || voted || closed
  const total = Math.max(1, Object.values(poll.counts).reduce((a, b) => a + b, 0))

  const toggle = (id: string) => setPicked((cur) => (poll.multiple ? (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]) : [id]))
  const submit = () =>
    vote.mutate(
      { notificationId: n.id, optionIds: picked },
      {
        onSuccess: () => {
          setEditing(false)
          toast.success('Vote recorded')
        },
        onError: (e) => toast.error(errorMessage(e)),
      },
    )

  return (
    <section className="mt-5 rounded-xl border p-4" aria-label="Poll">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Vote className="size-4 text-muted-foreground" aria-hidden /> Poll
          <span className="font-normal text-muted-foreground">· {poll.multiple ? 'choose any' : 'choose one'}</span>
        </h2>
        <span className="text-xs text-muted-foreground">
          {poll.voters.toLocaleString()} {poll.voters === 1 ? 'vote' : 'votes'}
          {n.dueAt ? ` · ${closed ? 'closed' : `closes ${dueLabel(n.dueAt, new Date())}`}` : ''}
        </span>
      </div>

      <ul className="mt-3 space-y-2">
        {poll.options.map((o) => {
          const count = poll.counts[o.id] ?? 0
          const share = Math.round((count / total) * 100)
          const mine = (voting ? picked : (delivery?.vote ?? [])).includes(o.id)
          return (
            <li key={o.id}>
              <button
                type="button"
                disabled={!voting}
                onClick={() => toggle(o.id)}
                aria-pressed={mine}
                className={cn(
                  'relative w-full overflow-hidden rounded-lg border px-3 py-2.5 text-left text-sm transition-colors',
                  voting ? 'hover:bg-accent' : 'cursor-default',
                  mine ? 'border-primary' : 'border-border',
                )}
              >
                {showResults && !voting && <span className="absolute inset-y-0 left-0 bg-primary-soft" style={{ width: `${share}%` }} aria-hidden />}
                <span className="relative flex items-center justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className={cn('inline-flex size-4 shrink-0 items-center justify-center border', poll.multiple ? 'rounded' : 'rounded-full', mine ? 'border-primary bg-primary text-primary-foreground' : 'border-input')}>
                      {mine && <Check className="size-3" aria-hidden />}
                    </span>
                    <span className="min-w-0 break-words">{o.text}</span>
                  </span>
                  {showResults && !voting && (
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {share}% · {count.toLocaleString()}
                    </span>
                  )}
                </span>
              </button>
            </li>
          )
        })}
      </ul>

      {delivery && !closed && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {voting ? (
            <>
              <Button size="sm" onClick={submit} disabled={picked.length === 0} loading={vote.isPending}>
                <Check /> {voted ? 'Update vote' : 'Vote'}
              </Button>
              {voted && (
                <Button size="sm" variant="ghost" onClick={() => (setEditing(false), setPicked(delivery.vote ?? []))}>
                  Cancel
                </Button>
              )}
            </>
          ) : (
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
              Change my vote
            </Button>
          )}
        </div>
      )}
      {!showResults && <p className="mt-3 text-xs text-muted-foreground">Results appear after you vote.</p>}
    </section>
  )
}
