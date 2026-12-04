import { describe, expect, it } from 'vitest'
import { buildPoll, dueLabel, reminderGroup, reminderTime, voteError } from './reminders'

const H = 3600_000
const now = new Date('2026-12-04T09:00:00Z')
const at = (h: number) => new Date(now.getTime() + h * H)

describe('reminders', () => {
  it('reminds a day before long deadlines, 2 hours before short ones, never for very short ones', () => {
    expect(reminderTime(now, at(72))).toEqual(at(48))
    expect(reminderTime(now, at(10))).toEqual(at(8))
    expect(reminderTime(now, at(3))).toBeNull()
  })
  it('groups deliveries for the Reminders page', () => {
    expect(reminderGroup({ dueAt: null, doneAt: null, isPoll: false }, now)).toBeNull()
    expect(reminderGroup({ dueAt: at(-2), doneAt: null, isPoll: false }, now)).toBe('overdue')
    expect(reminderGroup({ dueAt: at(5), doneAt: null, isPoll: false }, now)).toBe('today')
    expect(reminderGroup({ dueAt: at(72), doneAt: null, isPoll: false }, now)).toBe('week')
    expect(reminderGroup({ dueAt: at(24 * 20), doneAt: null, isPoll: false }, now)).toBe('later')
    expect(reminderGroup({ dueAt: at(-2), doneAt: at(-3), isPoll: false }, now)).toBe('done')
    expect(reminderGroup({ dueAt: null, doneAt: null, isPoll: true }, now)).toBe('later')
    expect(reminderGroup({ dueAt: at(-1), doneAt: null, isPoll: true }, now)).toBeNull()
  })
  it('labels deadlines', () => {
    expect(dueLabel(at(72), now)).toBe('in 3 days')
    expect(dueLabel(at(5), now)).toBe('in 5 hours')
    expect(dueLabel(at(-48), now)).toBe('2 days overdue')
  })
})

describe('polls', () => {
  const poll = buildPoll({ options: ['Monday', 'Tuesday', ' Friday '], multiple: false })
  it('builds options with ids and zero counts', () => {
    expect(poll.options).toEqual([{ id: 'o1', text: 'Monday' }, { id: 'o2', text: 'Tuesday' }, { id: 'o3', text: 'Friday' }])
    expect(poll.counts).toEqual({ o1: 0, o2: 0, o3: 0 })
  })
  it('validates votes', () => {
    expect(voteError(poll, ['o1'], null, now)).toBeNull()
    expect(voteError(poll, [], null, now)).toMatch(/Choose an option/)
    expect(voteError(poll, ['o1', 'o2'], null, now)).toMatch(/one option/)
    expect(voteError(poll, ['zz'], null, now)).toMatch(/not in this poll/)
    expect(voteError(poll, ['o1'], at(-1), now)).toMatch(/closed/)
    expect(voteError(null, ['o1'], null, now)).toMatch(/no poll/)
    expect(voteError({ ...poll, multiple: true }, ['o1', 'o2'], at(1), now)).toBeNull()
  })
})
