import { DurableObject } from 'cloudflare:workers'
import { buildSmsText, shortTime } from '@/core/delivery/sms'
import { reminderTime } from '@/core/reminders'
import { decideFallback, isDueForFallback, isDueForRetry, MAX_SMS_ATTEMPTS, retryDelayMs } from '@/core/delivery/state'
import type { AppSettings, Delivery, DeliveryCounts, Notification, SmsMessage, User } from '@/types'
import { fanOut, newId, resolveRecipients, settings, type Ctx } from './api'
import type { Env } from './env'
import { Firestore, isPreconditionFailure, type Write } from './firestore'
import { checkStatus, sendBulk, type DlrEntry } from './hostpinnacle'

/**
 * One small Durable Object per notice (keyed by notification id). Its alarm fires:
 *  - at a scheduled notice's send time → fan out the deliveries;
 *  - when the 60-second ACK deadline passes → text every unconfirmed recipient in bulk;
 *  - shortly after confirmations come in → refresh the notice's delivery counters;
 *  - for SMS retries.
 * Many notices are handled in parallel (one object each), so there's no single bottleneck.
 */

export function firestoreFor(env: Env): Firestore {
  // Tolerate a UTF-8 byte-order mark (Windows PowerShell adds one when piping a file)
  const sa = env.FIREBASE_SERVICE_ACCOUNT ? JSON.parse(env.FIREBASE_SERVICE_ACCOUNT.replace(/^﻿/, '').trim()) : null
  return new Firestore(sa, env.FIRESTORE_EMULATOR_HOST || undefined, env.FIREBASE_PROJECT_ID)
}

/** Tell a notice's timer to run at `at` (or within a few seconds for 'soon'). */
export async function armTimer(env: Env, notificationId: string, at: Date | 'soon') {
  const stub = env.NOTICE_TIMER.get(env.NOTICE_TIMER.idFromName(notificationId))
  await stub.fetch('https://timer/arm', { method: 'POST', body: JSON.stringify({ notificationId, at: at === 'soon' ? 'soon' : at.toISOString() }) })
}

export class NoticeTimer extends DurableObject<Env> {
  async fetch(req: Request): Promise<Response> {
    const { notificationId, at } = (await req.json()) as { notificationId: string; at: string }
    await this.ctx.storage.put('notificationId', notificationId)
    const when = at === 'soon' ? Date.now() + 3000 : Math.max(Date.parse(at), Date.now() + 200)
    const current = await this.ctx.storage.getAlarm()
    if (current === null || current > when) await this.ctx.storage.setAlarm(when)
    return new Response('ok')
  }

  async alarm() {
    const id = await this.ctx.storage.get<string>('notificationId')
    if (!id) return
    const next = await processNotice(this.env, id)
    if (next) await this.ctx.storage.setAlarm(Math.max(next.getTime(), Date.now() + 200))
  }
}

const SMS_BATCH = 100

/** Do whatever a notice needs now. Returns when to run again (or null when nothing is left). */
export async function processNotice(env: Env, notificationId: string): Promise<Date | null> {
  const fs = firestoreFor(env)
  const now = new Date()
  const nDoc = await fs.get<Notification>(`notifications/${notificationId}`)
  if (!nDoc) return null
  const n = nDoc as Notification

  // 1. Scheduled send is due → create the deliveries
  if (n.status === 'SCHEDULED') {
    if (n.scheduledFor && n.scheduledFor.getTime() > now.getTime()) return n.scheduledFor
    const ctx: Ctx = { fs, env, identity: null, origin: '', now, users: new Map(), timer: async () => {} }
    const recipients = await resolveRecipients(ctx, n.audience, n.senderId)
    await fanOut(ctx, n, recipients)
    return new Date(now.getTime() + n.ackTimeoutSeconds * 1000)
  }
  if (n.status !== 'SENT') return null

  const s = await settings({ fs, env })

  // 2. Deliveries still waiting for a confirmation, or waiting to retry their SMS
  const waiting = await fs.query<Delivery>('deliveries', [
    ['notificationId', 'EQUAL', notificationId],
    ['status', 'IN', ['PENDING', 'PUSHED', 'SMS_QUEUED']],
  ])
  const due = waiting.filter((d) => isDueForFallback(d, now) || isDueForRetry(d, now))
  let nextAt: number | null = null
  for (const d of waiting) {
    if (due.includes(d)) continue
    const t = d.status === 'SMS_QUEUED' ? d.nextSmsAttemptAt?.getTime() : d.ackDeadline.getTime()
    if (t && (nextAt === null || t < nextAt)) nextAt = t
  }

  if (due.length) await fallback(env, fs, n, s, due, now)

  // 3. Delivery reports for SMS still with the mobile operator (backup to HostPinnacle's webhook)
  const withOperator = await fs.query<Delivery>('deliveries', [['notificationId', 'EQUAL', notificationId], ['status', 'EQUAL', 'SMS_SENT']])
  if (withOperator.length) {
    const t = await pollDeliveryReports(env, fs, withOperator, now)
    if (t && (nextAt === null || t < nextAt)) nextAt = t
  }

  // 4. Refresh the notice's counters
  await recount(fs, notificationId)

  // Retries scheduled by this pass
  const retry = await fs.query<Delivery>('deliveries', [['notificationId', 'EQUAL', notificationId], ['status', 'EQUAL', 'SMS_QUEUED']])
  for (const d of retry) {
    const t = d.nextSmsAttemptAt?.getTime()
    if (t && (nextAt === null || t < nextAt)) nextAt = t
  }

  // 5. Automatic "due soon" reminder for notices with a deadline
  if (n.dueAt && !n.remindedAt && n.dueAt.getTime() > now.getTime()) {
    const at = reminderTime(n.sentAt ?? n.createdAt, n.dueAt)
    if (at && at.getTime() <= now.getTime()) await remind(env, fs, n, s, now)
    else if (at && (nextAt === null || at.getTime() < nextAt)) nextAt = at.getTime()
  }
  return nextAt === null ? null : new Date(nextAt)
}

/**
 * Remind everyone who hasn't marked the notice done (or hasn't voted): stamps their delivery so
 * open apps show a reminder, and optionally texts them. Runs once per notice.
 */
async function remind(env: Env, fs: Firestore, n: Notification, s: AppSettings, now: Date) {
  // Claim first so two runs can't both send
  await fs.commit([{ update: `notifications/${n.id}`, data: { remindedAt: now } }])
  const todo = await fs.query<Delivery>('deliveries', [['notificationId', 'EQUAL', n.id], ['doneAt', 'EQUAL', null]])
  await commitTolerant(fs, todo.map((d) => ({ update: `deliveries/${d.id}`, data: { remindedAt: now } })))
  if (!n.smsReminder || !todo.length) return

  const users = (await fs.getAll<User>(todo.map((d) => `users/${d.userId}`))) as Array<User | null>
  const targets: Array<{ d: Delivery; to: string }> = []
  todo.forEach((d, i) => {
    const decision = decideFallback(users[i] ?? undefined, { allowSmsFallback: true, priority: n.priority })
    if (decision.action === 'SEND') targets.push({ d, to: decision.to })
  })
  const tail = ` due ${shortTime(n.dueAt!)}. -${n.senderLabel.slice(0, 30)}. Ref:${n.shortCode}`
  const head = n.poll ? 'Vote: ' : 'Reminder: '
  const room = 160 - head.length - tail.length
  const title = n.title.length > room ? `${n.title.slice(0, Math.max(1, room - 1))}…` : n.title
  const text = head + title + tail
  for (let i = 0; i < targets.length; i += SMS_BATCH) {
    const batch = targets.slice(i, i + SMS_BATCH)
    let result: { transactionId: string; invalid: Set<string> } | null = null
    let error: string | null = null
    try {
      result = await sendBulk(env, batch.map((b) => b.to), text, s.smsSenderId)
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
      console.error('Reminder SMS refused', error)
    }
    const writes: Write[] = batch.map(({ d, to }) => {
      const ok = !!result && !result.invalid.has(to.replace(/^\+/, ''))
      const sms: SmsMessage = {
        id: newId('sms'),
        deliveryId: null,
        notificationId: n.id,
        userId: d.userId,
        to,
        text,
        senderId: s.smsSenderId,
        status: ok ? 'SENT' : 'FAILED',
        providerMessageId: result?.transactionId ?? null,
        costKes: ok ? s.smsCostKes : 0,
        attempt: 1,
        error: ok ? null : (error ?? 'HostPinnacle rejected the number as invalid'),
        createdAt: now,
        deliveredAt: null,
      }
      return { set: `smsMessages/${sms.id}`, data: { ...sms } }
    })
    await commitTolerant(fs, writes)
  }
}

async function fallback(env: Env, fs: Firestore, n: Notification, s: AppSettings, due: Array<Delivery & { _updateTime: string }>, now: Date) {
  // Claim them (SMS_QUEUED), so a late confirmation can't race the SMS step
  const claimed: Array<Delivery & { _updateTime: string }> = []
  for (let i = 0; i < due.length; i += 500) {
    const chunk = due.slice(i, i + 500)
    const writes: Write[] = chunk.map((d) => ({ update: `deliveries/${d.id}`, data: { status: 'SMS_QUEUED', nextSmsAttemptAt: null, updatedAt: now }, ifUpdateTime: d._updateTime }))
    try {
      const times = await fs.commit(writes)
      chunk.forEach((d, j) => claimed.push({ ...d, status: 'SMS_QUEUED', _updateTime: times[j] }))
    } catch (e) {
      if (!isPreconditionFailure(e)) throw e
      // Someone changed one of them: claim individually
      for (const d of chunk) {
        try {
          const [t] = await fs.commit([{ update: `deliveries/${d.id}`, data: { status: 'SMS_QUEUED', nextSmsAttemptAt: null, updatedAt: now }, ifUpdateTime: d._updateTime }])
          claimed.push({ ...d, status: 'SMS_QUEUED', _updateTime: t })
        } catch (e2) {
          if (!isPreconditionFailure(e2)) throw e2
        }
      }
    }
  }
  if (!claimed.length) return

  const users = await fs.getAll<User>(claimed.map((d) => `users/${d.userId}`))
  const toSend: Array<{ d: Delivery & { _updateTime: string }; to: string }> = []
  const writes: Write[] = []
  claimed.forEach((d, i) => {
    const decision = decideFallback((users[i] as User | null) ?? undefined, n)
    if (decision.action === 'SKIP') writes.push({ update: `deliveries/${d.id}`, data: { status: 'SMS_SKIPPED', skipReason: decision.reason, updatedAt: now }, ifUpdateTime: d._updateTime })
    else toSend.push({ d, to: decision.to })
  })
  await commitTolerant(fs, writes)

  const text = buildSmsText({ senderId: s.smsSenderId, category: n.category, title: n.title, body: n.body, senderLabel: n.senderLabel, shortCode: n.shortCode, sentAt: n.sentAt ?? n.createdAt })
  for (let i = 0; i < toSend.length; i += SMS_BATCH) {
    const batch = toSend.slice(i, i + SMS_BATCH)
    let result: { transactionId: string; invalid: Set<string> } | null = null
    let error: string | null = null
    try {
      result = await sendBulk(env, batch.map((b) => b.to), text, s.smsSenderId)
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
      console.error('SMS refused', error)
    }
    const out: Write[] = []
    for (const { d, to } of batch) {
      const attempt = d.smsAttempts + 1
      const smsId = d.smsId ?? newId('sms')
      const rejected = !!result && (result.invalid.has(to) || result.invalid.has(to.replace(/^\+/, '')))
      const ok = !!result && !rejected
      const sms: SmsMessage = {
        id: smsId,
        deliveryId: d.id,
        notificationId: d.notificationId,
        userId: d.userId,
        to,
        text,
        senderId: s.smsSenderId,
        status: ok ? 'SENT' : 'FAILED',
        providerMessageId: result?.transactionId ?? null,
        costKes: ok ? s.smsCostKes : 0,
        attempt,
        error: ok ? null : rejected ? 'HostPinnacle rejected the number as invalid' : error,
        createdAt: now,
        deliveredAt: null,
      }
      out.push({ set: `smsMessages/${smsId}`, data: { ...sms } })
      const final = attempt >= MAX_SMS_ATTEMPTS || rejected
      out.push({
        update: `deliveries/${d.id}`,
        data: ok
          ? { status: 'SMS_SENT', smsId, smsAttempts: attempt, updatedAt: now }
          : { status: final ? 'SMS_FAILED' : 'SMS_QUEUED', smsId, smsAttempts: attempt, nextSmsAttemptAt: final ? null : new Date(now.getTime() + retryDelayMs(attempt)), updatedAt: now },
        ifUpdateTime: d._updateTime,
      })
    }
    await commitTolerant(fs, out)
  }
}

const DLR_GIVE_UP_MS = 2 * 3600_000

/**
 * Ask HostPinnacle for the delivery reports of sent SMS and record DELIVERED / FAILED.
 * Checks often at first, then less often, for up to 2 hours after sending.
 * Returns when to check again (null when nothing is still pending).
 */
async function pollDeliveryReports(env: Env, fs: Firestore, deliveries: Array<Delivery & { _updateTime: string }>, now: Date): Promise<number | null> {
  const smsDocs = (await fs.getAll<SmsMessage>(deliveries.map((d) => `smsMessages/${d.smsId}`))) as Array<SmsMessage | null>
  const byTxn = new Map<string, Array<{ d: Delivery & { _updateTime: string }; sms: SmsMessage }>>()
  deliveries.forEach((d, i) => {
    const sms = smsDocs[i]
    if (!sms?.providerMessageId) return
    byTxn.set(sms.providerMessageId, [...(byTxn.get(sms.providerMessageId) ?? []), { d, sms }])
  })
  let next: number | null = null
  for (const [txn, items] of byTxn) {
    const sentAt = items.reduce((m, x) => (x.sms.createdAt.getTime() < m ? x.sms.createdAt.getTime() : m), Number.POSITIVE_INFINITY)
    const age = now.getTime() - sentAt
    if (age > DLR_GIVE_UP_MS) continue
    let reports: DlrEntry[] = []
    try {
      reports = await checkStatus(env, txn, new Date(sentAt))
    } catch (e) {
      console.error('Delivery report check failed', e instanceof Error ? e.message : e)
    }
    const byMobile = new Map(reports.map((r) => [r.mobile.replace(/^\+/, ''), r]))
    const writes: Write[] = []
    let pending = false
    for (const { d, sms } of items) {
      const r = byMobile.get(sms.to.replace(/^\+/, ''))
      const report = { operatorStatus: r?.status || 'NO_REPORT', operatorNote: r?.cause || (r ? null : 'No report from the network yet.'), network: r?.network || null, checkedAt: now }
      if (!r?.final) {
        pending = true
        writes.push({ update: `smsMessages/${sms.id}`, data: report })
        continue
      }
      const delivered = r.final === 'DELIVERED'
      writes.push({ update: `smsMessages/${sms.id}`, data: { ...report, status: delivered ? 'DELIVERED' : 'FAILED', deliveredAt: delivered ? now : null, error: delivered ? null : r.cause || r.status } })
      writes.push({ update: `deliveries/${d.id}`, data: { status: delivered ? 'SMS_DELIVERED' : 'SMS_FAILED', updatedAt: now }, ifUpdateTime: d._updateTime })
    }
    await commitTolerant(fs, writes)
    if (pending) {
      const wait = age < 5 * 60_000 ? 60_000 : age < 30 * 60_000 ? 5 * 60_000 : 20 * 60_000
      const t = now.getTime() + wait
      if (next === null || t < next) next = t
    }
  }
  return next
}

/** Commit in batches; if a precondition fails (a late confirmation changed the delivery), retry the rest one by one. */
async function commitTolerant(fs: Firestore, writes: Write[]) {
  for (let i = 0; i < writes.length; i += 500) {
    const chunk = writes.slice(i, i + 500)
    try {
      await fs.commit(chunk)
    } catch (e) {
      if (!isPreconditionFailure(e)) throw e
      for (const w of chunk) await fs.commit([w]).catch((e2) => {
        if (!isPreconditionFailure(e2)) throw e2
      })
    }
  }
}

const GROUPS: Record<keyof Omit<DeliveryCounts, 'total' | 'read'>, string[]> = {
  pending: ['PENDING', 'PUSHED', 'SMS_QUEUED'],
  delivered: ['DELIVERED', 'READ'],
  sms: ['SMS_SENT', 'SMS_DELIVERED', 'DELIVERED_AFTER_SMS'],
  failed: ['SMS_FAILED'],
  skipped: ['SMS_SKIPPED'],
}

/** Delivery counters from aggregation queries (cheap: about 1 read per 1,000 deliveries counted). */
export async function recount(fs: Firestore, notificationId: string) {
  const base = ['notificationId', 'EQUAL', notificationId] as const
  const entries = await Promise.all(
    Object.entries(GROUPS).map(async ([k, statuses]) => [k, await fs.count('deliveries', [[...base], ['status', 'IN', statuses]])] as const),
  )
  const counts = Object.fromEntries(entries) as Record<string, number>
  const total = await fs.count('deliveries', [[...base]])
  const read = await fs.count('deliveries', [[...base], ['readAt', 'GREATER_THAN', new Date(0)]])
  await fs.commit([{ update: `notifications/${notificationId}`, data: { counts: { total, read, ...counts } } }])
}

export type { Ctx }
